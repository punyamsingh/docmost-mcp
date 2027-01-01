import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_MYERS_LINES, unifiedDiff } from '../src/diff.ts';

test('a rewrite past the Myers bound is a remove-then-add diff, with shared head and tail kept as context', () => {
  const size = MAX_MYERS_LINES;
  const before = ['# Title', ...Array.from({ length: size }, (_, index) => `old ${index}`), 'end'].join('\n');
  const after = ['# Title', ...Array.from({ length: size }, (_, index) => `new ${index}`), 'end'].join('\n');

  const result = unifiedDiff(before, after, { context: 1, maxLines: 10 });

  assert.equal(result.added, size);
  assert.equal(result.removed, size);
  assert.equal(result.truncated, true);
  assert.match(result.diff, /^--- from\n\+\+\+ to\n@@ -1,/);
  assert.match(result.diff, /\n # Title\n-old 0\n/);
});

test('a small change inside a long page matches the shared lines around it', () => {
  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index}`);
  const changed = [...lines];
  changed[10_000] = 'changed';

  const result = unifiedDiff(lines.join('\n'), changed.join('\n'), { context: 0, maxLines: 50 });

  assert.equal(result.added, 1);
  assert.equal(result.removed, 1);
  assert.equal(result.diff, '--- from\n+++ to\n@@ -10001,1 +10001,1 @@\n-line 10000\n+changed');
});
