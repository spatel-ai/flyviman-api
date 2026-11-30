import { APIRequestContext, expect, test } from '@playwright/test';
import { withPrisma } from './support/db.js';
import {
  addAircraftDocument,
  aircraftBody,
  approvedOperator,
} from './support/fleet.js';
import { listedJet, searchFor } from './support/pricing.js';
import { csrfHeaders, signIn } from './support/session.js';

/** Charter and helicopter search (M5, slice 1). */

async function locationId(request: APIRequestContext, q: string) {
  const response = await request.get('locations', {
    params: { q, pageSize: 1 },
  });
  return (await response.json()).data[0].id as string;
}

/** Midday in India `days` from now. */
function inDays(days: number, hourUtc = 6): Date {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(hourUtc, 0, 0, 0);
  return date;
}

/**
 * An approved light jet based in Mumbai, with time offered around the
 * departure and an hourly rate (set in the database: operators enter rates
 * from slice 2 on).
 */
async function bookableJet(contexts: {
  request: APIRequestContext;
  playwright: Parameters<typeof approvedOperator>[1];
  baseURL: string | undefined;
}) {
  const { request } = contexts;
  await approvedOperator(request, contexts.playwright, contexts.baseURL);
  const mumbai = await locationId(request, 'BOM');
  const headers = await csrfHeaders(request);
  const created = await request.post('operator/aircraft', {
    headers,
    data: aircraftBody(mumbai),
  });
  expect(created.status()).toBe(201);
  const aircraftId = (await created.json()).data.id as string;
  for (const type of ['REGISTRATION', 'AIRWORTHINESS', 'INSURANCE']) {
    await addAircraftDocument(request, aircraftId, type);
  }
  await withPrisma(async (prisma) => {
    await prisma.aircraft.update({
      where: { id: aircraftId },
      data: { listingStatus: 'APPROVED' },
    });
    await prisma.pricingRule.create({
      data: {
        scope: 'AIRCRAFT',
        scopeRef: aircraftId,
        type: 'HOURLY_RATE',
        config: { amountMinor: 18_000_000, currency: 'INR' },
      },
    });
  });
  const slot = await request.post(
    `operator/aircraft/${aircraftId}/availability/slots`,
    {
      headers: await csrfHeaders(request),
      data: {
        startsAt: inDays(3, 0).toISOString(),
        endsAt: inDays(5, 0).toISOString(),
        kind: 'OPEN',
      },
    },
  );
  expect(slot.status()).toBe(201);
  return { aircraftId, mumbai, goa: await locationId(request, 'GOI') };
}

