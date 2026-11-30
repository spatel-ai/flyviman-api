import {
  type APIRequestContext,
  expect,
  type PlaywrightWorkerArgs,
  test,
} from '@playwright/test';
import { registerOperator } from './support/data.js';
import { withPrisma } from './support/db.js';
import {
  addAircraftDocument,
  aircraftBody,
  approvedOperator,
  COMPANY,
} from './support/fleet.js';
import { inDays, listedJet, locationId, searchFor } from './support/pricing.js';
import { csrfHeaders, signIn } from './support/session.js';

/**
 * Short-notice pricing (CR-4): prices rise as departure nears. The curves
 * are Flyviman's (owner, 2026-11-30): finance and super administrators set
 * the platform and category curves through the pricing rules, and an
 * operator's fleet and aircraft curves here, with a reason. Operators and
 * operations neither see nor change them.
 */

const REASON = 'Short-notice curve agreed with the operator on 30 November';

const RATE = {
  hourlyRateMinor: 18_000_000,
  taxInclusive: false,
  commissionInclusive: false,
  minBillableHours: null,
};

const ONE_WEEK = {
  enabled: true,
  steps: [
    { minDays: 7, factor: 1 },
    { minDays: 0, factor: 1.3 },
  ],
};

const DEFAULT_STEPS = [
  { minDays: 14, factor: 1 },
  { minDays: 10, factor: 1.2 },
  { minDays: 7, factor: 1.3 },
  { minDays: 4, factor: 1.4 },
  { minDays: 2, factor: 1.5 },
  { minDays: 1, factor: 1.8 },
  { minDays: 0, factor: 2 },
];

type Line = { code: string; label: string; amountMinor: number };

async function as(
  playwright: PlaywrightWorkerArgs['playwright'],
  baseURL: string | undefined,
  account: 'finance' | 'ops' | 'superAdmin',
) {
  const context = await playwright.request.newContext({ baseURL });
  await signIn(context, account);
  return context;
}

async function operatorIdOf(request: APIRequestContext): Promise<string> {
  const me = await request.get('operator/me');
  expect(me.status()).toBe(200);
  return (await me.json()).data.operatorId as string;
}

async function setRate(request: APIRequestContext, aircraftId: string) {
  const response = await request.put(
    `operator/aircraft/${aircraftId}/pricing`,
    {
      headers: await csrfHeaders(request),
      data: RATE,
    },
  );
  expect(response.status()).toBe(200);
}

async function put(
  context: APIRequestContext,
  path: string,
  data: object,
  status = 200,
) {
  const response = await context.put(path, {
    headers: await csrfHeaders(context),
    data,
  });
  expect(response.status(), await response.text()).toBe(status);
  return (await response.json()) as {
    data: Record<string, unknown>;
    error: { code: string; details: { field: string }[] };
  };
}

/** The result's customer breakdown and its stored calculation. */
async function priced(
  request: APIRequestContext,
  trip: Parameters<typeof searchFor>[1],
) {
  const { searchId, result } = await searchFor(request, trip);
  const detail = (
    await (
      await request.get(`search/${searchId}/results/${result.resultId}`)
    ).json()
  ).data as { breakdown: Line[]; price: { amountMinor: number } };
  const stored = await withPrisma((prisma) =>
    prisma.priceCalculation.findFirstOrThrow({
      where: { searchId, aircraftId: trip.aircraftId },
      select: { baseMinor: true, breakdown: true, appliedRules: true },
    }),
  );
  return { detail, stored };
}

