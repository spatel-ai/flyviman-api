import {
  APIRequestContext,
  expect,
  test,
  type PlaywrightWorkerArgs,
} from '@playwright/test';
import { withPrisma } from './support/db.js';
import { listedJet, searchFor } from './support/pricing.js';
import { csrfHeaders, signIn } from './support/session.js';

/**
 * Admin pricing rules and the calculation viewer (M5 slice 3).
 *
 * Other API tests run at the same time and price jets against the platform
 * rules, so these tests never change a platform price: they create, change
 * and end rules on the turboprop category, which no other test prices, and
 * touch platform rules only through refusals, identical saves and a 0%
 * discount that changes no total.
 */

const CATEGORY = 'TURBOPROP';

async function as(
  playwright: PlaywrightWorkerArgs['playwright'],
  baseURL: string | undefined,
  account: 'finance' | 'ops' | 'customer' | 'operatorAdmin',
): Promise<APIRequestContext> {
  const context = await playwright.request.newContext({ baseURL });
  await signIn(context, account);
  return context;
}

/** Ends any turboprop rule an earlier, interrupted run left in force. */
async function clearCategory() {
  await withPrisma((prisma) =>
    prisma.pricingRule.updateMany({
      where: { scope: 'CATEGORY', scopeRef: CATEGORY, isActive: true },
      data: { isActive: false, validTo: new Date() },
    }),
  );
}