test.describe('charter search', () => {
  test('offers an approved, available aircraft with a labelled estimate and its breakdown', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { aircraftId, mumbai, goa } = await bookableJet({
      request,
      playwright,
      baseURL,
    });

    // Signed in (as the operator here), so the CSRF header is needed.
    const response = await request.post('search/charter', {
      headers: await csrfHeaders(request),
      data: {
        originId: mumbai,
        destinationId: goa,
        departureAt: inDays(4).toISOString(),
        passengerCount: 4,
      },
    });
    expect(response.status()).toBe(200);
    const search = (await response.json()).data;
    const ours = search.results.find(
      (result: { aircraft: { id: string } }) =>
        result.aircraft.id === aircraftId,
    );
    expect(ours).toBeTruthy();
    expect(ours.price.priceType).toBe('ESTIMATE');
    expect(ours.price.currency).toBe('INR');

    const detail = (
      await (
        await request.get(`search/${search.searchId}/results/${ours.resultId}`)
      ).json()
    ).data;
    const sum = detail.breakdown.reduce(
      (total: number, line: { amountMinor: number }) =>
        total + line.amountMinor,
      0,
    );
    expect(sum).toBe(detail.price.amountMinor);
    // Flights are one "Flying" line: no per-leg hours × rate, no base name
    // (D-099). The stored calculation keeps each line.
    const codes = detail.breakdown.map((line: { code: string }) => line.code);
    expect(codes).toEqual(
      expect.arrayContaining(['FLYING', 'PLATFORM_FEE', 'TAX']),
    );
    expect(codes.filter((code: string) => code === 'FLYING')).toHaveLength(1);
    expect(codes).not.toContain('OPERATING');
    expect(codes).not.toContain('REPOSITIONING');
    const calculation = await withPrisma((prisma) =>
      prisma.priceCalculation.findFirstOrThrow({
        where: { searchId: search.searchId, aircraftId },
      }),
    );
    const storedLines = calculation.breakdown as {
      code: string;
      amountMinor: number;
    }[];
    expect(storedLines.map((line) => line.code)).toEqual(
      expect.arrayContaining(['OPERATING', 'REPOSITIONING']),
    );
    expect(
      detail.breakdown.find((line: { code: string }) => line.code === 'FLYING')
        .amountMinor,
    ).toBe(
      storedLines
        .filter((line) =>
          // The short-notice uplift is folded into Flying too (CR-4).
          ['OPERATING', 'REPOSITIONING', 'SHORT_NOTICE'].includes(line.code),
        )
        .reduce((total, line) => total + line.amountMinor, 0),
    );
    // A list price that leaves something out says so; the detail says what
    // (no landing or handling charges are on record for these airports).
    expect(detail.exclusions).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Landing charges at /)]),
    );
    expect(ours.incomplete).toBe(true);
    expect(detail.incomplete).toBe(ours.incomplete);
    expect(detail.bookingMode).toBe('REQUEST');
    // Flyviman's tiers, shown before the customer commits (rule 9, D-172).
    expect(detail.cancellationTerms).toMatchObject({
      version: expect.any(Number),
      tiers: expect.arrayContaining([
        expect.objectContaining({ minHoursBeforeDeparture: 0 }),
      ]),
    });
    expect(detail.cancellationNote).toBe(detail.cancellationTerms.summary);

    // The booking mode is the category's configuration with this operator's
    // override (C2), not a fixed REQUEST.
    await withPrisma(async (prisma) => {
      const aircraft = await prisma.aircraft.findUniqueOrThrow({
        where: { id: aircraftId },
      });
      await prisma.operator.update({
        where: { id: aircraft.operatorId },
        data: { bookingMode: { PRIVATE_CHARTER: 'INSTANT' } },
      });
    });
    const instant = (
      await (
        await request.get(`search/${search.searchId}/results/${ours.resultId}`)
      ).json()
    ).data;
    expect(instant.bookingMode).toBe('INSTANT');
    // An instant booking never says the operator confirms it.
    expect(detail.confirmationRequirements).toContain(
      'The operator confirms the aircraft, crew and price',
    );
    expect(instant.confirmationRequirements.join(' ')).not.toMatch(
      /operator confirms/i,
    );
    // Operator costs and Flyviman's revenue are never in a customer answer.
    const text = JSON.stringify(detail);
    expect(text).not.toMatch(/operatorPayable|platformRevenue|calculationId/);
    // Breakdown lines carry no basis wording (it would reveal the hourly rate).
    for (const line of detail.breakdown) {
      expect(Object.keys(line).sort()).toEqual([
        'amountMinor',
        'code',
        'label',
      ]);
    }

    // The stored search answers the same results.
    const again = (
      await (await request.get(`search/${search.searchId}`)).json()
    ).data;
    expect(
      again.results.map((r: { resultId: string }) => r.resultId),
    ).toContain(ours.resultId);
  });

  test('an aircraft with no time offered on the day, or too few seats, is not offered', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { aircraftId, mumbai, goa } = await bookableJet({
      request,
      playwright,
      baseURL,
    });
    const ids = async (data: Record<string, unknown>) => {
      const response = await request.post('search/charter', {
        headers: await csrfHeaders(request),
        data: { originId: mumbai, destinationId: goa, ...data },
      });
      expect(response.status()).toBe(200);
      return (await response.json()).data.results.map(
        (result: { aircraft: { id: string } }) => result.aircraft.id,
      );
    };
    expect(
      await ids({ departureAt: inDays(10).toISOString(), passengerCount: 2 }),
    ).not.toContain(aircraftId);
    expect(
      await ids({ departureAt: inDays(4).toISOString(), passengerCount: 9 }),
    ).not.toContain(aircraftId);
    // A helicopter search never offers a jet.
    const heli = await request.post('search/helicopter', {
      headers: await csrfHeaders(request),
      data: {
        originId: mumbai,
        destinationId: goa,
        departureAt: inDays(4).toISOString(),
        passengerCount: 2,
      },
    });
    expect(JSON.stringify((await heli.json()).data.results)).not.toContain(
      aircraftId,
    );
  });

  test('a request that cannot be searched says why', async ({ request }) => {
    const mumbai = await locationId(request, 'BOM');
    const goa = await locationId(request, 'GOI');
    const same = await request.post('search/charter', {
      data: {
        originId: mumbai,
        destinationId: mumbai,
        departureAt: inDays(4).toISOString(),
        passengerCount: 2,
      },
    });
    expect(same.status()).toBe(400);
    expect((await same.json()).error.code).toBe('VALIDATION_ERROR');

    const past = await request.post('search/charter', {
      data: {
        originId: mumbai,
        destinationId: goa,
        departureAt: new Date().toISOString(),
        passengerCount: 2,
      },
    });
    expect(past.status()).toBe(400);

    // A time without an offset would be read in the server's zone.
    const local = await request.post('search/charter', {
      data: {
        originId: mumbai,
        destinationId: goa,
        departureAt: inDays(4).toISOString().slice(0, 19),
        passengerCount: 2,
      },
    });
    expect(local.status()).toBe(400);

    const missing = await request.get(
      'search/00000000-0000-4000-8000-000000000000',
    );
    expect(missing.status()).toBe(404);
  });

  test('a price above ₹2.15 crore (the old 32-bit ceiling) is offered, stored and shown as an exact integer', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const trip = await listedJet({ request, playwright, baseURL });
    // ₹3 crore an hour, within the operator input ceiling of ₹10 crore.
    const rate = await request.put(
      `operator/aircraft/${trip.aircraftId}/pricing`,
      {
        headers: await csrfHeaders(request),
        data: {
          hourlyRateMinor: 3_000_000_000,
          taxInclusive: false,
          commissionInclusive: false,
          minBillableHours: null,
        },
      },
    );
    expect(rate.status()).toBe(200);
    const { searchId, result } = await searchFor(request, trip);
    const amount = result.price.amountMinor;
    expect(Number.isSafeInteger(amount)).toBe(true);
    expect(amount).toBeGreaterThan(2_147_483_647);
    expect(result.price.priceType).toBe('ESTIMATE');

    const detail = (
      await (
        await request.get(`search/${searchId}/results/${result.resultId}`)
      ).json()
    ).data;
    expect(
      detail.breakdown.reduce(
        (total: number, line: { amountMinor: number }) =>
          total + line.amountMinor,
        0,
      ),
    ).toBe(amount);

    const stored = await withPrisma((prisma) =>
      prisma.priceCalculation.findFirstOrThrow({
        where: { searchId, aircraftId: trip.aircraftId },
      }),
    );
    expect(stored.totalMinor).toBe(BigInt(amount));

    // The calculation viewer returns every amount as a JSON integer.
    const finance = await playwright.request.newContext({ baseURL });
    await signIn(finance, 'finance');
    const list = (
      await (
        await finance.get('admin/price-calculations', {
          params: { searchId, aircraftId: trip.aircraftId },
        })
      ).json()
    ).data;
    expect(list).toHaveLength(1);
    expect(list[0].totalMinor).toBe(amount);
    const full = (
      await (await finance.get(`admin/price-calculations/${stored.id}`)).json()
    ).data;
    expect(full.totalMinor).toBe(amount);
    for (const value of [
      full.baseMinor,
      full.feesMinor,
      full.taxMinor,
      full.discountMinor,
      full.finance.operatorPayableMinor,
      full.finance.platformRevenueMinor,
    ]) {
      expect(Number.isSafeInteger(value)).toBe(true);
    }
    expect(full.baseMinor).toBe(Number(stored.baseMinor));
    expect(full.finance.operatorPayableMinor).toBeGreaterThan(2_147_483_647);
    await finance.dispose();
  });
});

