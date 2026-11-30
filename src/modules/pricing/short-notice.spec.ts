import { describe, expect, it } from 'vitest';
import { checkRuleConfig } from './admin-rule-config.js';
import { priceEmptyLegTotal } from './empty-leg-price.js';
import { calculatePrice, type EngineInput, type PricePoint } from './engine.js';
import { shortNoticeConfig } from './operator-pricing.service.js';
import { priceOperatorQuote } from './quote-price.js';
import { resolveRules, resolveShortNotice, type RuleRow } from './rules.js';
import {
  checkShortNotice,
  daysBeforeDeparture,
  shortNoticeFactor,
  shortNoticeLabel,
  type ShortNoticeConfig,
} from './short-notice.js';

/** The platform default the seed writes (owner, 2026-11-30). */
const DEFAULT: ShortNoticeConfig = {
  enabled: true,
  steps: [
    { minDays: 14, factor: 1 },
    { minDays: 10, factor: 1.2 },
    { minDays: 7, factor: 1.3 },
    { minDays: 4, factor: 1.4 },
    { minDays: 2, factor: 1.5 },
    { minDays: 1, factor: 1.8 },
    { minDays: 0, factor: 2 },
  ],
};
/** 30+ days 1.0, 3 to 29 days 1.5, the last 2 days 2.0. */
const ONE_MONTH: ShortNoticeConfig = {
  enabled: true,
  steps: [
    { minDays: 30, factor: 1 },
    { minDays: 3, factor: 1.5 },
    { minDays: 0, factor: 2 },
  ],
};
/** 7+ days 1.0, 0 to 6 days 1.3. */
const ONE_WEEK: ShortNoticeConfig = {
  enabled: true,
  steps: [
    { minDays: 7, factor: 1 },
    { minDays: 0, factor: 1.3 },
  ],
};

describe('shortNoticeFactor', () => {
  it.each([
    [20, 1],
    [14, 1],
    [13, 1.2],
    [10, 1.2],
    [9, 1.3],
    [7, 1.3],
    [6, 1.4],
    [4, 1.4],
    [3, 1.5],
    [2, 1.5],
    [1, 1.8],
    [0, 2],
  ])('the default curve at %i days is %f', (days, factor) => {
    expect(shortNoticeFactor(DEFAULT, days)).toBe(factor);
  });

  it.each([
    [35, 1],
    [30, 1],
    [29, 1.5],
    [20, 1.5],
    [3, 1.5],
    [2, 2],
    [0, 2],
  ])('a one-month curve at %i days is %f', (days, factor) => {
    expect(shortNoticeFactor(ONE_MONTH, days)).toBe(factor);
  });

  it('a one-week curve applies nothing at 10 days, 1.3 inside the week', () => {
    expect(shortNoticeFactor(ONE_WEEK, 10)).toBe(1);
    expect(shortNoticeFactor(ONE_WEEK, 7)).toBe(1);
    expect(shortNoticeFactor(ONE_WEEK, 6)).toBe(1.3);
    expect(shortNoticeFactor(ONE_WEEK, 0)).toBe(1.3);
  });

  it('pays 1.0 with no step at or below the days left, whatever the steps’ order', () => {
    const curve = { enabled: true, steps: [...DEFAULT.steps].reverse() };
    expect(shortNoticeFactor(curve, 5)).toBe(1.4);
    expect(
      shortNoticeFactor(
        { enabled: true, steps: [{ minDays: 3, factor: 2 }] },
        2,
      ),
    ).toBe(1);
  });

  it('ignores the steps when off', () => {
    expect(shortNoticeFactor({ ...DEFAULT, enabled: false }, 0)).toBe(1);
  });
});

describe('daysBeforeDeparture', () => {
  it('counts calendar days in India, from today to the departure’s date', () => {
    const now = new Date('2026-12-01T00:00:00Z'); // 05:30 India, 1 Dec
    expect(daysBeforeDeparture(now, new Date('2026-12-01T12:00:00Z'))).toBe(0);
    expect(daysBeforeDeparture(now, new Date('2026-12-05T04:30:00Z'))).toBe(4);
  });

  it('turns at India midnight, not UTC midnight', () => {
    const departure = new Date('2026-12-01T04:30:00Z'); // 10:00 India, 1 Dec
    // 23:59 and 00:01 India time.
    expect(
      daysBeforeDeparture(new Date('2026-11-30T18:29:00Z'), departure),
    ).toBe(1);
    expect(
      daysBeforeDeparture(new Date('2026-11-30T18:31:00Z'), departure),
    ).toBe(0);
    // The same UTC date, but already tomorrow in India.
    expect(
      daysBeforeDeparture(
        new Date('2026-12-01T10:00:00Z'),
        new Date('2026-12-01T19:00:00Z'),
      ),
    ).toBe(1);
  });

  it('is never negative', () => {
    expect(
      daysBeforeDeparture(
        new Date('2026-12-02T00:00:00Z'),
        new Date('2026-12-01T00:00:00Z'),
      ),
    ).toBe(0);
  });
});

