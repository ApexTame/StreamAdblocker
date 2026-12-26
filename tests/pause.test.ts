import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePausedUntil, UNTIL_RESUMED } from '../src/shared/pause.ts';

test('a pause only counts while its end is still ahead', () => {
  const soon = Date.now() + 60_000;
  assert.equal(parsePausedUntil(soon), soon);
  assert.equal(parsePausedUntil(UNTIL_RESUMED), UNTIL_RESUMED);
  const nextYear = Date.now() + 365 * 24 * 60 * 60_000;
  for (const value of [
    0,
    Date.now() - 1,
    nextYear,
    Infinity,
    NaN,
    String(soon),
    null,
    undefined,
    {},
  ]) {
    assert.equal(parsePausedUntil(value), 0);
  }
});