test.describe.serial('admin pricing rules', () => {
  test.beforeEach(clearCategory);
  test.afterAll(clearCategory);

  test('finance creates, changes and ends a category commission, each versioned and audited with its reason', async ({
    playwright,
    baseURL,
  }) => {
    const finance = await as(playwright, baseURL, 'finance');

    const created = await finance.post('admin/pricing-rules', {
      headers: await csrfHeaders(finance),
      data: {
        type: 'COMMISSION',
        scope: 'CATEGORY',
        scopeRef: CATEGORY,
        config: { percent: 8, mode: 'ADD_ON' },
        reason: 'Turboprop launch rate',
      },
    });
    expect(created.status()).toBe(201);
    const first = (await created.json()).data;
    expect(first).toMatchObject({
      type: 'COMMISSION',
      scope: 'CATEGORY',
      scopeRef: CATEGORY,
      config: { percent: 8, mode: 'ADD_ON' },
      inForce: true,
      editable: true,
    });

    // A second rule for the same type and scope is refused.
    const duplicate = await finance.post('admin/pricing-rules', {
      headers: await csrfHeaders(finance),
      data: {
        type: 'COMMISSION',
        scope: 'CATEGORY',
        scopeRef: CATEGORY,
        config: { percent: 9, mode: 'ADD_ON' },
        reason: 'Second try',
      },
    });
    expect(duplicate.status()).toBe(409);
    expect((await duplicate.json()).error.code).toBe('PRICING_RULE_EXISTS');

    // Identical settings write nothing; new settings make the next version.
    const same = await finance.patch(`admin/pricing-rules/${first.id}`, {
      headers: await csrfHeaders(finance),
      data: { config: { mode: 'ADD_ON', percent: 8 }, reason: 'No change' },
    });
    expect((await same.json()).data.id).toBe(first.id);
    const changed = await finance.patch(`admin/pricing-rules/${first.id}`, {
      headers: await csrfHeaders(finance),
      data: {
        config: { percent: 7.5, mode: 'DEDUCTED' },
        reason: 'Renegotiated',
      },
    });
    expect(changed.status()).toBe(200);
    const second = (await changed.json()).data;
    expect(second).toMatchObject({ version: first.version + 1, inForce: true });
    expect(second.id).not.toBe(first.id);

    // The old version can no longer be changed.
    const stale = await finance.patch(`admin/pricing-rules/${first.id}`, {
      headers: await csrfHeaders(finance),
      data: { config: { percent: 6, mode: 'ADD_ON' }, reason: 'Stale tab' },
    });
    expect(stale.status()).toBe(409);
    expect((await stale.json()).error.code).toBe('PRICING_RULE_NOT_CURRENT');

    // The in-force list shows the new version only; history shows both.
    const inForce = await finance.get('admin/pricing-rules', {
      params: { scope: 'CATEGORY', type: 'COMMISSION' },
    });
    const ids = (await inForce.json()).data.map((r: { id: string }) => r.id);
    expect(ids).toContain(second.id);
    expect(ids).not.toContain(first.id);
    const history = await finance.get('admin/pricing-rules', {
      params: { scope: 'CATEGORY', type: 'COMMISSION', active: 'false' },
    });
    const all = (await history.json()).data.map((r: { id: string }) => r.id);
    expect(all).toEqual(expect.arrayContaining([first.id, second.id]));

    // Ending a category rule hands back to the platform default.
    const ended = await finance.post(
      `admin/pricing-rules/${second.id}/deactivate`,
      {
        headers: await csrfHeaders(finance),
        data: { reason: 'Back to the platform rate' },
      },
    );
    expect(ended.status()).toBe(200);
    expect((await ended.json()).data.inForce).toBe(false);

    const audits = await withPrisma((prisma) =>
      prisma.auditLog.findMany({
        where: { entityId: { in: [first.id, second.id] } },
        orderBy: { createdAt: 'asc' },
        select: { action: true, reason: true, before: true, after: true },
      }),
    );
    expect(audits.map((a) => [a.action, a.reason])).toEqual([
      ['pricing_rule.create', 'Turboprop launch rate'],
      ['pricing_rule.change', 'Renegotiated'],
      ['pricing_rule.deactivate', 'Back to the platform rate'],
    ]);
    expect(audits[1].before).toMatchObject({ config: { percent: 8 } });
    expect(audits[1].after).toMatchObject({ config: { percent: 7.5 } });

    // Through the audit log, finance reads the settings; operations sees that
    // the change happened, but not the commission (security review H1).
    const financeLog = await finance.get('admin/audit-logs', {
      params: { entityId: first.id, action: 'pricing_rule.create' },
    });
    expect((await financeLog.json()).data[0]).toMatchObject({
      after: { config: { percent: 8 } },
      reason: 'Turboprop launch rate',
    });
    const ops = await as(playwright, baseURL, 'ops');
    const opsLog = await ops.get('admin/audit-logs', {
      params: { entityId: first.id },
    });
    expect(opsLog.status()).toBe(200);
    const opsRows = (await opsLog.json()).data;
    expect(opsRows.length).toBeGreaterThan(0);
    for (const row of opsRows) {
      expect(row).toMatchObject({
        entityType: 'PricingRule',
        before: null,
        after: null,
        reason: null,
      });
    }
    await ops.dispose();
    await finance.dispose();
  });

  test('platform rules can be changed but never ended; identical saves write nothing', async ({
    playwright,
    baseURL,
  }) => {
    const finance = await as(playwright, baseURL, 'finance');
    const list = await finance.get('admin/pricing-rules', {
      params: { scope: 'PLATFORM', type: 'TAX' },
    });
    const tax = (await list.json()).data[0];
    expect(tax).toMatchObject({
      scope: 'PLATFORM',
      type: 'TAX',
      inForce: true,
    });

    const ended = await finance.post(
      `admin/pricing-rules/${tax.id}/deactivate`,
      {
        headers: await csrfHeaders(finance),
        data: { reason: 'Try to end tax' },
      },
    );
    expect(ended.status()).toBe(409);
    expect((await ended.json()).error.code).toBe('PRICING_RULE_REQUIRED');

    const same = await finance.patch(`admin/pricing-rules/${tax.id}`, {
      headers: await csrfHeaders(finance),
      data: { config: tax.config, reason: 'Re-save' },
    });
    expect(same.status()).toBe(200);
    expect((await same.json()).data).toMatchObject({
      id: tax.id,
      version: tax.version,
    });
    await finance.dispose();
  });

  test('settings, scope, reason and type are checked', async ({
    playwright,
    baseURL,
  }) => {
    const finance = await as(playwright, baseURL, 'finance');
    const post = async (data: object) =>
      finance.post('admin/pricing-rules', {
        headers: await csrfHeaders(finance),
        data,
      });
    const base = {
      type: 'TAX',
      scope: 'CATEGORY',
      scopeRef: CATEGORY,
      config: { name: 'GST', percent: 18 },
      reason: 'Category tax',
    };

    const badConfig = await post({
      ...base,
      config: { name: 'GST', percent: 90, extra: true },
    });
    expect(badConfig.status()).toBe(400);
    expect(
      (await badConfig.json()).error.details.map(
        (d: { field: string }) => d.field,
      ),
    ).toEqual(expect.arrayContaining(['config.percent', 'config.extra']));

    expect((await post({ ...base, scopeRef: 'BALLOON' })).status()).toBe(400);
    expect(
      (await post({ ...base, scope: 'PLATFORM', scopeRef: CATEGORY })).status(),
    ).toBe(400);
    expect((await post({ ...base, reason: ' x ' })).status()).toBe(400);
    // A reason that would read differently in the audit viewer is refused.
    expect(
      (await post({ ...base, reason: 'Rate \u202edesrever' })).status(),
    ).toBe(400);
    // Operator-owned types and scopes are refused.
    expect((await post({ ...base, type: 'SECTOR_RATE' })).status()).toBe(400);
    // Each platform type has its own settings.
    const discount = await post({
      ...base,
      type: 'DISCOUNT',
      config: { percent: 60 },
    });
    expect(discount.status()).toBe(400);
    expect(
      (await discount.json()).error.details.map(
        (d: { field: string }) => d.field,
      ),
    ).toEqual(expect.arrayContaining(['config.name', 'config.percent']));
    expect((await post({ ...base, scope: 'OPERATOR' })).status()).toBe(400);

    // An operator's own rule is not found through this screen.
    const operatorRule = await withPrisma((prisma) =>
      prisma.pricingRule.findFirst({
        where: { scope: { in: ['OPERATOR', 'AIRCRAFT'] } },
        select: { id: true },
      }),
    );
    if (operatorRule) {
      const response = await finance.patch(
        `admin/pricing-rules/${operatorRule.id}`,
        {
          headers: await csrfHeaders(finance),
          data: { config: { hours: 2 }, reason: 'Override operator' },
        },
      );
      expect(response.status()).toBe(404);
    }
    await finance.dispose();
  });

  test('finance sets a markup, a service fee and a discount; the fee and discount reach the customer as their own lines', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const finance = await as(playwright, baseURL, 'finance');
    const rules = [
      ['MARKUP', { percent: 5 }],
      ['SERVICE_FEE', { amountMinor: 250_000 }],
      ['DISCOUNT', { name: 'Turboprop launch', percent: 10 }],
    ] as const;
    for (const [type, config] of rules) {
      const created = await finance.post('admin/pricing-rules', {
        headers: await csrfHeaders(finance),
        data: {
          type,
          scope: 'CATEGORY',
          scopeRef: CATEGORY,
          config,
          reason: 'Turboprop promotion',
        },
      });
      expect(created.status()).toBe(201);
      expect((await created.json()).data).toMatchObject({
        type,
        config,
        editable: true,
      });
    }

    // A turboprop, which only these tests price.
    const trip = await listedJet({ request, playwright, baseURL });
    await withPrisma((prisma) =>
      prisma.aircraft.update({
        where: { id: trip.aircraftId },
        data: { category: CATEGORY },
      }),
    );
    const rate = await request.put(
      `operator/aircraft/${trip.aircraftId}/pricing`,
      {
        headers: await csrfHeaders(request),
        data: {
          hourlyRateMinor: 18_000_000,
          taxInclusive: false,
          commissionInclusive: false,
          minBillableHours: null,
        },
      },
    );
    expect(rate.status()).toBe(200);
    const { searchId, result } = await searchFor(request, trip);
    const detail = (
      await (
        await request.get(`search/${searchId}/results/${result.resultId}`)
      ).json()
    ).data;
    const shown = (code: string) =>
      detail.breakdown.find((line: { code: string }) => line.code === code);
    // The markup is part of Flying for customers, never its own line.
    expect(shown('MARKUP')).toBeUndefined();
    expect(shown('SERVICE_FEE')?.amountMinor).toBe(250_000);
    expect(shown('DISCOUNT')).toMatchObject({ label: 'Turboprop launch' });
    expect(shown('DISCOUNT').amountMinor).toBeLessThan(0);
    const sum = (lines: { amountMinor: number }[]) =>
      lines.reduce((total, line) => total + line.amountMinor, 0);
    expect(sum(detail.breakdown)).toBe(detail.price.amountMinor);

    // Flyviman funds the discount: payable, revenue and tax make the total.
    const list = await finance.get('admin/price-calculations', {
      params: { searchId, aircraftId: trip.aircraftId },
    });
    const id = (await list.json()).data[0].id;
    const full = (
      await (await finance.get(`admin/price-calculations/${id}`)).json()
    ).data;
    expect(full.discountMinor).toBe(-shown('DISCOUNT').amountMinor);
    const markup = full.breakdown.find(
      (line: { code: string }) => line.code === 'MARKUP',
    );
    expect(markup.amountMinor).toBeGreaterThan(0);
    expect(full.finance.platformRevenueMinor).toBeGreaterThanOrEqual(0);
    expect(
      full.finance.operatorPayableMinor +
        full.finance.platformRevenueMinor +
        full.taxMinor,
    ).toBe(full.totalMinor);
    expect(
      full.appliedRules.map((rule: { type: string }) => rule.type),
    ).toEqual(expect.arrayContaining(['MARKUP', 'SERVICE_FEE', 'DISCOUNT']));
    await finance.dispose();
  });

  test('a platform discount can be ended, unlike tax', async ({
    playwright,
    baseURL,
  }) => {
    // At 0% it changes no price that other tests compute meanwhile.
    const NAME = 'E2E zero offer';
    const clear = () =>
      withPrisma((prisma) =>
        prisma.pricingRule.updateMany({
          where: {
            scope: 'PLATFORM',
            type: 'DISCOUNT',
            isActive: true,
            config: { path: ['name'], equals: NAME },
          },
          data: { isActive: false, validTo: new Date() },
        }),
      );
    await clear();
    const finance = await as(playwright, baseURL, 'finance');
    const created = await finance.post('admin/pricing-rules', {
      headers: await csrfHeaders(finance),
      data: {
        type: 'DISCOUNT',
        scope: 'PLATFORM',
        config: { name: NAME, percent: 0 },
        reason: 'Promotion shell',
      },
    });
    expect(created.status()).toBe(201);
    const ended = await finance.post(
      `admin/pricing-rules/${(await created.json()).data.id}/deactivate`,
      {
        headers: await csrfHeaders(finance),
        data: { reason: 'Promotion over' },
      },
    );
    expect(ended.status()).toBe(200);
    expect((await ended.json()).data.inForce).toBe(false);
    await finance.dispose();
    await clear();
  });

  test('only finance and super administrators manage commercial rules', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const tax = {
      type: 'TAX',
      scope: 'CATEGORY',
      scopeRef: CATEGORY,
      config: { name: 'GST', percent: 18 },
      reason: 'Not allowed',
    };
    for (const account of ['ops', 'operatorAdmin', 'customer'] as const) {
      const context = await as(playwright, baseURL, account);
      const write = await context.post('admin/pricing-rules', {
        headers: await csrfHeaders(context),
        data: tax,
      });
      expect(write.status()).toBe(403);
      if (account !== 'ops') {
        expect((await context.get('admin/pricing-rules')).status()).toBe(403);
      }
      await context.dispose();
    }
    expect((await request.get('admin/pricing-rules')).status()).toBe(401);
  });

  test('matching limits are set by operations, read but not changed by finance', async ({
    playwright,
    baseURL,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const finance = await as(playwright, baseURL, 'finance');
    const limits = {
      type: 'MATCHING_LIMITS',
      scope: 'CATEGORY',
      scopeRef: CATEGORY,
      config: { minLegKm: 1 },
      reason: 'Turboprop matching limits',
    };

    const refused = await finance.post('admin/pricing-rules', {
      headers: await csrfHeaders(finance),
      data: limits,
    });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).error.code).toBe('FORBIDDEN');

    const created = await ops.post('admin/pricing-rules', {
      headers: await csrfHeaders(ops),
      data: limits,
    });
    expect(created.status()).toBe(201);
    const rule = (await created.json()).data;
    expect(rule).toMatchObject({ type: 'MATCHING_LIMITS', editable: true });

    // Finance reads it, marked not editable for them, and cannot change or end it.
    const financeList = await finance.get('admin/pricing-rules', {
      params: { type: 'MATCHING_LIMITS', scope: 'CATEGORY' },
    });
    expect(financeList.status()).toBe(200);
    const seen = (await financeList.json()).data.find(
      (row: { id: string }) => row.id === rule.id,
    );
    expect(seen).toMatchObject({ editable: false, config: { minLegKm: 1 } });
    const patch = await finance.patch(`admin/pricing-rules/${rule.id}`, {
      headers: await csrfHeaders(finance),
      data: { config: { minLegKm: 2 }, reason: 'Finance tries' },
    });
    expect(patch.status()).toBe(403);
    const end = await finance.post(
      `admin/pricing-rules/${rule.id}/deactivate`,
      {
        headers: await csrfHeaders(finance),
        data: { reason: 'Finance tries' },
      },
    );
    expect(end.status()).toBe(403);

    // Operations see matching limits only, and change and end them.
    const opsList = await ops.get('admin/pricing-rules');
    expect(opsList.status()).toBe(200);
    const types = new Set(
      (await opsList.json()).data.map((row: { type: string }) => row.type),
    );
    expect([...types]).toEqual(['MATCHING_LIMITS']);
    expect(
      (
        await ops.get('admin/pricing-rules', { params: { type: 'TAX' } })
      ).status(),
    ).toBe(403);
    const changed = await ops.patch(`admin/pricing-rules/${rule.id}`, {
      headers: await csrfHeaders(ops),
      data: { config: { minLegKm: 2 }, reason: 'Operations adjust' },
    });
    expect(changed.status()).toBe(200);
    const next = (await changed.json()).data;
    expect(next.version).toBe(rule.version + 1);
    const ended = await ops.post(`admin/pricing-rules/${next.id}/deactivate`, {
      headers: await csrfHeaders(ops),
      data: { reason: 'Operations end it' },
    });
    expect(ended.status()).toBe(200);
    expect((await ended.json()).data.inForce).toBe(false);

    // A commercial rule stays out of operations' reach even by id.
    const commission = await finance.post('admin/pricing-rules', {
      headers: await csrfHeaders(finance),
      data: {
        type: 'COMMISSION',
        scope: 'CATEGORY',
        scopeRef: CATEGORY,
        config: { percent: 8, mode: 'ADD_ON' },
        reason: 'Turboprop launch rate',
      },
    });
    expect(commission.status()).toBe(201);
    const commissionId = (await commission.json()).data.id;
    const opsPatch = await ops.patch(`admin/pricing-rules/${commissionId}`, {
      headers: await csrfHeaders(ops),
      data: { config: { percent: 1, mode: 'ADD_ON' }, reason: 'Not ours' },
    });
    expect(opsPatch.status()).toBe(403);
    await ops.dispose();
    await finance.dispose();
  });
});

