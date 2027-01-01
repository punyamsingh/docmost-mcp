import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT, doc, makePage, paragraph, text, type EditorNode } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const revision = (id: string, createdAt: string, title: string, ...content: EditorNode[]) => ({
  id,
  title,
  content: doc(...content),
  createdAt,
  authorId: ACCOUNT.id,
});

const resultOf = (result: { isError: boolean; text: string; structured?: unknown }) => {
  assert.equal(result.isError, false, result.text);
  const separator = '\n\n---\n\n';
  const splitAt = result.text.indexOf(separator);
  assert.notEqual(splitAt, -1, result.text);
  const header = JSON.parse(result.text.slice(0, splitAt));
  assert.deepEqual(result.structured, { ...header, diff: result.text.slice(splitAt + separator.length) });
  return { header, diff: result.text.slice(splitAt + separator.length) };
};

const applyDiff = (before: string, diff: string): string => {
  if (diff === '') {
    return before;
  }
  const source = before === '' ? [] : before.split('\n');
  const output: string[] = [];
  let index = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) {
      continue;
    }
    const sign = line[0];
    const textLine = line.slice(1);
    if (sign === ' ') {
      assert.equal(source[index], textLine);
      output.push(textLine);
      index += 1;
    } else if (sign === '-') {
      assert.equal(source[index], textLine);
      index += 1;
    } else if (sign === '+') {
      output.push(textLine);
    } else {
      assert.fail(`Unexpected diff line ${line}`);
    }
  }
  assert.equal(index, source.length);
  return output.join('\n');
};

test('diffs a text edit, an added block and a removed block against another revision', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({
      id: 'p1',
      title: 'Notes',
      json: doc(paragraph(text('Kept.')), paragraph(text('Now.'))),
      history: [
        revision('h-old', '2026-11-20T10:00:00.000Z', 'Notes', paragraph(text('Kept.')), paragraph(text('Then.'))),
        revision('h-new', '2026-11-21T10:00:00.000Z', 'Notes', paragraph(text('Kept.')), paragraph(text('Now.'))),
      ],
    }),
  ]);

  const { header, diff } = resultOf(
    await server.call('get_page', {
      pageId: `${docmost.url}/p/page-Sp1`,
      diffFrom: 'h-old',
      historyId: 'h-new',
    }),
  );
  assert.deepEqual(header, {
    pageId: 'p1',
    from: { historyId: 'h-old', createdAt: '2026-11-20T10:00:00.000Z', author: ACCOUNT.name, title: 'Notes' },
    to: { historyId: 'h-new', createdAt: '2026-11-21T10:00:00.000Z', title: 'Notes' },
    titleChanged: false,
    stats: { added: 1, removed: 1 },
    truncated: false,
    nextFromLine: null,
  });
  assert.equal(diff, ['--- from', '+++ to', '@@ -1,3 +1,3 @@', ' Kept.', ' ', '-Then.', '+Now.'].join('\n'));
  assert.equal(applyDiff('Kept.\n\nThen.', diff), 'Kept.\n\nNow.');
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint === '/pages/history/info').map((entry) => entry.body),
    [{ historyId: 'h-old' }, { historyId: 'h-new' }],
  );
});

test('a title-only change has an empty diff, and identical bodies report no added or removed lines', async (t) => {
  const body = paragraph(text('Same body.'));
  const { server } = await startHarness(t, [
    makePage({
      id: 'p1',
      title: 'After',
      json: doc(body),
      history: [
        revision('h-old', '2026-11-20T10:00:00.000Z', 'Before', body),
        revision('h-same', '2026-11-21T10:00:00.000Z', 'Before', body),
      ],
    }),
  ]);

  const titleOnly = resultOf(await server.call('get_page', { pageId: 'p1', diffFrom: 'h-old', historyId: 'h-same' }));
  assert.equal(titleOnly.header.titleChanged, false);
  assert.deepEqual(titleOnly.header.stats, { added: 0, removed: 0 });
  assert.equal(titleOnly.diff, '');

  const renamed = resultOf(await server.call('get_page', { pageId: 'p1', diffFrom: 'h-old' }));
  assert.equal(renamed.header.titleChanged, true);
  assert.equal(renamed.header.to.historyId, 'current');
  assert.equal(renamed.header.to.title, 'After');
  assert.deepEqual(renamed.header.stats, { added: 0, removed: 0 });
  assert.equal(renamed.diff, '');
});

