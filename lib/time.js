'use strict';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Accepts a Date, unix seconds, or unix milliseconds; returns unix seconds. */
function toUnix(value) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Anything past year 5000 in seconds is really milliseconds.
    return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
  }
  throw new TypeError(`Expected a Date or a unix timestamp, got ${String(value)}`);
}

function iso(unix) {
  return new Date(unix * 1000).toISOString();
}

// Conservative lengths used to stay inside Stripe's "two intervals per advance"
// limit. A month is counted as 28 days and a year as 365, so a jump never
// lands past two real intervals.
const INTERVAL_SECONDS = {
  day: DAY,
  week: 7 * DAY,
  month: 28 * DAY,
  year: 365 * DAY,
};

/**
 * Largest single clock jump that stays within two billing intervals of `price`.
 * interval_count is ignored on purpose: Stripe does not document whether it
 * stretches the limit (an interval_count of 3 on a monthly price, say), so the
 * step is two of the plain interval unit, which is never more than the limit.
 */
function maxStepForPrice(price) {
  const recurring = price && price.recurring;
  if (!recurring) return undefined;
  const unit = INTERVAL_SECONDS[recurring.interval];
  if (!unit) return undefined;
  return 2 * unit;
}

module.exports = { MINUTE, HOUR, DAY, toUnix, iso, maxStepForPrice };