test.describe('calculation viewer', () => {
  test('finance sees the full calculation; operations see it without the restricted figures', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    const rate = await request.put(
      `operator/aircraft/${trip.aircraftId}/pricing`,
      {
        headers: await csrfHeaders(request),
        data: {
          hourlyRateMinor: 18_000_000,
          taxInclusive: false,
          commissionInclusive: false,
          minBillableHours: null,
        },
      },
    );
    expect(rate.status()).toBe(200);
    const { searchId, result } = await searchFor(request, trip);
    expect(result.price).toMatchObject({ priceType: 'ESTIMATE' });

    const finance = await as(playwright, baseURL, 'finance');
    const list = await finance.get('admin/price-calculations', {
      params: { searchId, aircraftId: trip.aircraftId },
    });
    expect(list.status()).toBe(200);
    const listed = await list.json();
    expect(listed.meta.total).toBe(1);
    const summary = listed.data[0];
    expect(summary).toMatchObject({
      searchId,
      aircraftId: trip.aircraftId,
      priceType: 'ESTIMATE',
      currency: 'INR',
    });
    expect(summary.aircraftLabel).toEqual(expect.any(String));
    expect(summary.operatorName).toEqual(expect.any(String));

    const full = (
      await (await finance.get(`admin/price-calculations/${summary.id}`)).json()
    ).data;
    expect(full.finance).toEqual({
      operatorPayableMinor: expect.any(Number),
      platformRevenueMinor: expect.any(Number),
    });
    const operating = full.breakdown.find(
      (line: { code: string }) => line.code === 'OPERATING',
    );
    expect(operating.basis).toEqual(expect.any(String));
    const hourly = full.appliedRules.find(
      (rule: { type: string }) => rule.type === 'HOURLY_RATE',
    );
    expect(hourly.config).toMatchObject({ amountMinor: 18_000_000 });
    // The breakdown adds up to the total.
    const sum = full.breakdown.reduce(
      (total: number, line: { amountMinor: number }) =>
        total + line.amountMinor,
      0,
    );
    expect(sum).toBe(full.totalMinor);
    await finance.dispose();

    const ops = await as(playwright, baseURL, 'ops');
    const limited = (
      await (await ops.get(`admin/price-calculations/${summary.id}`)).json()
    ).data;
    expect(limited.totalMinor).toBe(full.totalMinor);
    expect(limited.finance).toBeNull();
    expect(
      limited.breakdown.every(
        (line: { basis: unknown }) => line.basis === null,
      ),
    ).toBe(true);
    expect(
      limited.appliedRules.every(
        (rule: { config: unknown }) => rule.config === null,
      ),
    ).toBe(true);
    // No amount that gives the split away: only total and tax (review M1).
    expect(limited).toMatchObject({
      baseMinor: null,
      feesMinor: null,
      taxMinor: full.taxMinor,
    });
    for (const line of limited.breakdown as {
      code: string;
      amountMinor: number | null;
    }[]) {
      expect(line.amountMinor === null).toBe(line.code !== 'TAX');
    }
    // Operations do not see the short-notice line (D-179); finance does.
    const notShortNotice = (line: { code: string }) =>
      line.code !== 'SHORT_NOTICE';
    expect(
      full.breakdown.some((line: { code: string }) => !notShortNotice(line)),
    ).toBe(true);
    expect(limited.breakdown.every(notShortNotice)).toBe(true);
    expect(
      limited.breakdown.map((line: { label: string }) => line.label),
    ).toEqual(
      full.breakdown
        .filter(notShortNotice)
        .map((line: { label: string }) => line.label),
    );
    await ops.dispose();
  });

  test('customers and operators cannot open the viewer; an unknown calculation is 404', async ({
    playwright,
    baseURL,
  }) => {
    for (const account of ['customer', 'operatorAdmin'] as const) {
      const context = await as(playwright, baseURL, account);
      expect((await context.get('admin/price-calculations')).status()).toBe(
        403,
      );
      await context.dispose();
    }
    const ops = await as(playwright, baseURL, 'ops');
    const missing = await ops.get(
      'admin/price-calculations/00000000-0000-4000-8000-000000000000',
    );
    expect(missing.status()).toBe(404);
    expect(
      (await ops.get('admin/price-calculations/not-a-uuid')).status(),
    ).toBe(400);
    // Deep pages are refused: narrow by date or id instead.
    expect(
      (
        await ops.get('admin/price-calculations', { params: { page: 101 } })
      ).status(),
    ).toBe(400);
    expect(
      (
        await ops.get('admin/price-calculations', { params: { page: 100 } })
      ).status(),
    ).toBe(200);
    await ops.dispose();
  });
});
