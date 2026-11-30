/**
 * Short-notice pricing (CR-4; pricing-engine.md): a factor on the operator
 * subtotal that rises as departure nears. The curve is data, a
 * `SHORT_NOTICE` rule at platform, category, operator or aircraft scope;
 * this file holds its shape, its validation and how a factor is read from
 * it. Pure, so the engine, the API and their tests share one definition.
 */

export interface ShortNoticeStep {
  /**
   * From this many days before departure, inclusive: calendar days from
   * today in India to the India date of the departure instant.
   */
  minDays: number;
  /** 1.00 to 3.00, two decimals at most. */
  factor: number;
}

export interface ShortNoticeConfig {
  enabled: boolean;
  /** Distinct `minDays`, stored from the furthest out to the day itself. */
  steps: ShortNoticeStep[];
}

export const SHORT_NOTICE_MAX_STEPS = 12;
export const SHORT_NOTICE_MAX_DAYS = 365;
export const SHORT_NOTICE_MIN_FACTOR = 1;
/** The hard cap (owner, 2026-11-30). */
export const SHORT_NOTICE_MAX_FACTOR = 3;

/** Days are counted in India time (D-061). */
const INDIA_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function indiaDay(date: Date): number {
  return Date.parse(`${INDIA_DATE.format(date)}T00:00:00Z`) / 86_400_000;
}

/**
 * Calendar days from today in India to the India date of the departure
 * instant (not the origin's local date): 0 the same day, 1 tomorrow. Never
 * negative.
 */
export function daysBeforeDeparture(now: Date, departureAt: Date): number {
  return Math.max(0, indiaDay(departureAt) - indiaDay(now));
}

/**
 * The factor for a departure `days` away: the step with the highest
 * `minDays` at most `days`; 1 when the curve is off or the departure is
 * further out than every step.
 */
export function shortNoticeFactor(
  config: ShortNoticeConfig,
  days: number,
): number {
  if (!config.enabled) return 1;
  let chosen: ShortNoticeStep | null = null;
  for (const step of config.steps) {
    if (step.minDays <= days && (!chosen || step.minDays > chosen.minDays)) {
      chosen = step;
    }
  }
  return chosen?.factor ?? 1;
}

/**
 * Air ambulance is never surge-priced (business rule 7): its aircraft pay
 * no short-notice adjustment, and no curve can be set for them.
 */
export function isAirAmbulanceCategory(category: string | null): boolean {
  return category?.startsWith('AIR_AMBULANCE') ?? false;
}

/**
 * The stored line's label. Customers see the amount only inside "Flying";
 * finance and super administrators see the line.
 */
export function shortNoticeLabel(days: number): string {
  const when =
    days === 0
      ? 'departs today'
      : days === 1
        ? 'departs tomorrow'
        : `departs in ${days} days`;
  return `Short-notice adjustment (${when})`;
}

/** Whether a stored config switches the curve on; anything malformed is off. */
export function isShortNoticeOn(config: unknown): boolean {
  return (
    config !== null &&
    typeof config === 'object' &&
    (config as { enabled?: unknown }).enabled === true
  );
}

export type ShortNoticeCheck =
  | { ok: true; config: ShortNoticeConfig }
  | { ok: false; errors: { field: string; message: string }[] };

/**
 * Checks and normalises a curve: exactly `enabled` and `steps`; each step
 * exactly `minDays` (whole, 0 to 365, distinct) and `factor` (1.00 to 3.00,
 * two decimals); at most 12 steps, at least one when on. No other shape
 * rule: any window and any pattern is allowed. Steps are stored from the
 * furthest out, so saving the same curve twice writes nothing twice.
 * `prefix` names the fields in errors (`config` for the admin rule routes,
 * empty for the curve routes).
 */
export function checkShortNotice(
  value: unknown,
  prefix = 'config',
): ShortNoticeCheck {
  const at = (field: string) => (prefix ? `${prefix}.${field}` : field);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      errors: [{ field: prefix || 'body', message: 'must be an object.' }],
    };
  }
  const source = value as Record<string, unknown>;
  const errors: { field: string; message: string }[] = [];
  for (const key of Object.keys(source)) {
    if (key !== 'enabled' && key !== 'steps') {
      errors.push({
        field: at(key),
        message: `${key} is not a setting of SHORT_NOTICE.`,
      });
    }
  }
  if (typeof source.enabled !== 'boolean') {
    errors.push({ field: at('enabled'), message: 'must be true or false.' });
  }
  const steps: ShortNoticeStep[] = [];
  if (!Array.isArray(source.steps)) {
    errors.push({ field: at('steps'), message: 'must be a list.' });
  } else {
    if (source.steps.length > SHORT_NOTICE_MAX_STEPS) {
      errors.push({
        field: at('steps'),
        message: `must have at most ${SHORT_NOTICE_MAX_STEPS} steps.`,
      });
    } else if (source.enabled === true && source.steps.length === 0) {
      errors.push({
        field: at('steps'),
        message: 'must have at least one step when on.',
      });
    }
    const seen = new Set<number>();
    source.steps.forEach((entry: unknown, index: number) => {
      const field = at(`steps[${index}]`);
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push({ field, message: 'must be an object.' });
        return;
      }
      const step = entry as Record<string, unknown>;
      for (const key of Object.keys(step)) {
        if (key !== 'minDays' && key !== 'factor') {
          errors.push({
            field: `${field}.${key}`,
            message: `${key} is not a setting of a step.`,
          });
        }
      }
      const { minDays, factor } = step;
      let valid = true;
      if (
        typeof minDays !== 'number' ||
        !Number.isInteger(minDays) ||
        minDays < 0 ||
        minDays > SHORT_NOTICE_MAX_DAYS
      ) {
        errors.push({
          field: `${field}.minDays`,
          message: `must be a whole number from 0 to ${SHORT_NOTICE_MAX_DAYS}.`,
        });
        valid = false;
      } else if (seen.has(minDays)) {
        errors.push({
          field: `${field}.minDays`,
          message: 'is already used by another step.',
        });
        valid = false;
      } else seen.add(minDays);
      if (
        typeof factor !== 'number' ||
        !Number.isFinite(factor) ||
        factor < SHORT_NOTICE_MIN_FACTOR ||
        factor > SHORT_NOTICE_MAX_FACTOR
      ) {
        errors.push({
          field: `${field}.factor`,
          message: `must be from ${SHORT_NOTICE_MIN_FACTOR} to ${SHORT_NOTICE_MAX_FACTOR}.`,
        });
        valid = false;
      } else if (Math.abs(factor * 100 - Math.round(factor * 100)) > 1e-9) {
        errors.push({
          field: `${field}.factor`,
          message: 'must have at most 2 decimal places.',
        });
        valid = false;
      }
      if (valid) {
        steps.push({ minDays: minDays as number, factor: factor as number });
      }
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  steps.sort((a, b) => b.minDays - a.minDays);
  return { ok: true, config: { enabled: source.enabled as boolean, steps } };
}