/** Today's date in India, YYYY-MM-DD. */
function indiaDate(date: Date): string {
  return new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

test.describe('short-notice curves set by Flyviman', () => {
  test('finance sets an aircraft curve with a reason: audited, used by search, never shown to or told to the operator', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    const { aircraftId } = trip;
    await setRate(request, aircraftId);
    const operatorId = await operatorIdOf(request);

    // Before anything is set: the platform default applies.
    const finance = await as(playwright, baseURL, 'finance');
    const path = `admin/operators/${operatorId}/aircraft/${aircraftId}/pricing/short-notice`;
    const read = await finance.get(path);
    expect(read.status()).toBe(200);
    expect((await read.json()).data).toEqual({
      own: null,
      effective: { enabled: true, steps: DEFAULT_STEPS, source: 'PLATFORM' },
      masterEnabled: true,
      platformDefault: { enabled: true, steps: DEFAULT_STEPS },
    });

    // The default curve: the customer sees a labelled line inside 14 days.
    const first = await priced(request, trip);
    const line = first.detail.breakdown.find((l) => l.code === 'SHORT_NOTICE');
    expect(line?.label).toMatch(
      /^Short-notice adjustment \(departs in \d+ days\)$/,
    );
    expect(line!.amountMinor).toBeGreaterThan(0);
    expect(JSON.stringify(first.detail.breakdown)).not.toContain('basis');
    const sum = first.detail.breakdown.reduce((t, l) => t + l.amountMinor, 0);
    expect(sum).toBe(first.detail.price.amountMinor);

    // An aircraft curve, steps given from the day itself up, stored from
    // the furthest out.
    const saved = await put(finance, path, {
      enabled: true,
      steps: [...ONE_WEEK.steps].reverse(),
      reason: REASON,
    });
    expect(saved.data).toEqual({
      own: ONE_WEEK,
      effective: { ...ONE_WEEK, source: 'AIRCRAFT' },
      masterEnabled: true,
      platformDefault: { enabled: true, steps: DEFAULT_STEPS },
    });

    // Rule 6: actor, reason, before and after.
    const financeUser = await withPrisma((prisma) =>
      prisma.user.findFirstOrThrow({
        where: { email: 'finance@flyviman.test' },
        select: { id: true },
      }),
    );
    const audit = await withPrisma(async (prisma) => {
      const rule = await prisma.pricingRule.findFirstOrThrow({
        where: {
          scope: 'AIRCRAFT',
          scopeRef: aircraftId,
          type: 'SHORT_NOTICE',
          isActive: true,
        },
      });
      return prisma.auditLog.findFirstOrThrow({
        where: { action: 'pricing_rule.change', entityId: rule.id },
      });
    });
    expect(audit).toMatchObject({
      actorId: financeUser.id,
      actorRole: 'FINANCE_ADMIN',
      reason: REASON,
      after: { type: 'SHORT_NOTICE', version: 1, config: ONE_WEEK },
    });

    // The next search uses the aircraft's curve: 1.3 inside the week.
    const second = await priced(request, trip);
    const stored = second.stored.breakdown as Line[];
    const uplift = stored.find((l) => l.code === 'SHORT_NOTICE')!.amountMinor;
    const before = Number(second.stored.baseMinor) - uplift;
    expect(Math.abs(uplift - before * 0.3)).toBeLessThanOrEqual(0.5);
    expect(
      (second.stored.appliedRules as { type: string; scope: string }[]).find(
        (rule) => rule.type === 'SHORT_NOTICE',
      ),
    ).toMatchObject({ scope: 'AIRCRAFT' });

    // Saving the same curve again writes nothing.
    await put(finance, path, { ...ONE_WEEK, reason: REASON });
    // Switched off for this aircraft, steps kept; then inherits again.
    const off = await put(finance, path, {
      ...ONE_WEEK,
      enabled: false,
      reason: REASON,
    });
    expect(off.data).toMatchObject({
      own: { ...ONE_WEEK, enabled: false },
      effective: { enabled: false, source: 'AIRCRAFT' },
    });
    const third = await priced(request, trip);
    expect(
      third.detail.breakdown.find((l) => l.code === 'SHORT_NOTICE'),
    ).toBeUndefined();
    const inherited = await put(finance, path, {
      inherit: true,
      reason: REASON,
    });
    expect(inherited.data).toMatchObject({
      own: null,
      effective: { source: 'PLATFORM' },
    });
    const versions = await withPrisma((prisma) =>
      prisma.pricingRule.count({
        where: { scopeRef: aircraftId, type: 'SHORT_NOTICE' },
      }),
    );
    expect(versions).toBe(2);

    // The operator is neither told nor shown: no notice, no route, and its
    // rates keep their own "last changed by Flyviman".
    const notices = await withPrisma(async (prisma) => {
      const members = await prisma.operatorMember.findMany({
        where: { operatorId },
        select: { userId: true },
      });
      return prisma.notification.count({
        where: {
          userId: { in: members.map((member) => member.userId) },
          templateKey: 'operator.rates_changed',
        },
      });
    });
    expect(notices).toBe(0);
    const rates = await request.get(`operator/aircraft/${aircraftId}/pricing`);
    expect((await rates.json()).data.lastChangedByFlyvimanAt).toBeNull();
    for (const hidden of [
      'operator/pricing/short-notice',
      `operator/aircraft/${aircraftId}/pricing/short-notice`,
    ]) {
      expect((await request.get(hidden)).status()).toBe(404);
    }
    const created = await request.post('operator/aircraft', {
      headers: await csrfHeaders(request),
      data: { ...aircraftBody(trip.mumbai), shortNotice: ONE_WEEK },
    });
    expect(created.status()).toBe(400);
    await finance.dispose();
  });

  test('a fleet curve applies to the fleet; an aircraft curve still wins', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    await setRate(request, trip.aircraftId);
    const operatorId = await operatorIdOf(request);
    const admin = await as(playwright, baseURL, 'superAdmin');
    const fleet = `admin/operators/${operatorId}/pricing/short-notice`;

    const read = await admin.get(fleet);
    expect((await read.json()).data).toMatchObject({
      own: null,
      effective: { source: 'PLATFORM' },
      masterEnabled: true,
    });
    const off = await put(admin, fleet, {
      enabled: false,
      steps: DEFAULT_STEPS,
      reason: REASON,
    });
    expect(off.data).toMatchObject({
      own: { enabled: false, steps: DEFAULT_STEPS },
      effective: { enabled: false, source: 'OPERATOR' },
    });
    const { detail } = await priced(request, trip);
    expect(
      detail.breakdown.find((l) => l.code === 'SHORT_NOTICE'),
    ).toBeUndefined();

    const aircraft = `admin/operators/${operatorId}/aircraft/${trip.aircraftId}/pricing/short-notice`;
    expect(
      (await (await admin.get(aircraft)).json()).data.effective,
    ).toMatchObject({ enabled: false, source: 'OPERATOR' });
    await put(admin, aircraft, { ...ONE_WEEK, reason: REASON });
    const again = await priced(request, trip);
    expect(
      again.detail.breakdown.find((l) => l.code === 'SHORT_NOTICE'),
    ).toBeDefined();
    await admin.dispose();
  });

  test('curves are validated, need a reason, and only an approved operator’s can change', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const finance = await as(playwright, baseURL, 'finance');
    const path = `admin/operators/${operatorId}/aircraft/${trip.aircraftId}/pricing/short-notice`;
    const field = async (data: object) =>
      (await put(finance, path, data, 400)).error.details.map((d) => d.field);

    expect(
      await field({
        enabled: true,
        steps: [
          { minDays: 3, factor: 1.2 },
          { minDays: 3, factor: 1.4 },
        ],
        reason: REASON,
      }),
    ).toEqual(['steps[1].minDays']);
    expect(
      (
        await field({
          enabled: true,
          steps: [{ minDays: 3, factor: 3.5 }],
          reason: REASON,
        })
      ).join(),
    ).toMatch(/factor/);
    expect(
      (
        await field({
          enabled: true,
          steps: Array.from({ length: 13 }, (_, minDays) => ({
            minDays,
            factor: 1.1,
          })),
          reason: REASON,
        })
      ).join(),
    ).toMatch(/steps/);
    expect(await field({ enabled: true, steps: [], reason: REASON })).toEqual([
      'steps',
    ]);
    expect(
      await field({ inherit: true, enabled: false, reason: REASON }),
    ).toEqual(['inherit']);
    expect((await field({ ...ONE_WEEK })).join()).toMatch(/reason/);
    expect((await field({ ...ONE_WEEK, reason: 'short' })).join()).toMatch(
      /reason/,
    );

    // Off with no steps is allowed.
    await put(finance, path, { enabled: false, steps: [], reason: REASON });

    // Another operator's aircraft, or an unknown operator: 404.
    const other = await playwright.request.newContext({ baseURL });
    const otherTrip = await listedJet({ request: other, playwright, baseURL });
    const crossed = await finance.get(
      `admin/operators/${operatorId}/aircraft/${otherTrip.aircraftId}/pricing/short-notice`,
    );
    expect(crossed.status()).toBe(404);
    const unknown = await finance.get(
      'admin/operators/00000000-0000-4000-8000-000000000000/pricing/short-notice',
    );
    expect(unknown.status()).toBe(404);
    await other.dispose();

    // An operator that is not approved: read, but no change (409).
    const draft = await playwright.request.newContext({ baseURL });
    await registerOperator(draft);
    const patch = await draft.patch('operator/profile', {
      headers: await csrfHeaders(draft),
      data: COMPANY,
    });
    const draftId = (await patch.json()).data.id as string;
    const draftPath = `admin/operators/${draftId}/pricing/short-notice`;
    expect((await finance.get(draftPath)).status()).toBe(200);
    const refused = await put(
      finance,
      draftPath,
      { ...ONE_WEEK, reason: REASON },
      409,
    );
    expect(refused.error.code).toBe('OPERATOR_NOT_APPROVED');
    await draft.dispose();
    await finance.dispose();
  });

  test('operations and operators cannot read or change a curve (D-179)', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const paths = [
      `admin/operators/${operatorId}/pricing/short-notice`,
      `admin/operators/${operatorId}/aircraft/${trip.aircraftId}/pricing/short-notice`,
    ];
    const ops = await as(playwright, baseURL, 'ops');
    for (const path of paths) {
      expect((await ops.get(path)).status()).toBe(403);
      await put(ops, path, { ...ONE_WEEK, reason: REASON }, 403);
      expect((await request.get(path)).status()).toBe(403);
      await put(request, path, { ...ONE_WEEK, reason: REASON }, 403);
    }
    // The platform and category curves are finance's in the pricing rules.
    const rules = await ops.get('admin/pricing-rules', {
      params: { type: 'SHORT_NOTICE' },
    });
    expect(rules.status()).toBe(403);
    await ops.dispose();
  });
});

