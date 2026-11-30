import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import {
  latestLinkToken,
  outbox,
  PASSWORD,
  uniqueEmail,
} from './support/data.js';
import { withPrisma } from './support/db.js';
import { csrfHeaders, signIn } from './support/session.js';

/**
 * CR-3 F2: operations add an operator and invite its administrator, who
 * accepts the terms and chooses a password through the emailed link
 * (security-rbac.md; api-routes.md, admin operators).
 */

type Playwright = {
  request: { newContext(options: object): Promise<APIRequestContext> };
};

/** A GSTIN that passes the format check, different on every call. */
function uniqueGstin(): string {
  const hex = randomUUID().replaceAll('-', '');
  const n = (i: number) => parseInt(hex.slice(i, i + 2), 16);
  const digit = (i: number) => String(n(i) % 10);
  const letter = (i: number) => String.fromCharCode(65 + (n(i) % 26));
  return [
    digit(0),
    digit(2),
    letter(4),
    letter(6),
    letter(8),
    letter(10),
    letter(12),
    digit(14),
    digit(16),
    digit(18),
    digit(20),
    letter(22),
    '123456789'[n(24) % 9],
    'Z',
    letter(26),
  ].join('');
}

function operatorBody(overrides: Record<string, unknown> = {}) {
  return {
    legalName: `Coastal Rotors ${randomUUID().slice(0, 8)} Private Limited`,
    tradingName: 'Coastal Rotors',
    registrationNumber: `U62100/MH2015/${randomUUID().slice(0, 8)}`,
    taxNumber: uniqueGstin(),
    contactPhone: '+914842001234',
    contactName: 'Meera Nair',
    email: uniqueEmail('invited-admin'),
    ...overrides,
  };
}

async function addOperator(
  staff: APIRequestContext,
  body: Record<string, unknown>,
  key: string = randomUUID(),
) {
  return staff.post('admin/operators', {
    headers: { ...(await csrfHeaders(staff)), 'Idempotency-Key': key },
    data: body,
  });
}

async function resend(
  staff: APIRequestContext,
  operatorId: string,
  key: string = randomUUID(),
) {
  return staff.post(`admin/operators/${operatorId}/resend-invite`, {
    headers: { ...(await csrfHeaders(staff)), 'Idempotency-Key': key },
  });
}

/** Adds an operator as operations and returns its id and invitation link. */
async function invited(staff: APIRequestContext) {
  const body = operatorBody();
  const created = await addOperator(staff, body);
  expect(created.status()).toBe(201);
  const id = (await created.json()).data.id as string;
  return { id, body, token: await latestLinkToken(staff, body.email) };
}

async function accept(
  visitor: APIRequestContext,
  token: string,
  acceptTerms?: boolean,
) {
  return visitor.post('auth/password/reset', {
    data: { token, password: PASSWORD, acceptTerms },
  });
}

function errorOf(body: unknown) {
  return (body as { error: { code: string; details: unknown[] } }).error;
}

async function newContext(playwright: Playwright, baseURL?: string) {
  return playwright.request.newContext({ baseURL });
}

