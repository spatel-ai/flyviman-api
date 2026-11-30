import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type PlaywrightWorkerArgs,
  test,
} from '@playwright/test';
import { registerOperator } from './support/data.js';
import { withPrisma } from './support/db.js';
import { COMPANY } from './support/fleet.js';
import { listedJet, searchFor } from './support/pricing.js';
import { csrfHeaders, signIn } from './support/session.js';

/**
 * Finance and super administrators change an approved operator's rates on
 * its behalf, with a reason (CR-3 F3): audited, told to the operator,
 * refused for operations and for an operator that is not approved.
 */

const REASON = 'Rates agreed with the operator by email on 28 November';

const RATE = {
  hourlyRateMinor: 18_000_000,
  taxInclusive: false,
  commissionInclusive: false,
  minBillableHours: null,
};

async function staff(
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

test.describe('admin changes to operator rates', () => {
  test("finance changes an aircraft's rate: a new version audited with the reason, told to the operator, and used by the next search", async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    const { aircraftId } = trip;
    const operatorId = await operatorIdOf(request);
    const own = await request.put(`operator/aircraft/${aircraftId}/pricing`, {
      headers: await csrfHeaders(request),
      data: RATE,
    });
    expect(own.status()).toBe(200);
    expect((await own.json()).data.lastChangedByFlyvimanAt).toBeNull();
    const before = (await searchFor(request, trip)).result.price
      .amountMinor as number;

    const finance = await staff(playwright, baseURL, 'finance');
    const path = `admin/operators/${operatorId}/aircraft/${aircraftId}/pricing`;
    const read = await finance.get(path);
    expect(read.status()).toBe(200);
    expect((await read.json()).data).toMatchObject({
      aircraftId,
      hourlyRateMinor: 18_000_000,
    });

    const saved = await finance.put(path, {
      headers: await csrfHeaders(finance),
      data: { ...RATE, hourlyRateMinor: 36_000_000, reason: REASON },
    });
    expect(saved.status()).toBe(200);
    const changed = (await saved.json()).data;
    expect(changed).toMatchObject({ hourlyRateMinor: 36_000_000 });
    expect(Date.parse(changed.lastChangedByFlyvimanAt)).not.toBeNaN();

    // Rule 6: actor, reason, before and after.
    const audit = await withPrisma(async (prisma) => {
      const rules = await prisma.pricingRule.findMany({
        where: { scopeRef: aircraftId, type: 'HOURLY_RATE' },
        select: { id: true },
      });
      return prisma.auditLog.findFirstOrThrow({
        where: {
          action: 'pricing_rule.change',
          entityId: { in: rules.map((rule) => rule.id) },
          reason: REASON,
        },
      });
    });
    const financeUser = await withPrisma((prisma) =>
      prisma.user.findFirstOrThrow({
        where: { email: 'finance@flyviman.test' },
        select: { id: true },
      }),
    );
    expect(audit).toMatchObject({
      actorId: financeUser.id,
      actorRole: 'FINANCE_ADMIN',
      before: { version: 1, config: { amountMinor: 18_000_000 } },
      after: { version: 2, config: { amountMinor: 36_000_000 } },
    });

    // The next search prices with the new rate.
    const after = (await searchFor(request, trip)).result.price;
    expect(after.priceType).toBe('ESTIMATE');
    expect(after.amountMinor).toBeGreaterThan(before);

    // The operator sees the change and when Flyviman made it, and is told
    // why, without the amount.
    const mine = await request.get(`operator/aircraft/${aircraftId}/pricing`);
    expect((await mine.json()).data).toMatchObject({
      hourlyRateMinor: 36_000_000,
      lastChangedByFlyvimanAt: changed.lastChangedByFlyvimanAt,
    });
    const inbox = (await (await request.get('me/notifications')).json())
      .data as {
      templateKey: string;
      title: string;
      body: string;
      href: string;
    }[];
    const notice = inbox.find(
      (item) => item.templateKey === 'operator.rates_changed',
    );
    expect(notice).toMatchObject({
      title: 'Rates changed by Flyviman',
      href: `/operator/aircraft/${aircraftId}`,
    });
    expect(notice!.body).toContain(REASON);
    expect(notice!.body).not.toMatch(/₹|36,000|3,60,000|36000000/);

    // Saving the same values again writes nothing and tells no one.
    const again = await finance.put(path, {
      headers: await csrfHeaders(finance),
      data: { ...RATE, hourlyRateMinor: 36_000_000, reason: REASON },
    });
    expect(again.status()).toBe(200);
    const notices = (await (await request.get('me/notifications')).json())
      .data as { templateKey: string }[];
    expect(
      notices.filter((item) => item.templateKey === 'operator.rates_changed'),
    ).toHaveLength(1);
  });

  test("super admin changes the operator's defaults; the operator's own save carries on as before", async ({
    request,
    playwright,
    baseURL,
  }) => {
    await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const admin = await staff(playwright, baseURL, 'superAdmin');
    const saved = await admin.put(`admin/operators/${operatorId}/pricing`, {
      headers: await csrfHeaders(admin),
      data: {
        minBillableHours: 2,
        positioningRateFactor: null,
        freeWithinKm: null,
        landingFallbackMinor: 500_000,
        handlingFallbackMinor: null,
        reason: REASON,
      },
    });
    expect(saved.status()).toBe(200);
    const data = (await saved.json()).data;
    expect(data).toMatchObject({
      minBillableHours: 2,
      landingFallbackMinor: 500_000,
    });
    expect(data.lastChangedByFlyvimanAt).not.toBeNull();

    const view = (
      await (await admin.get(`admin/operators/${operatorId}/pricing`)).json()
    ).data;
    expect(view.operator.lastChangedByFlyvimanAt).toBe(
      data.lastChangedByFlyvimanAt,
    );

    // The operator's own route still refuses a reason (unknown field) and
    // saves without one.
    const withReason = await request.put('operator/pricing', {
      headers: await csrfHeaders(request),
      data: {
        minBillableHours: 3,
        positioningRateFactor: null,
        freeWithinKm: null,
        landingFallbackMinor: 500_000,
        handlingFallbackMinor: null,
        reason: REASON,
      },
    });
    expect(withReason.status()).toBe(400);
    const own = await request.put('operator/pricing', {
      headers: await csrfHeaders(request),
      data: {
        minBillableHours: 3,
        positioningRateFactor: null,
        freeWithinKm: null,
        landingFallbackMinor: 500_000,
        handlingFallbackMinor: null,
      },
    });
    expect(own.status()).toBe(200);
    expect((await own.json()).data).toMatchObject({
      minBillableHours: 3,
      lastChangedByFlyvimanAt: data.lastChangedByFlyvimanAt,
    });
  });

  test('a suspended administrator of the operator is not told', async ({
    request,
    playwright,
    baseURL,
  }) => {
    await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const userId = await withPrisma(async (prisma) => {
      const member = await prisma.operatorMember.findFirstOrThrow({
        where: { operatorId },
        select: { userId: true },
      });
      await prisma.user.update({
        where: { id: member.userId },
        data: { status: 'SUSPENDED' },
      });
      return member.userId;
    });
    const admin = await staff(playwright, baseURL, 'superAdmin');
    const saved = await admin.put(`admin/operators/${operatorId}/pricing`, {
      headers: await csrfHeaders(admin),
      data: {
        minBillableHours: 4,
        positioningRateFactor: null,
        freeWithinKm: null,
        landingFallbackMinor: 700_000,
        handlingFallbackMinor: null,
        reason: REASON,
      },
    });
    expect(saved.status()).toBe(200);
    expect((await saved.json()).data.lastChangedByFlyvimanAt).not.toBeNull();
    const told = await withPrisma((prisma) =>
      prisma.notification.count({
        where: { userId, templateKey: 'operator.rates_changed' },
      }),
    );
    expect(told).toBe(0);
  });

  test('a change without a reason, or with too short a reason, is refused', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { aircraftId } = await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const finance = await staff(playwright, baseURL, 'finance');
    const path = `admin/operators/${operatorId}/aircraft/${aircraftId}/pricing`;
    for (const data of [RATE, { ...RATE, reason: '  too short ' }]) {
      const refused = await finance.put(path, {
        headers: await csrfHeaders(finance),
        data,
      });
      expect(refused.status()).toBe(400);
      const error = (await refused.json()).error;
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(
        (error.details as { field: string }[]).map((d) => d.field),
      ).toContain('reason');
    }
    const rules = await withPrisma((prisma) =>
      prisma.pricingRule.count({ where: { scopeRef: aircraftId } }),
    );
    expect(rules).toBe(0);
  });

  test('operations may neither read nor change an operator’s rates', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { aircraftId } = await listedJet({ request, playwright, baseURL });
    const operatorId = await operatorIdOf(request);
    const ops = await staff(playwright, baseURL, 'ops');
    const path = `admin/operators/${operatorId}/aircraft/${aircraftId}/pricing`;
    expect((await ops.get(path)).status()).toBe(403);
    expect(
      (
        await ops.put(path, {
          headers: await csrfHeaders(ops),
          data: { ...RATE, reason: REASON },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await ops.put(`admin/operators/${operatorId}/pricing`, {
          headers: await csrfHeaders(ops),
          data: {
            minBillableHours: 2,
            positioningRateFactor: null,
            freeWithinKm: null,
            landingFallbackMinor: null,
            handlingFallbackMinor: null,
            reason: REASON,
          },
        })
      ).status(),
    ).toBe(403);
  });

  test("another operator's aircraft, or an unknown operator, is not found", async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { aircraftId } = await listedJet({ request, playwright, baseURL });
    // A second approved operator, whose id is paired with the first's aircraft.
    const other = await playwright.request.newContext({ baseURL });
    await listedJet({ request: other, playwright, baseURL });
    const otherId = await operatorIdOf(other);

    const finance = await staff(playwright, baseURL, 'finance');
    const foreign = `admin/operators/${otherId}/aircraft/${aircraftId}/pricing`;
    const read = await finance.get(foreign);
    expect(read.status()).toBe(404);
    expect((await read.json()).error.code).toBe('NOT_FOUND');
    const write = await finance.put(foreign, {
      headers: await csrfHeaders(finance),
      data: { ...RATE, reason: REASON },
    });
    expect(write.status()).toBe(404);

    const unknown = await finance.put(
      `admin/operators/${randomUUID()}/pricing`,
      {
        headers: await csrfHeaders(finance),
        data: {
          minBillableHours: 2,
          positioningRateFactor: null,
          freeWithinKm: null,
          landingFallbackMinor: null,
          handlingFallbackMinor: null,
          reason: REASON,
        },
      },
    );
    expect(unknown.status()).toBe(404);
    const rules = await withPrisma((prisma) =>
      prisma.pricingRule.count({ where: { scopeRef: aircraftId } }),
    );
    expect(rules).toBe(0);
  });

  test('an operator that is not approved cannot have its rates changed (409)', async ({
    request,
    playwright,
    baseURL,
  }) => {
    await registerOperator(request);
    const patch = await request.patch('operator/profile', {
      headers: await csrfHeaders(request),
      data: COMPANY,
    });
    expect(patch.status()).toBe(200);
    const operatorId = (await patch.json()).data.id as string;

    const finance = await staff(playwright, baseURL, 'finance');
    const refused = await finance.put(`admin/operators/${operatorId}/pricing`, {
      headers: await csrfHeaders(finance),
      data: {
        minBillableHours: 2,
        positioningRateFactor: null,
        freeWithinKm: null,
        landingFallbackMinor: null,
        handlingFallbackMinor: null,
        reason: REASON,
      },
    });
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error.code).toBe('OPERATOR_NOT_APPROVED');
    // Reading stays open.
    expect(
      (await finance.get(`admin/operators/${operatorId}/pricing`)).status(),
    ).toBe(200);
    const rules = await withPrisma((prisma) =>
      prisma.pricingRule.count({ where: { scopeRef: operatorId } }),
    );
    expect(rules).toBe(0);
  });
});