test('a moved block is a removal plus an addition, and context can be zero', async (t) => {
  const { server } = await startHarness(t, [
    makePage({
      id: 'p1',
      history: [
        revision('h-old', '2026-11-20T10:00:00.000Z', 'Order', {
          type: 'codeBlock',
          content: [text('Alpha\nBeta\nGamma')],
        }),
        revision('h-new', '2026-11-21T10:00:00.000Z', 'Order', {
          type: 'codeBlock',
          content: [text('Gamma\nAlpha\nBeta')],
        }),
      ],
    }),
  ]);

  const { header, diff } = resultOf(
    await server.call('get_page', { pageId: 'p1', diffFrom: 'h-old', historyId: 'h-new', context: 0 }),
  );
  assert.deepEqual(header.stats, { added: 1, removed: 1 });
  assert.equal(diff, ['--- from', '+++ to', '@@ -1,0 +2,1 @@', '+Gamma', '@@ -4,1 +4,0 @@', '-Gamma'].join('\n'));
});

test('without historyId the revision is diffed against the current page', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({
      id: 'p1',
      title: 'Current',
      updatedAt: '2026-11-25T10:00:00.000Z',
      json: doc(paragraph(text('Current body.'))),
      history: [revision('h-old', '2026-11-20T10:00:00.000Z', 'Current', paragraph(text('Old body.')))],
    }),
  ]);

  const { header, diff } = resultOf(await server.call('get_page', { pageId: 'Sp1', diffFrom: 'h-old' }));
  assert.equal(header.to.historyId, 'current');
  assert.equal(header.to.createdAt, '2026-11-25T10:00:00.000Z');
  assert.equal(header.to.title, 'Current');
  assert.deepEqual(header.stats, { added: 1, removed: 1 });
  assert.equal(applyDiff('Old body.', diff), 'Current body.');
  assert.deepEqual(
    docmost.requests.map((entry) => entry.endpoint),
    ['/auth/login', '/pages/history/info', '/pages/info'],
  );
});

test('limit cuts the diff and reports the from-side line to continue from', async (t) => {
  const lines = Array.from({ length: 12 }, (_, index) => paragraph(text(`line ${index}`)));
  const changed = lines.map((line, index) => (index === 6 ? paragraph(text('changed')) : line));
  const { server } = await startHarness(t, [
    makePage({
      id: 'p1',
      history: [
        revision('h-old', '2026-11-20T10:00:00.000Z', 'Long', ...lines),
        revision('h-new', '2026-11-21T10:00:00.000Z', 'Long', ...changed),
      ],
    }),
  ]);

  const { header, diff } = resultOf(
    await server.call('get_page', {
      pageId: 'p1',
      diffFrom: 'h-old',
      historyId: 'h-new',
      context: 1,
      limit: 4,
    }),
  );
  assert.equal(header.truncated, true);
  assert.equal(header.stats.added, 1);
  assert.equal(header.stats.removed, 1);
  assert.equal(typeof header.nextFromLine, 'number');
  assert.ok(header.nextFromLine > 1);
  assert.equal(diff.split('\n').length, 4);
});

test('a revision from another page, the same revision twice, and an unknown revision are refused', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({
      id: 'p1',
      history: [revision('h1', '2026-11-20T10:00:00.000Z', 'One', paragraph(text('A')))],
    }),
    makePage({ id: 'p2', history: [revision('h2', '2026-11-20T10:00:00.000Z', 'Two', paragraph(text('B')))] }),
  ]);

  const otherPage = await server.call('get_page', { pageId: 'p2', diffFrom: 'h1', historyId: 'h2' });
  assert.equal(otherPage.isError, true);
  assert.equal(otherPage.text, 'Revision h1 belongs to another page, not p2.');

  const same = await server.call('get_page', { pageId: 'p1', diffFrom: 'h1', historyId: 'h1' });
  assert.equal(same.isError, true);
  assert.equal(same.text, 'Revision h1 cannot be compared with itself.');

  const missing = await server.call('get_page', { pageId: 'p1', diffFrom: 'missing' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Page history not found/);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/history/info').length, 2);
});

test('a diff takes no window arguments, and context needs diffFrom', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', history: [revision('h1', '2026-11-20T10:00:00.000Z', 'One', paragraph(text('A')))] }),
  ]);

  for (const extra of [{ offset: 2 }, { section: 'Setup' }, { outline: true }]) {
    const refused = await server.call('get_page', { pageId: 'p1', diffFrom: 'h1', ...extra });
    assert.equal(refused.isError, true, JSON.stringify(extra));
    assert.equal(
      refused.text,
      'diffFrom returns a diff, which takes historyId, context and limit, not offset, section or outline.',
    );
  }
  const stray = await server.call('get_page', { pageId: 'p1', context: 2 });
  assert.equal(stray.isError, true);
  assert.equal(stray.text, 'context sets the lines kept around each change of a diff, so it needs diffFrom.');
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint.startsWith('/pages/')),
    [],
  );
});
