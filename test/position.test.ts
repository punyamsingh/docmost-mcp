import assert from 'node:assert/strict';
import { test } from 'node:test';
import { positionBetween } from '../src/position.ts';

const HALF_SHIFT = 23_832;

test('position keys match fractional-indexing-jittered at the half shift', () => {
  const cases: [string | undefined, string | undefined, string][] = [
    [undefined, undefined, 'a06CO'],
    [undefined, 'a1', 'a06CO'],
    [undefined, 'a0', 'Zz6CO'],
    [undefined, 'b0T46n', 'b0S6CO'],
    ['b0S', undefined, 'b0T6CO'],
    ['a0', 'a8', 'a46CO'],
    ['a0', 'a1', 'a0V6CO'],
  ];
  for (const [lower, upper, expected] of cases) {
    assert.equal(positionBetween(lower, upper, HALF_SHIFT), expected, `between ${lower} and ${upper}`);
  }
});

test('position keys sort between their bounds and stay 5 to 12 characters', () => {
  let previous: string | undefined;
  for (const shift of [0, 1, 100, HALF_SHIFT, 47_664]) {
    const key = positionBetween(previous, undefined, shift);
    assert.ok(key.length >= 5 && key.length <= 12, key);
    if (previous !== undefined) {
      assert.ok(key > previous, `${key} should sort after ${previous}`);
    }
    previous = key;
  }
  const between = positionBetween('a0', 'a1', HALF_SHIFT);
  assert.ok(between > 'a0' && between < 'a1');
  assert.throws(() => positionBetween('a1', 'a0', HALF_SHIFT), /a1 >= a0/);
});

test('pages placed again and again in one gap still get a key that fits, with less jitter', () => {
  // With all its room for jitter the 35th key here came out longer than the 12 characters Docmost takes.
  let lower = 'a0aaa';
  const upper = 'a1aaa';
  for (let placed = 0; placed < 50; placed += 1) {
    const key = positionBetween(lower, upper, HALF_SHIFT);
    assert.ok(key.length >= 5 && key.length <= 12, `${key} after ${placed} pages`);
    assert.ok(key > lower && key < upper, `${key} should sort between ${lower} and ${upper}`);
    lower = key;
  }
  // No key of 12 characters is left in the gap: that is refused, not answered with a key Docmost would reject.
  assert.throws(() => {
    for (let placed = 0; placed < 100; placed += 1) {
      lower = positionBetween(lower, upper, HALF_SHIFT);
    }
  }, /Docmost requires 5 to 12\.$/);
});