test.describe('POST /admin/operators', () => {
  test('operations add an operator; its administrator accepts the terms with the link and reaches onboarding', async ({
    request,
    playwright,
    baseURL,
  }) => {
    await signIn(request, 'ops');
    const body = operatorBody();
    const opsId = await withPrisma(
      async (prisma) =>
        (
          await prisma.user.findUniqueOrThrow({
            where: { email: 'ops@flyviman.test' },
          })
        ).id,
    );
    const opsConsentsBefore = await withPrisma((prisma) =>
      prisma.consent.count({ where: { userId: opsId } }),
    );

    const created = await addOperator(request, body);
    expect(created.status()).toBe(201);
    const operator = (await created.json()).data;
    expect(operator).toMatchObject({
      status: 'DRAFT',
      legalName: body.legalName,
      tradingName: 'Coastal Rotors',
      registrationNumber: body.registrationNumber,
      taxNumber: body.taxNumber,
      contactName: 'Meera Nair',
      contactEmail: body.email,
      contactPhone: '+914842001234',
      invitePending: true,
      documents: [],
    });
    // Nothing in this flow carries or links to the operator's rates (D-179).
    expect(
      Object.keys(operator).filter((key) => /pric|rate|commission/i.test(key)),
    ).toEqual([]);

    // Audited with operations as the actor, with no personal data.
    const audits = await withPrisma((prisma) =>
      prisma.auditLog.findMany({
        where: { entityId: operator.id, action: 'operator.create_by_admin' },
      }),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: opsId, actorRole: 'OPS' });
    expect(JSON.stringify(audits[0].after)).not.toContain(body.email);
    expect(JSON.stringify(audits[0].after)).not.toContain(body.taxNumber);

    // One email, whose link asks for the terms; no link to rates in it.
    const messages = await outbox(request, body.email);
    expect(messages).toHaveLength(1);
    expect(messages[0].subject).toContain('Coastal Rotors');
    expect(messages[0].body).toMatch(/\/reset-password\?token=[\w-]+&terms=1/);
    expect(messages[0].body).not.toContain('/pricing');

    // The invitee cannot sign in before accepting.
    const invitee = await newContext(playwright, baseURL);
    expect(
      (
        await invitee.post('auth/login', {
          data: { email: body.email, password: PASSWORD },
        })
      ).status(),
    ).toBe(401);

    // Without the terms: refused, and the link keeps working.
    const token = await latestLinkToken(invitee, body.email);
    const refused = await accept(invitee, token);
    expect(refused.status()).toBe(400);
    expect(errorOf(await refused.json())).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ field: 'acceptTerms', issue: 'must be true' }],
    });
    const before = new Date();
    expect((await accept(invitee, token, true)).status()).toBe(204);
    // Used once.
    const again = await accept(invitee, token, true);
    expect(again.status()).toBe(400);
    expect(errorOf(await again.json()).code).toBe('AUTH_TOKEN_INVALID');

    // The consents are the invitee's, recorded when they accepted; none for
    // the member of staff who added the operator.
    const inviteeId = await withPrisma(
      async (prisma) =>
        (await prisma.user.findUniqueOrThrow({ where: { email: body.email } }))
          .id,
    );
    const consents = await withPrisma((prisma) =>
      prisma.consent.findMany({ where: { userId: inviteeId } }),
    );
    expect(consents.map((consent) => consent.type).sort()).toEqual([
      'PRIVACY',
      'TERMS',
    ]);
    for (const consent of consents) {
      expect(consent.acceptedAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime() - 1000,
      );
    }
    expect(
      await withPrisma((prisma) =>
        prisma.consent.count({ where: { userId: opsId } }),
      ),
    ).toBe(opsConsentsBefore);

    // Signed in, the administrator reaches the onboarding profile in DRAFT.
    const login = await invitee.post('auth/login', {
      data: { email: body.email, password: PASSWORD },
    });
    expect(login.status()).toBe(200);
    expect((await login.json()).data).toMatchObject({
      role: 'OPERATOR_ADMIN',
      status: 'ACTIVE',
    });
    const profile = await invitee.get('operator/profile');
    expect(profile.status()).toBe(200);
    expect((await profile.json()).data).toMatchObject({
      id: operator.id,
      status: 'DRAFT',
      legalName: body.legalName,
      taxNumber: body.taxNumber,
    });
    expect((await profile.json()).data.missing).toContain('businessAddress');
    const update = await invitee.patch('operator/profile', {
      headers: await csrfHeaders(invitee),
      data: { serviceCategories: ['HELICOPTER'] },
    });
    expect(update.status()).toBe(200);

    // Accepted: nothing is pending, and there is nothing to send again.
    const detail = await request.get(`admin/operators/${operator.id}`);
    expect((await detail.json()).data.invitePending).toBe(false);
    const late = await resend(request, operator.id);
    expect(late.status()).toBe(409);
    expect(errorOf(await late.json()).code).toBe('OPERATOR_INVITE_NOT_PENDING');
    await invitee.dispose();
  });

  test('an email, GSTIN or registration number already registered is refused, naming the existing operator', async ({
    request,
  }) => {
    await signIn(request, 'ops');
    const first = await invited(request);

    const sameEmail = await addOperator(
      request,
      operatorBody({ email: first.body.email.toUpperCase() }),
    );
    expect(sameEmail.status()).toBe(409);
    expect(errorOf(await sameEmail.json())).toMatchObject({
      code: 'USER_ALREADY_EXISTS',
      details: [
        { field: 'email', issue: 'is already in use' },
        { field: 'operatorId', issue: first.id },
      ],
    });

    const sameGstin = operatorBody({
      taxNumber: ` ${first.body.taxNumber.toLowerCase()} `,
    });
    const gstin = await addOperator(request, sameGstin);
    expect(gstin.status()).toBe(409);
    expect(errorOf(await gstin.json())).toMatchObject({
      code: 'OPERATOR_ALREADY_EXISTS',
      details: [
        { field: 'taxNumber', issue: 'is already registered' },
        { field: 'operatorId', issue: first.id },
      ],
    });

    // Compared without case, spaces or punctuation.
    const sameRegistration = operatorBody({
      registrationNumber: first.body.registrationNumber
        .replaceAll('/', ' - ')
        .toLowerCase(),
    });
    const registration = await addOperator(request, sameRegistration);
    expect(registration.status()).toBe(409);
    expect(errorOf(await registration.json())).toMatchObject({
      code: 'OPERATOR_ALREADY_EXISTS',
      details: [
        { field: 'registrationNumber', issue: 'is already registered' },
        { field: 'operatorId', issue: first.id },
      ],
    });

    // None of the refused requests created an account or sent an email.
    for (const refused of [sameGstin, sameRegistration]) {
      expect(
        await withPrisma((prisma) =>
          prisma.user.findUnique({ where: { email: refused.email } }),
        ),
      ).toBeNull();
      expect(await outbox(request, refused.email)).toHaveLength(0);
    }

    // An email belonging to someone who is not an operator: no operator named.
    const customer = await addOperator(
      request,
      operatorBody({ email: 'customer@flyviman.test' }),
    );
    expect(customer.status()).toBe(409);
    expect(errorOf(await customer.json())).toMatchObject({
      code: 'USER_ALREADY_EXISTS',
      details: [{ field: 'email', issue: 'is already in use' }],
    });
  });

  test('a repeat with the same Idempotency-Key returns the first answer and sends one invitation', async ({
    request,
  }) => {
    await signIn(request, 'superAdmin');
    const body = operatorBody();
    const key = randomUUID();
    const first = await addOperator(request, body, key);
    expect(first.status()).toBe(201);
    const repeat = await addOperator(request, body, key);
    expect(repeat.status()).toBe(201);
    expect(repeat.headers()['idempotent-replayed']).toBe('true');
    expect((await repeat.json()).data.id).toBe((await first.json()).data.id);
    expect(await outbox(request, body.email)).toHaveLength(1);

    // The same key with another body is refused.
    const other = await addOperator(request, operatorBody(), key);
    expect(other.status()).toBe(409);
    expect(errorOf(await other.json()).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('the request is validated', async ({ request }) => {
    await signIn(request, 'ops');
    const response = await addOperator(
      request,
      operatorBody({ legalName: ' ', taxNumber: 'NOT-A-GSTIN' }),
    );
    expect(response.status()).toBe(400);
    const error = errorOf(await response.json());
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(
      (error.details as { field: string }[]).map((detail) => detail.field),
    ).toEqual(expect.arrayContaining(['legalName', 'taxNumber']));

    const noKey = await request.post('admin/operators', {
      headers: await csrfHeaders(request),
      data: operatorBody(),
    });
    expect(noKey.status()).toBe(400);
  });

  test('finance can neither add an operator nor send an invitation again', async ({
    request,
    playwright,
    baseURL,
  }) => {
    await signIn(request, 'ops');
    const { id } = await invited(request);

    const finance = await newContext(playwright, baseURL);
    await signIn(finance, 'finance');
    const add = await addOperator(finance, operatorBody());
    expect(add.status()).toBe(403);
    expect(errorOf(await add.json()).code).toBe('FORBIDDEN');
    const again = await resend(finance, id);
    expect(again.status()).toBe(403);
    expect(errorOf(await again.json()).code).toBe('FORBIDDEN');
    // Finance still reads the operator, pending invitation included.
    const detail = await finance.get(`admin/operators/${id}`);
    expect(detail.status()).toBe(200);
    expect((await detail.json()).data.invitePending).toBe(true);
    await finance.dispose();
  });
});

test.describe('POST /admin/operators/:id/resend-invite', () => {
  test('sends a new link and cancels the earlier one; a repeat with the same key sends nothing', async ({
    request,
    playwright,
    baseURL,
  }) => {
    await signIn(request, 'ops');
    const { id, body, token: first } = await invited(request);

    const key = randomUUID();
    const sent = await resend(request, id, key);
    expect(sent.status()).toBe(200);
    expect((await sent.json()).data).toMatchObject({ id, invitePending: true });
    const repeat = await resend(request, id, key);
    expect(repeat.status()).toBe(200);
    expect(repeat.headers()['idempotent-replayed']).toBe('true');

    const messages = await outbox(request, body.email);
    expect(messages).toHaveLength(2);
    const second = await latestLinkToken(request, body.email);
    expect(second).not.toBe(first);
    expect(
      await withPrisma((prisma) =>
        prisma.auditLog.count({
          where: { entityId: id, action: 'operator.reinvite' },
        }),
      ),
    ).toBe(1);

    const invitee = await newContext(playwright, baseURL);
    const old = await accept(invitee, first, true);
    expect(old.status()).toBe(400);
    expect(errorOf(await old.json()).code).toBe('AUTH_TOKEN_INVALID');
    expect((await accept(invitee, second, true)).status()).toBe(204);
    await invitee.dispose();
  });

  test('sends at most five invitation emails an hour per operator, the first included', async ({
    request,
  }) => {
    await signIn(request, 'ops');
    const hour = () => Math.floor(Date.now() / 3_600_000);
    const started = hour();
    const { id, body } = await invited(request);
    for (let i = 1; i < 5; i += 1) {
      expect((await resend(request, id)).status()).toBe(200);
    }
    const over = await resend(request, id);
    // The count is per clock hour: a run across the hour proves nothing.
    test.skip(hour() !== started, 'the hourly count rolled over mid-test');
    expect(over.status()).toBe(429);
    expect(errorOf(await over.json()).code).toBe('RATE_LIMITED');
    expect(await outbox(request, body.email)).toHaveLength(5);
    expect(
      await withPrisma((prisma) =>
        prisma.auditLog.count({
          where: { entityId: id, action: 'operator.reinvite' },
        }),
      ),
    ).toBe(4);
  });

  test('answers 404 for an unknown operator and 409 for one that signed itself up', async ({
    request,
  }) => {
    await signIn(request, 'ops');
    const unknown = await resend(request, randomUUID());
    expect(unknown.status()).toBe(404);

    // The seeded operator registered itself: its administrator is active.
    const seeded = await withPrisma((prisma) =>
      prisma.operatorMember.findFirstOrThrow({
        where: { user: { email: 'operator@flyviman.test' } },
        select: { operatorId: true },
      }),
    );
    const selfRegistered = await resend(request, seeded.operatorId);
    expect(selfRegistered.status()).toBe(409);
    expect(errorOf(await selfRegistered.json()).code).toBe(
      'OPERATOR_INVITE_NOT_PENDING',
    );
  });
});