describe('shortNoticeLabel', () => {
  it('says today, tomorrow or the days left', () => {
    expect(shortNoticeLabel(0)).toBe('Short-notice adjustment (departs today)');
    expect(shortNoticeLabel(1)).toBe(
      'Short-notice adjustment (departs tomorrow)',
    );
    expect(shortNoticeLabel(3)).toBe(
      'Short-notice adjustment (departs in 3 days)',
    );
  });
});

describe('checkShortNotice', () => {
  const errors = (value: unknown) => {
    const check = checkShortNotice(value);
    return check.ok ? [] : check.errors.map((error) => error.field);
  };

  it('accepts the default curve and stores it from the furthest out', () => {
    const check = checkShortNotice({
      enabled: true,
      steps: [...DEFAULT.steps].reverse(),
    });
    expect(check).toEqual({ ok: true, config: DEFAULT });
  });

  it('keeps the steps of a curve switched off, so switching back on restores it', () => {
    expect(checkShortNotice({ ...DEFAULT, enabled: false })).toEqual({
      ok: true,
      config: { ...DEFAULT, enabled: false },
    });
  });

  it('allows no steps only when off', () => {
    expect(checkShortNotice({ enabled: false, steps: [] })).toEqual({
      ok: true,
      config: { enabled: false, steps: [] },
    });
    expect(errors({ enabled: true, steps: [] })).toEqual(['config.steps']);
  });

  it('checks the steps of a curve switched off as strictly as one on', () => {
    expect(
      errors({ enabled: false, steps: [{ minDays: 1, factor: 3.5 }] }),
    ).toEqual(['config.steps[0].factor']);
  });

  it('refuses days out of range or not whole', () => {
    expect(
      errors({
        enabled: true,
        steps: [
          { minDays: -1, factor: 1.2 },
          { minDays: 366, factor: 1.2 },
          { minDays: 2.5, factor: 1.2 },
        ],
      }),
    ).toEqual([
      'config.steps[0].minDays',
      'config.steps[1].minDays',
      'config.steps[2].minDays',
    ]);
  });

  it('refuses factors below 1.0, above the 3.0 cap or with three decimals', () => {
    expect(
      errors({
        enabled: true,
        steps: [
          { minDays: 1, factor: 0.9 },
          { minDays: 2, factor: 3.01 },
          { minDays: 3, factor: 1.255 },
        ],
      }),
    ).toEqual([
      'config.steps[0].factor',
      'config.steps[1].factor',
      'config.steps[2].factor',
    ]);
    expect(
      errors({ enabled: true, steps: [{ minDays: 0, factor: 3 }] }),
    ).toEqual([]);
  });

  it('refuses the same day twice', () => {
    expect(
      errors({
        enabled: true,
        steps: [
          { minDays: 4, factor: 1.2 },
          { minDays: 4, factor: 1.4 },
        ],
      }),
    ).toEqual(['config.steps[1].minDays']);
  });

  it('refuses more than 12 steps', () => {
    const steps = Array.from({ length: 13 }, (_, minDays) => ({
      minDays,
      factor: 1.1,
    }));
    expect(errors({ enabled: true, steps })).toEqual(['config.steps']);
    expect(errors({ enabled: true, steps: steps.slice(1) })).toEqual([]);
  });

  it('refuses unknown keys and missing fields', () => {
    expect(
      errors({
        enabled: true,
        steps: [{ minDays: 1, factor: 1.2, note: 'x' }],
        extra: 1,
      }),
    ).toEqual(['config.extra', 'config.steps[0].note']);
    expect(errors({ steps: [] })).toEqual(['config.enabled']);
    expect(errors({ enabled: true })).toEqual(['config.steps']);
    expect(errors([])).toEqual(['config']);
  });

  it('is the admin rule routes’ check for SHORT_NOTICE', () => {
    expect(checkRuleConfig('SHORT_NOTICE', DEFAULT)).toEqual({
      ok: true,
      config: DEFAULT,
    });
    expect(
      checkRuleConfig('SHORT_NOTICE', { enabled: true, steps: [] }),
    ).toMatchObject({ ok: false });
  });
});

