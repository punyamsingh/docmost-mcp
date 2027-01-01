import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_EDIT_DEPTH, MAX_MYERS_LINES, unifiedDiff } from '../src/diff.ts';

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

// Applies a unified diff by its hunk headers alone, the way patch does, so a wrong position puts lines in the wrong place.
const applyByHeaders = (before: string, diff: string): string => {
  const source = before === '' ? [] : before.split('\n');
  const output: string[] = [];
  let index = 0;
  for (const line of diff.split('\n').slice(2)) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
    if (header) {
      const [fromStart, fromCount, toStart, toCount] = header.slice(1).map(Number) as [number, number, number, number];
      const hunkStart = fromCount === 0 ? fromStart : fromStart - 1;
      assert.ok(hunkStart >= index, `hunk ${line} starts before the previous one ends`);
      output.push(...source.slice(index, hunkStart));
      index = hunkStart;
      assert.equal(output.length, toCount === 0 ? toStart : toStart - 1, `to-side position of ${line}`);
    } else if (line.startsWith('+')) {
      output.push(line.slice(1));
    } else {
      assert.equal(source[index], line.slice(1), `from-side line ${index + 1}`);
      if (line.startsWith(' ')) {
        output.push(line.slice(1));
      }
      index += 1;
    }
  }
  return [...output, ...source.slice(index)].join('\n');
};

test('a hunk with no lines on one side is placed after the line before it', () => {
  const headerOf = (before: string, after: string) =>
    unifiedDiff(before, after, { context: 0, maxLines: 50 }).diff.split('\n')[2];

  assert.equal(headerOf('a\nb\nc', 'a\nX\nb\nc'), '@@ -1,0 +2,1 @@');
  assert.equal(headerOf('a\nX\nb\nc', 'a\nb\nc'), '@@ -2,1 +1,0 @@');
  assert.equal(headerOf('a\nb', 'a\nb\nX'), '@@ -2,0 +3,1 @@');
  assert.equal(headerOf('b', 'X\nb'), '@@ -0,0 +1,1 @@');
  assert.equal(headerOf('X\nb', 'b'), '@@ -1,1 +0,0 @@');
  assert.equal(headerOf('', 'X'), '@@ -0,0 +1,1 @@');
  assert.equal(headerOf('X', ''), '@@ -1,1 +0,0 @@');
});

test('a diff applies by its hunk headers at every context size', () => {
  const cases: [string, string][] = [
    ['a\nb\nc', 'a\nX\nb\nc'],
    ['a\nX\nb\nc', 'a\nb\nc'],
    ['a\nb\nc\nd\ne\nf\ng\nh', 'X\na\nb\nd\ne\nY\nZ\nf\ng'],
    ['Alpha\nBeta\nGamma', 'Gamma\nAlpha\nBeta'],
    ['', 'a\nb'],
    ['a\nb', ''],
    ['a\na\na\nb\na', 'a\nb\na\na\na\nc'],
  ];
  for (const [before, after] of cases) {
    for (const context of [0, 1, 3]) {
      const { diff } = unifiedDiff(before, after, { context, maxLines: 200 });
      assert.equal(applyByHeaders(before, diff), after, `context ${context}: ${JSON.stringify([before, after])}`);
    }
  }
});

test('past the edit limit the lines aligned so far are kept and the rest is removed then added', () => {
  const kept = Array.from({ length: 1000 }, (_, index) => `keep ${index}`);
  const rewritten = (label: string) => Array.from({ length: 3000 }, (_, index) => `${label} ${index}`);
  const before = [...kept.map((line, index) => (index % 10 === 0 ? `old ${index}` : line)), ...rewritten('gone')];
  const after = [...kept.map((line, index) => (index % 10 === 0 ? `new ${index}` : line)), ...rewritten('fresh')];

  const result = unifiedDiff(before.join('\n'), after.join('\n'), { context: 0, maxLines: 20_000 });

  assert.ok(result.added + result.removed > MAX_EDIT_DEPTH);
  assert.deepEqual([result.added, result.removed], [3100, 3100]);
  assert.ok(result.diff.startsWith('--- from\n+++ to\n@@ -1,1 +1,1 @@\n-old 0\n+new 0\n@@ -11,1 +11,1 @@\n-old 10\n'));
  assert.ok(
    result.diff.endsWith(
      '\n-gone 2999\n+fresh 0\n' +
        rewritten('fresh')
          .slice(1)
          .map((line) => `+${line}`)
          .join('\n'),
    ),
  );
  assert.equal(applyByHeaders(before.join('\n'), result.diff), after.join('\n'));
});

test('maxLines counts the two file header lines', () => {
  const before = 'a\nb\nc';
  const after = 'a\nX\nY\nb\nZ';
  const whole = unifiedDiff(before, after, { context: 0, maxLines: 50 });
  assert.equal(whole.truncated, false);
  const wholeLines = whole.diff.split('\n');

  for (let maxLines = 1; maxLines < wholeLines.length; maxLines += 1) {
    const cut = unifiedDiff(before, after, { context: 0, maxLines });
    assert.equal(cut.diff, wholeLines.slice(0, maxLines).join('\n'), `maxLines ${maxLines}`);
    assert.equal(cut.truncated, true);
    assert.deepEqual([cut.added, cut.removed], [whole.added, whole.removed]);
    assert.equal(typeof cut.nextFromLine, 'number');
  }
  assert.deepEqual(unifiedDiff(before, after, { context: 0, maxLines: wholeLines.length }), whole);
});

test('a cut inside an insertion reports the from-side line the insertion sits before', () => {
  const result = unifiedDiff('a\nb\nc', 'a\nX\nY\nb\nc', { context: 0, maxLines: 4 });

  assert.equal(result.diff, '--- from\n+++ to\n@@ -1,0 +2,2 @@\n+X');
  assert.equal(result.truncated, true);
  assert.equal(result.nextFromLine, 2);

  const atEnd = unifiedDiff('a', 'a\nX\nY', { context: 0, maxLines: 4 });
  assert.equal(atEnd.nextFromLine, 2);
  const inEmpty = unifiedDiff('', 'X\nY', { context: 0, maxLines: 4 });
  assert.equal(inEmpty.nextFromLine, 1);
  const afterDeletion = unifiedDiff('a\nb\nc', 'a\nX\nY\nc', { context: 0, maxLines: 4 });
  assert.equal(afterDeletion.diff, '--- from\n+++ to\n@@ -2,1 +2,2 @@\n-b');
  assert.equal(afterDeletion.nextFromLine, 3);
});