test.describe('platform and category curves', () => {
  test('the seeded platform curve is on, can be switched off but not ended, and is validated', async ({
    playwright,
    baseURL,
  }) => {
    const finance = await as(playwright, baseURL, 'finance');
    const list = await finance.get('admin/pricing-rules', {
      params: { type: 'SHORT_NOTICE', scope: 'PLATFORM', active: true },
    });
    expect(list.status()).toBe(200);
    const [platform] = (await list.json()).data;
    expect(platform).toMatchObject({
      config: { enabled: true, steps: DEFAULT_STEPS },
      editable: true,
    });
    const headers = await csrfHeaders(finance);
    const bad = await finance.patch(`admin/pricing-rules/${platform.id}`, {
      headers,
      data: {
        config: { enabled: true, steps: [{ minDays: 0, factor: 3.5 }] },
        reason: REASON,
      },
    });
    expect(bad.status()).toBe(400);
    expect((await bad.json()).error.details[0].field).toBe(
      'config.steps[0].factor',
    );
    const ended = await finance.post(
      `admin/pricing-rules/${platform.id}/deactivate`,
      { headers, data: { reason: REASON } },
    );
    expect(ended.status()).toBe(409);
    expect((await ended.json()).error.code).toBe('PRICING_RULE_REQUIRED');
    await finance.dispose();
  });

  test('a category master switch off beats an operator’s curve', async ({
    request,
    playwright,
    baseURL,
  }) => {
    // MIDSIZE_JET: no other test prices this category.
    const CATEGORY = 'MIDSIZE_JET';
    const endCategoryRules = () =>
      withPrisma((prisma) =>
        prisma.pricingRule.updateMany({
          where: {
            type: 'SHORT_NOTICE',
            scope: 'CATEGORY',
            scopeRef: CATEGORY,
            isActive: true,
          },
          data: { isActive: false, validTo: new Date() },
        }),
      );
    await endCategoryRules();
    const trip = await listedJet({ request, playwright, baseURL });
    await withPrisma((prisma) =>
      prisma.aircraft.update({
        where: { id: trip.aircraftId },
        data: { category: CATEGORY },
      }),
    );
    await setRate(request, trip.aircraftId);
    const operatorId = await operatorIdOf(request);
    const finance = await as(playwright, baseURL, 'finance');
    await put(finance, `admin/operators/${operatorId}/pricing/short-notice`, {
      ...ONE_WEEK,
      reason: REASON,
    });
    const before = await priced(request, trip);
    expect(
      before.detail.breakdown.find((l) => l.code === 'SHORT_NOTICE'),
    ).toBeDefined();

    try {
      const created = await finance.post('admin/pricing-rules', {
        headers: await csrfHeaders(finance),
        data: {
          type: 'SHORT_NOTICE',
          scope: 'CATEGORY',
          scopeRef: CATEGORY,
          config: { enabled: false, steps: [] },
          reason: REASON,
        },
      });
      expect(created.status()).toBe(201);

      const after = await priced(request, trip);
      expect(
        after.detail.breakdown.find((l) => l.code === 'SHORT_NOTICE'),
      ).toBeUndefined();
      expect(
        (after.stored.appliedRules as { type: string; scope: string }[]).find(
          (rule) => rule.type === 'SHORT_NOTICE',
        ),
      ).toMatchObject({ scope: 'CATEGORY' });
      const view = await finance.get(
        `admin/operators/${operatorId}/aircraft/${trip.aircraftId}/pricing/short-notice`,
      );
      expect((await view.json()).data).toMatchObject({
        masterEnabled: false,
        effective: { enabled: false, source: 'CATEGORY' },
      });
    } finally {
      await endCategoryRules();
      await finance.dispose();
    }
  });
});

