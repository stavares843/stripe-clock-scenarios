import test = require('node:test');
import assert = require('node:assert/strict');
import { maxStepForPrice, toUnix, DAY } from '../../dist/lib/time';

const price = (interval: string, interval_count?: number) => ({ recurring: { interval, ...(interval_count ? { interval_count } : {}) } });

test('maxStepForPrice is two of the interval unit, counting a month as 28 days and a year as 365', () => {
  assert.equal(maxStepForPrice(price('day')), 2 * DAY);
  assert.equal(maxStepForPrice(price('week')), 14 * DAY);
  assert.equal(maxStepForPrice(price('month')), 56 * DAY);
  assert.equal(maxStepForPrice(price('year')), 730 * DAY);
});

test('maxStepForPrice ignores interval_count rather than assume it widens the limit', () => {
  for (const interval of ['day', 'week', 'month', 'year']) {
    assert.equal(maxStepForPrice(price(interval, 1)), maxStepForPrice(price(interval)));
    assert.equal(maxStepForPrice(price(interval, 3)), maxStepForPrice(price(interval)));
    assert.equal(maxStepForPrice(price(interval, 12)), maxStepForPrice(price(interval)));
  }
});

test('maxStepForPrice returns undefined for one-time prices and unknown intervals', () => {
  assert.equal(maxStepForPrice({ recurring: null }), undefined);
  assert.equal(maxStepForPrice(undefined), undefined);
  assert.equal(maxStepForPrice(price('fortnight')), undefined);
});

test('toUnix accepts a Date, seconds and milliseconds', () => {
  assert.equal(toUnix(new Date('2026-01-01T00:00:00Z')), 1767225600);
  assert.equal(toUnix(1767225600), 1767225600);
  assert.equal(toUnix(1767225600123), 1767225600);
  // @ts-expect-error a string is not a time
  assert.throws(() => toUnix('2026-01-01'), TypeError);
  assert.throws(() => toUnix(NaN), TypeError);
});