describe('shortNoticeConfig (the curve routes’ body)', () => {
  it('inherits with `inherit: true` alone', () => {
    expect(shortNoticeConfig({ inherit: true })).toBeNull();
    expect(() =>
      shortNoticeConfig({ inherit: true, enabled: false }),
    ).toThrow();
    expect(() =>
      shortNoticeConfig({ inherit: true, steps: DEFAULT.steps }),
    ).toThrow();
  });

  it('sets a checked curve, steps kept when off', () => {
    expect(shortNoticeConfig({ enabled: false, steps: DEFAULT.steps })).toEqual(
      { enabled: false, steps: DEFAULT.steps },
    );
    expect(() => shortNoticeConfig({})).toThrow();
    expect(() =>
      shortNoticeConfig({
        enabled: true,
        steps: [
          { minDays: 2, factor: 1.2 },
          { minDays: 2, factor: 1.3 },
        ],
      }),
    ).toThrow();
  });
});

// --- The engine ------------------------------------------------------------

const point = (id: string, longitude: number): PricePoint => ({
  id,
  name: id,
  latitude: 0,
  longitude,
  timeZone: 'Asia/Kolkata',
  charges: null,
});
// 1 degree of longitude = 100 km; 600 km at 600 km/h is one hour.
const flatKm = (a: PricePoint, b: PricePoint) =>
  Math.abs(a.longitude - b.longitude) * 100;
const A = point('A', 0);
const B = point('B', 6);

let seq = 0;
function rule(
  type: string,
  config: unknown,
  scope = 'PLATFORM',
  scopeRef: string | null = null,
): RuleRow {
  seq += 1;
  return {
    id: `r${seq}`,
    scope,
    scopeRef,
    type,
    config,
    priority: 0,
    version: 1,
  } as RuleRow;
}

const AIRCRAFT = {
  id: 'ac1',
  operatorId: 'op1',
  category: 'LIGHT_JET' as EngineInput['aircraft']['category'],
  pricingModel: 'HOURLY' as const,
  cruiseSpeedKmh: 600,
};
const TARGET = { aircraftId: 'ac1', operatorId: 'op1', category: 'LIGHT_JET' };
const NOW = new Date('2026-12-01T00:00:00Z'); // 05:30 India, 1 Dec
const RATE = rule(
  'HOURLY_RATE',
  { amountMinor: 10_000_000, currency: 'INR' },
  'AIRCRAFT',
  'ac1',
);
const COMMISSION = rule('COMMISSION', { percent: 10, mode: 'ADD_ON' });
const TAX = rule('TAX', { name: 'GST', percent: 18 });
const PLATFORM = rule('SHORT_NOTICE', DEFAULT);

/** Departs at 10:00 India time, `days` days after NOW. */
function departing(days: number): Date {
  return new Date(NOW.getTime() + days * 86_400_000 + 4.5 * 3_600_000);
}

function run(
  rows: RuleRow[],
  days: number,
  overrides: Partial<EngineInput> = {},
) {
  const aircraft = { ...AIRCRAFT, base: A, ...overrides.aircraft };
  return calculatePrice({
    now: NOW,
    origin: A,
    destination: B,
    departureAt: departing(days),
    aircraft,
    rules: resolveRules(rows, {
      ...TARGET,
      category: aircraft.category,
    } as Parameters<typeof resolveRules>[1]),
    rawDistanceKm: flatKm,
    ...overrides,
    ...(overrides.aircraft ? { aircraft } : {}),
  });
}

const lineOf = (result: ReturnType<typeof run>, code: string) =>
  result.breakdown.find((line) => line.code === code);
/** The factor applied, from the uplift line and the operator subtotal. */
const factorOf = (result: ReturnType<typeof run>) => {
  const line = lineOf(result, 'SHORT_NOTICE');
  return line
    ? Math.round((1 + line.amountMinor / result.baseMinor) * 100) / 100
    : 1;
};
const sum = (result: ReturnType<typeof run>) =>
  result.breakdown.reduce((total, line) => total + line.amountMinor, 0);