test.describe('fare calendar', () => {
  test('a day with offered time shows aircraft and the lowest estimate; past days are left out; staff only', async ({
    request,
    playwright,
    baseURL,
  }) => {
    const { mumbai, goa } = await bookableJet({ request, playwright, baseURL });
    const day = inDays(4);
    const month = day.toISOString().slice(0, 7);
    const params = {
      category: 'PRIVATE_CHARTER',
      originId: mumbai,
      destinationId: goa,
      month,
      passengerCount: 4,
    };
    // No public per-date prices (CR-4 review): anonymous 401, others 403.
    const anonymous = await playwright.request.newContext({ baseURL });
    expect((await anonymous.get('search/calendar', { params })).status()).toBe(
      401,
    );
    await anonymous.dispose();
    expect((await request.get('search/calendar', { params })).status()).toBe(
      403,
    );
    const ops = await playwright.request.newContext({ baseURL });
    await signIn(ops, 'ops');
    const response = await ops.get('search/calendar', { params });
    expect(response.status()).toBe(200);
    const calendar = (await response.json()).data;
    expect(calendar.month).toBe(month);
    const today = new Date().toISOString().slice(0, 10);
    for (const entry of calendar.days) {
      expect(entry.date >= today).toBe(true);
    }
    const offered = calendar.days.find(
      (entry: { date: string }) =>
        entry.date === day.toISOString().slice(0, 10),
    );
    expect(offered.availableCount).toBeGreaterThan(0);
    expect(offered.lowest).toMatchObject({
      priceType: 'ESTIMATE',
      currency: 'INR',
    });
    await ops.dispose();
  });

  test('a calendar request that cannot be answered says why', async ({
    request,
  }) => {
    await signIn(request, 'finance');
    const mumbai = await locationId(request, 'BOM');
    const goa = await locationId(request, 'GOI');
    const bad = await request.get('search/calendar', {
      params: {
        category: 'PRIVATE_CHARTER',
        originId: mumbai,
        destinationId: goa,
        month: '2026-13',
        passengerCount: 2,
      },
    });
    expect(bad.status()).toBe(400);
    expect((await bad.json()).error.code).toBe('VALIDATION_ERROR');
  });
});