test.describe('fare calendar', () => {
  test('daily estimates carry the default curve’s factor inside 14 days, none beyond', async ({
    request,
    playwright,
    baseURL,
  }) => {
    // Chennai to Hyderabad: a route no other test offers, so the cheapest
    // aircraft each day is this one and the calendar cache is this test's.
    await approvedOperator(request, playwright, baseURL);
    const chennai = await locationId(request, 'MAA');
    const hyderabad = await locationId(request, 'HYD');
    const created = await request.post('operator/aircraft', {
      headers: await csrfHeaders(request),
      data: aircraftBody(chennai),
    });
    expect(created.status()).toBe(201);
    const aircraftId = (await created.json()).data.id as string;
    for (const type of ['REGISTRATION', 'AIRWORTHINESS', 'INSURANCE']) {
      await addAircraftDocument(request, aircraftId, type);
    }
    await withPrisma((prisma) =>
      prisma.aircraft.update({
        where: { id: aircraftId },
        data: { listingStatus: 'APPROVED' },
      }),
    );
    await setRate(request, aircraftId);
    const slot = await request.post(
      `operator/aircraft/${aircraftId}/availability/slots`,
      {
        headers: await csrfHeaders(request),
        data: {
          startsAt: new Date(Date.now() + 60_000).toISOString(),
          endsAt: inDays(20, 0).toISOString(),
          kind: 'OPEN',
        },
      },
    );
    expect(slot.status()).toBe(201);

    const today = indiaDate(new Date());
    const months = [
      ...new Set([today.slice(0, 7), indiaDate(inDays(19)).slice(0, 7)]),
    ];
    const days: {
      date: string;
      lowest: { amountMinor: number } | null;
      shortNoticeFactor: number | null;
    }[] = [];
    for (const month of months) {
      const response = await request.get('search/calendar', {
        params: {
          category: 'PRIVATE_CHARTER',
          originId: chennai,
          destinationId: hyderabad,
          month,
          passengerCount: 2,
        },
      });
      expect(response.status()).toBe(200);
      days.push(...(await response.json()).data.days);
    }
    const expected = (left: number) =>
      left >= 14
        ? null
        : left >= 10
          ? 1.2
          : left >= 7
            ? 1.3
            : left >= 4
              ? 1.4
              : left >= 2
                ? 1.5
                : left === 1
                  ? 1.8
                  : 2;
    const priced = days
      .filter((day) => day.lowest)
      .map((day) => ({
        left: Math.round(
          (Date.parse(day.date) - Date.parse(today)) / 86_400_000,
        ),
        amount: day.lowest!.amountMinor,
        factor: day.shortNoticeFactor,
      }))
      .filter((day) => day.left <= 18);
    // Inside and beyond the curve's window.
    expect(priced.some((day) => day.left < 14)).toBe(true);
    expect(priced.some((day) => day.left >= 14)).toBe(true);
    for (const day of priced) {
      expect(day.factor, `${day.left} days out`).toBe(expected(day.left));
    }
    // The estimate rises toward the near dates.
    const at = (left: number) => priced.find((day) => day.left === left);
    const far = at(15) ?? at(16);
    const near = at(3) ?? at(2);
    expect(far && near).toBeTruthy();
    expect(near!.amount).toBeGreaterThan(far!.amount);
    // Unpriced days carry no factor.
    for (const day of days.filter((entry) => !entry.lowest)) {
      expect(day.shortNoticeFactor).toBeNull();
    }
  });
});