describe('the engine’s short-notice step', () => {
  it.each([
    [20, 1],
    [12, 1.2],
    [8, 1.3],
    [5, 1.4],
    [2, 1.5],
    [1, 1.8],
    [0, 2],
  ])(
    'an estimate %i days out carries factor %f: an uplift for Flyviman, the operator’s figures unchanged',
    (days, factor) => {
      const plain = run([RATE, COMMISSION, TAX], days);
      const result = run([RATE, COMMISSION, TAX, PLATFORM], days);
      expect(factorOf(result)).toBe(factor);
      const uplift = Math.round(10_000_000 * (factor - 1));
      const line = lineOf(result, 'SHORT_NOTICE');
      if (factor === 1) expect(line).toBeUndefined();
      else expect(line?.amountMinor).toBe(uplift);
      // The operator's subtotal, payable and commission do not move.
      expect(result.baseMinor).toBe(plain.baseMinor);
      expect(result.operatorPayableMinor).toBe(plain.operatorPayableMinor);
      expect(lineOf(result, 'PLATFORM_FEE')).toEqual(
        lineOf(plain, 'PLATFORM_FEE'),
      );
      // Flyviman's revenue and fees rise by the uplift; tax follows.
      expect(result.platformRevenueMinor).toBe(
        plain.platformRevenueMinor + uplift,
      );
      expect(result.feesMinor).toBe(plain.feesMinor + uplift);
      expect(result.taxMinor).toBe(
        Math.round((result.baseMinor + result.feesMinor) * 0.18),
      );
      expect(sum(result)).toBe(result.totalMinor);
      expect(
        result.operatorPayableMinor +
          result.platformRevenueMinor +
          result.taxMinor,
      ).toBe(result.totalMinor);
      // Recorded either way, so the calculation explains the price.
      expect(result.appliedRules.map((rule) => rule.id)).toContain(PLATFORM.id);
    },
  );

  it('is worked out on the subtotal after the minimum charge and kept by Flyviman beside the markup', () => {
    const result = run(
      [
        RATE,
        COMMISSION,
        TAX,
        PLATFORM,
        rule('MIN_CHARGE', { amountMinor: 12_000_000 }),
      ],
      5,
    );
    const codes = result.breakdown.map((line) => line.code);
    expect(codes).toEqual([
      'OPERATING',
      'MIN_CHARGE',
      'PLATFORM_FEE',
      'SHORT_NOTICE',
      'TAX',
    ]);
    expect(lineOf(result, 'SHORT_NOTICE')).toMatchObject({
      label: 'Short-notice adjustment (departs in 5 days)',
      amountMinor: 4_800_000, // 40% of 12,000,000
    });
    expect(result.baseMinor).toBe(12_000_000);
    expect(lineOf(result, 'PLATFORM_FEE')?.amountMinor).toBe(1_200_000);
    expect(result.feesMinor).toBe(6_000_000);
    expect(result.operatorPayableMinor).toBe(12_000_000);
    expect(result.platformRevenueMinor).toBe(6_000_000);
    expect(result.taxMinor).toBe(3_240_000); // 18% of 18,000,000
    expect(result.totalMinor).toBe(21_240_000);
    expect(sum(result)).toBe(result.totalMinor);
  });

  it('a deducted commission is as without the curve; the uplift is still Flyviman’s', () => {
    const deducted = rule('COMMISSION', { percent: 10, mode: 'DEDUCTED' });
    const result = run([RATE, deducted, TAX, PLATFORM], 5);
    expect(result.operatorPayableMinor).toBe(9_000_000);
    expect(result.platformRevenueMinor).toBe(5_000_000); // 1,000,000 + 4,000,000
    expect(result.taxMinor).toBe(2_520_000); // 18% of 14,000,000
    expect(
      result.operatorPayableMinor +
        result.platformRevenueMinor +
        result.taxMinor,
    ).toBe(result.totalMinor);
  });

  it('a discount is capped at Flyviman’s charges, the uplift included, as the markup is', () => {
    const discount = rule('DISCOUNT', { name: 'Launch', percent: 50 });
    // Without the curve: 50% of 11,000,000 offered, capped at the 1,000,000
    // commission.
    const plain = run([RATE, COMMISSION, TAX, discount], 0);
    expect(lineOf(plain, 'DISCOUNT')?.amountMinor).toBe(-1_000_000);
    // Same day, factor 2: 10,000,000 uplift; 50% of 21,000,000 fits.
    const result = run([RATE, COMMISSION, TAX, discount, PLATFORM], 0);
    expect(lineOf(result, 'DISCOUNT')?.amountMinor).toBe(-10_500_000);
    expect(result.operatorPayableMinor).toBe(10_000_000);
    expect(result.platformRevenueMinor).toBe(500_000);
    expect(sum(result)).toBe(result.totalMinor);
  });

  it('labels the same day and tomorrow', () => {
    expect(lineOf(run([RATE, PLATFORM], 0), 'SHORT_NOTICE')?.label).toBe(
      'Short-notice adjustment (departs today)',
    );
    expect(lineOf(run([RATE, PLATFORM], 1), 'SHORT_NOTICE')?.label).toBe(
      'Short-notice adjustment (departs tomorrow)',
    );
  });

  it('rounds the uplift once, half up, to whole paise', () => {
    const curve = rule('SHORT_NOTICE', {
      enabled: true,
      steps: [{ minDays: 0, factor: 1.15 }],
    });
    const odd = rule(
      'HOURLY_RATE',
      { amountMinor: 3_333_333, currency: 'INR' },
      'AIRCRAFT',
      'ac1',
    );
    // 15% of 3,333,333 = 499,999.95.
    expect(lineOf(run([odd, curve], 0), 'SHORT_NOTICE')?.amountMinor).toBe(
      500_000,
    );
    const tiny = rule(
      'HOURLY_RATE',
      { amountMinor: 10, currency: 'INR' },
      'AIRCRAFT',
      'ac1',
    );
    // 15% of 10 = 1.5: half up.
    expect(lineOf(run([tiny, curve], 0), 'SHORT_NOTICE')?.amountMinor).toBe(2);
    expect(Number.isInteger(run([odd, curve, TAX], 0).totalMinor)).toBe(true);
  });

  it('applies an aircraft’s one-month curve over the platform default', () => {
    const own = rule('SHORT_NOTICE', ONE_MONTH, 'AIRCRAFT', 'ac1');
    const at = (days: number) => factorOf(run([RATE, PLATFORM, own], days));
    expect([35, 20, 3, 2, 0].map(at)).toEqual([1, 1.5, 1.5, 2, 2]);
  });

  it('applies an operator’s one-week curve: nothing at 10 days', () => {
    const own = rule('SHORT_NOTICE', ONE_WEEK, 'OPERATOR', 'op1');
    expect(factorOf(run([RATE, PLATFORM, own], 10))).toBe(1);
    expect(factorOf(run([RATE, PLATFORM, own], 5))).toBe(1.3);
  });

  it('switched off for one aircraft gives 1.0 for that aircraft only', () => {
    const off = rule(
      'SHORT_NOTICE',
      { ...DEFAULT, enabled: false },
      'AIRCRAFT',
      'ac1',
    );
    expect(factorOf(run([RATE, PLATFORM, off], 2))).toBe(1);
    const other = {
      ...AIRCRAFT,
      id: 'ac2',
      base: A,
    };
    const otherRate = rule(
      'HOURLY_RATE',
      { amountMinor: 10_000_000, currency: 'INR' },
      'AIRCRAFT',
      'ac2',
    );
    const result = calculatePrice({
      now: NOW,
      origin: A,
      destination: B,
      departureAt: departing(2),
      aircraft: other,
      rules: resolveRules([otherRate, PLATFORM, off], {
        aircraftId: 'ac2',
        operatorId: 'op1',
        category: 'LIGHT_JET',
      }),
      rawDistanceKm: flatKm,
    });
    expect(factorOf(result)).toBe(1.5);
  });

  it('switched off for an operator gives 1.0 for its fleet; an aircraft curve still wins', () => {
    const off = rule(
      'SHORT_NOTICE',
      { enabled: false, steps: [] },
      'OPERATOR',
      'op1',
    );
    expect(factorOf(run([RATE, PLATFORM, off], 2))).toBe(1);
    const own = rule('SHORT_NOTICE', ONE_WEEK, 'AIRCRAFT', 'ac1');
    expect(factorOf(run([RATE, PLATFORM, off, own], 2))).toBe(1.3);
  });

  it('a category curve refines the platform default', () => {
    const category = rule('SHORT_NOTICE', ONE_WEEK, 'CATEGORY', 'LIGHT_JET');
    expect(factorOf(run([RATE, PLATFORM, category], 2))).toBe(1.3);
    const otherCategory = rule(
      'SHORT_NOTICE',
      ONE_WEEK,
      'CATEGORY',
      'HEAVY_JET',
    );
    expect(factorOf(run([RATE, PLATFORM, otherCategory], 2))).toBe(1.5);
  });

  it('the category master switch off beats an operator’s and an aircraft’s curve', () => {
    const master = rule(
      'SHORT_NOTICE',
      { ...DEFAULT, enabled: false },
      'CATEGORY',
      'LIGHT_JET',
    );
    const operator = rule('SHORT_NOTICE', ONE_WEEK, 'OPERATOR', 'op1');
    const aircraft = rule('SHORT_NOTICE', ONE_MONTH, 'AIRCRAFT', 'ac1');
    const result = run([RATE, PLATFORM, master, operator, aircraft], 2);
    expect(factorOf(result)).toBe(1);
    expect(lineOf(result, 'SHORT_NOTICE')).toBeUndefined();
    expect(result.appliedRules.map((rule) => rule.id)).toContain(master.id);
  });

  it('the platform master switch off beats every other curve, a category one included', () => {
    const master = rule('SHORT_NOTICE', { ...DEFAULT, enabled: false });
    const category = rule('SHORT_NOTICE', ONE_WEEK, 'CATEGORY', 'LIGHT_JET');
    const operator = rule('SHORT_NOTICE', ONE_WEEK, 'OPERATOR', 'op1');
    expect(factorOf(run([RATE, master, category, operator], 2))).toBe(1);
  });

  it('no short-notice rule at all: no adjustment', () => {
    const result = run([RATE, COMMISSION, TAX], 0);
    expect(factorOf(result)).toBe(1);
    expect(lineOf(result, 'SHORT_NOTICE')).toBeUndefined();
  });

  it('never applies to air ambulance aircraft (rule 7)', () => {
    for (const category of ['AIR_AMBULANCE_FIXED', 'AIR_AMBULANCE_ROTARY']) {
      const result = run([RATE, PLATFORM], 0, {
        aircraft: { ...AIRCRAFT, category, base: A } as EngineInput['aircraft'],
      });
      expect(result.priced).toBe(true);
      expect(factorOf(result)).toBe(1);
      expect(lineOf(result, 'SHORT_NOTICE')).toBeUndefined();
    }
  });

  it('nothing on a price on request', () => {
    const result = run([PLATFORM], 0);
    expect(result.priced).toBe(false);
    expect(factorOf(result)).toBe(1);
  });
});

