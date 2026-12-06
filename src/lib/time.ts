import type { TimeInput } from './types';

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Accepts a Date, unix seconds, or unix milliseconds; returns unix seconds. */
export function toUnix(value: TimeInput): number {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Anything past year 5000 in seconds is really milliseconds.
    return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
  }
  throw new TypeError(`Expected a Date or a unix timestamp, got ${String(value)}`);
}

export function iso(unix: number): string {
  return new Date(unix * 1000).toISOString();
}

// Stripe allows two intervals per advance; a month counts as 28 days and a year as 365 to stay inside it.
const INTERVAL_SECONDS: Record<string, number> = {
  day: DAY,
  week: 7 * DAY,
  month: 28 * DAY,
  year: 365 * DAY,
};

/**
 * Largest jump within two intervals of the price. interval_count is ignored: Stripe does not
 * document whether it stretches the limit, so two plain units are never too many.
 */
export function maxStepForPrice(price: { recurring?: { interval?: string } | null; [key: string]: unknown } | null | undefined): number | undefined {
  const recurring = price && price.recurring;
  if (!recurring) return undefined;
  const unit = INTERVAL_SECONDS[recurring.interval as string];
  if (!unit) return undefined;
  return 2 * unit;
}