describe('resolveShortNotice', () => {
  it('reports the master switch and the rule in force', () => {
    const operator = rule('SHORT_NOTICE', ONE_WEEK, 'OPERATOR', 'op1');
    expect(resolveShortNotice([PLATFORM, operator], TARGET as never)).toEqual({
      rule: operator,
      masterEnabled: true,
    });
    const master = rule('SHORT_NOTICE', { enabled: false, steps: [] });
    expect(resolveShortNotice([master, operator], TARGET as never)).toEqual({
      rule: master,
      masterEnabled: false,
    });
  });
});

describe('products the curve never touches', () => {
  const rules = resolveRules(
    [COMMISSION, TAX, PLATFORM],
    TARGET as Parameters<typeof resolveRules>[1],
  );
  const withoutCurve = resolveRules(
    [COMMISSION, TAX],
    TARGET as Parameters<typeof resolveRules>[1],
  );

  it('an operator’s quote keeps its price and payable; Flyviman’s share is added on top', () => {
    const trip = {
      now: NOW,
      departureAt: departing(5),
      category: 'LIGHT_JET' as const,
    };
    const quoted = priceOperatorQuote({
      operatorPriceMinor: 10_000_000,
      rules,
      shortNotice: trip,
    });
    const plain = priceOperatorQuote({
      operatorPriceMinor: 10_000_000,
      rules: withoutCurve,
    });
    expect(quoted.baseMinor).toBe(10_000_000);
    expect(quoted.operatorPayableMinor).toBe(plain.operatorPayableMinor);
    expect(
      quoted.breakdown.find((line) => line.code === 'SHORT_NOTICE')
        ?.amountMinor,
    ).toBe(4_000_000);
    expect(quoted.platformRevenueMinor).toBe(
      plain.platformRevenueMinor + 4_000_000,
    );
    // No trip given (a request the curve never applies to): as before.
    const none = priceOperatorQuote({ operatorPriceMinor: 10_000_000, rules });
    expect(none.totalMinor).toBe(plain.totalMinor);
  });

  it('an empty leg’s price is unchanged', () => {
    expect(priceEmptyLegTotal({ totalMinor: 11_800_000, rules })).toEqual(
      priceEmptyLegTotal({ totalMinor: 11_800_000, rules: withoutCurve }),
    );
  });
});
