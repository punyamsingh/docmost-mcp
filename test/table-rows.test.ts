import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { commentMark, doc, makePage, paragraph, text, type EditorNode } from './fake-docmost.ts';
import { openTestEditor, startHarness } from './helpers.ts';

type Mode = 'live' | 'saved';

const MODES: Mode[] = ['live', 'saved'];

const date = (value: string): EditorNode => ({ type: 'date', attrs: { date: value } });

const cell = (type: 'tableHeader' | 'tableCell', ...content: EditorNode[]): EditorNode => ({
  type,
  attrs: { colspan: 1, rowspan: 1, colwidth: type === 'tableHeader' ? [120] : null },
  content: [content.length > 0 ? paragraph(...content) : { type: 'paragraph' }],
});

const row = (...cells: EditorNode[]): EditorNode => ({ type: 'tableRow', content: cells });

const table = (...rows: EditorNode[]): EditorNode => ({ type: 'table', content: rows });

const heading = (value: string): EditorNode => ({ type: 'heading', attrs: { level: 2 }, content: [text(value)] });

const contactLog = () =>
  doc(
    paragraph(text('Calls about the letter.', [commentMark('comment-1')])),
    table(
      row(cell('tableHeader', text('Date')), cell('tableHeader', text('Note'))),
      row(cell('tableCell', date('2026-12-15')), cell('tableCell', text('Left a message.'))),
    ),
  );

const PRIYA = { id: 'user-2', name: 'Priya Sharma' };

const harness = async (t: TestContext, mode: Mode, json: EditorNode = contactLog()) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', json })], { members: [PRIYA] });
  if (mode === 'saved') {
    docmost.setCollabMode('notFound');
  }
  const add = async (args: Record<string, unknown>) => {
    const result = await server.call('update_page', { pageId: 'p1', ...args });
    docmost.saveLive('p1');
    return { ...result, summary: result.isError ? undefined : JSON.parse(result.text) };
  };
  return { docmost, server, add, saved: () => docmost.page('p1')?.json };
};

const rowsOf = (document: EditorNode | null | undefined, tableIndex = 0) =>
  (document?.content ?? []).filter((block) => block.type === 'table')[tableIndex]?.content ?? [];

for (const mode of MODES) {
  test(`[${mode}] appends rows with dates and Markdown, keeping comments and existing dates`, async (t) => {
    const { docmost, add, saved } = await harness(t, mode);
    const { summary, text: output } = await add({
      rows: [
        [
          '<time data-type="date" datetime="2026-12-16"></time>',
          'Janice **called back**; see [notes](/s/family/p/abc).',
        ],
      ],
    });
    assert.ok(summary, output);
    assert.deepEqual(
      [summary.table, summary.rowsAdded, summary.columns, summary.liveMerge],
      [1, 1, 2, mode === 'live'],
    );
    assert.equal(docmost.writes().length, mode === 'live' ? 0 : 1);

    const document = saved();
    assert.deepEqual(document?.content?.[0], contactLog().content?.[0]);
    const rows = rowsOf(document);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], contactLog().content?.[1]?.content?.[1]);
    assert.deepEqual(
      rows[2],
      row(
        { ...cell('tableCell', date('2026-12-16')), attrs: { colspan: 1, rowspan: 1, colwidth: null } },
        {
          ...cell(
            'tableCell',
            text('Janice '),
            text('called back', [{ type: 'bold' }]),
            text('; see '),
            text('notes', [{ type: 'link', attrs: { href: '/s/family/p/abc' } }]),
            text('.'),
          ),
          attrs: { colspan: 1, rowspan: 1, colwidth: null },
        },
      ),
    );
  });

  test(`[${mode}] adds several rows below the header row with operation prepend`, async (t) => {
    const { add, saved } = await harness(t, mode);
    const { summary, text: output } = await add({
      rows: [
        ['a', 'b'],
        ['c', ''],
      ],
      operation: 'prepend',
    });
    assert.ok(summary, output);
    const rows = rowsOf(saved());
    assert.deepEqual(
      rows.map((current) => current.content?.map((item) => item.content?.[0]?.content?.[0]?.text ?? '')),
      [
        ['Date', 'Note'],
        ['a', 'b'],
        ['c', ''],
        ['', 'Left a message.'],
      ],
    );
  });

  test(`[${mode}] writes @[Full Name] in a cell as a mention and refuses an unknown name`, async (t) => {
    const { add, saved } = await harness(t, mode);
    const { summary, text: output } = await add({ rows: [['@[Priya Sharma]', 'owner']] });
    assert.ok(summary, output);
    const mention = rowsOf(saved())[2]?.content?.[0]?.content?.[0]?.content?.[0];
    assert.equal(mention?.type, 'mention');
    assert.equal(mention?.attrs?.entityId, PRIYA.id);

    const unknown = await add({ rows: [['@[Nobody]', 'x']] });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /no member is named "Nobody"/);
    assert.equal(rowsOf(saved()).length, 3);
  });

  test(`[${mode}] scans each cell for mentions on its own, so backticks in one cell don't hide the next`, async (t) => {
    const { add, saved } = await harness(t, mode);
    const cells = (rowIndex: number) =>
      (rowsOf(saved())[rowIndex]?.content ?? []).map((item) =>
        (item.content?.[0]?.content ?? []).map((node) => (node.type === 'mention' ? node.attrs?.entityId : node)),
      );

    const { summary, text: output } = await add({
      rows: [
        ['```', '@[Priya Sharma]'],
        ['open `', '@[Priya Sharma] `closed'],
      ],
    });
    assert.ok(summary, output);
    assert.deepEqual(cells(2), [[text('```')], [PRIYA.id]]);
    assert.deepEqual(cells(3), [[text('open `')], [PRIYA.id, text(' `closed')]]);

    const unknown = await add({ rows: [['```', '@[Nobody]']] });
    assert.equal(unknown.isError, true, unknown.text);
    assert.match(unknown.text, /no member is named "Nobody"/);
    assert.equal(rowsOf(saved()).length, 4);

    const code = await add({ rows: [['`@[Nobody]`', '``a ` @[Nobody]``']] });
    assert.ok(code.summary, code.text);
    assert.deepEqual(cells(4), [[text('@[Nobody]', [{ type: 'code' }])], [text('a ` @[Nobody]', [{ type: 'code' }])]]);
  });

  test(`[${mode}] picks a table by number within a heading's section`, async (t) => {
    const twoTables = doc(
      heading('Calls'),
      table(row(cell('tableHeader', text('When'))), row(cell('tableCell', text('first')))),
      heading('Visits'),
      table(row(cell('tableHeader', text('When')))),
      table(row(cell('tableHeader', text('Who')))),
    );
    const { add, saved } = await harness(t, mode, twoTables);

    const ambiguous = await add({ rows: [['x']], heading: 'visits' });
    assert.equal(ambiguous.isError, true);
    assert.equal(
      ambiguous.text,
      'The page has 2 tables under "visits"; pass table (1 to 2) to choose one. Nothing changed.',
    );

    const { summary, text: output } = await add({ rows: [['Nadia']], heading: 'Visits', table: 2 });
    assert.ok(summary, output);
    assert.equal(summary.table, 2);
    assert.equal(rowsOf(saved(), 0).length, 2);
    assert.equal(rowsOf(saved(), 1).length, 1);
    assert.equal(rowsOf(saved(), 2).length, 2);
  });
}

test('refuses a wrong cell count, a missing table, merged cells, images and mixed arguments without changing the page', async (t) => {
  const merged = doc(
    table(
      row(cell('tableHeader', text('A')), cell('tableHeader', text('B'))),
      row({ ...cell('tableCell', text('wide')), attrs: { colspan: 2, rowspan: 1 } }),
    ),
  );
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', json: contactLog() }),
    makePage({ id: 'p2', json: doc(paragraph(text('No tables.'))) }),
    makePage({ id: 'p3', json: merged }),
  ]);
  const cases: [Record<string, unknown>, string | RegExp][] = [
    [
      { pageId: 'p1', rows: [['only one']] },
      'Row 1 has 1 cells, but table 1 has 2 columns (Date, Note). Nothing changed.',
    ],
    [{ pageId: 'p1', rows: [['a', 'b']], table: 3 }, 'There is no table 3; the page has 1. Nothing changed.'],
    [{ pageId: 'p1', rows: [['a', 'b']], heading: 'Nope' }, /^No heading matches "Nope"/],
    [{ pageId: 'p1', rows: [['![x](/x.png)', 'b']] }, /images/],
    [{ pageId: 'p2', rows: [['a']] }, 'The page has no table. Nothing changed.'],
    [{ pageId: 'p3', rows: [['a', 'b']] }, "Table 1 has merged cells, so rows can't be added to it. Nothing changed."],
    [
      { pageId: 'p1', rows: [['a', 'b']], markdown: 'x' },
      'Add rows in a separate update_page call without markdown, title or icon. Nothing changed.',
    ],
    [
      { pageId: 'p1', rows: [['a', 'b']], operation: 'replace' },
      'rows can only be added, with append or prepend, not replace. Nothing changed.',
    ],
    [{ pageId: 'p1', table: 1 }, 'table chooses the table that rows go into, so it needs rows. Nothing changed.'],
    [{ pageId: 'p1', rows: [['a', 'b']], addLabels: ['x'] }, /^Change labels in a separate update_page call/],
    [{ pageId: 'p1', rows: [['a', 'b']], expectedUpdatedAt: '2026-11-01T00:00:00.000Z' }, /^Page changed at /],
  ];
  for (const [args, message] of cases) {
    const result = await server.call('update_page', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    if (typeof message === 'string') {
      assert.equal(result.text, message);
    } else {
      assert.match(result.text, message);
    }
  }
  assert.equal(docmost.writes().length, 0);
  assert.deepEqual(docmost.page('p1')?.json, contactLog());
});

test('merges with an open editor that is typing elsewhere on the page', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', json: contactLog() })]);
  const editor = await openTestEditor(t, docmost, 'p1');
  await editor.typeParagraph('Typed while the row was added.');

  const result = await server.call('update_page', { pageId: 'p1', rows: [['x', 'y']] });
  assert.equal(result.isError, false, result.text);
  docmost.saveLive('p1');
  const saved = docmost.page('p1')?.json;
  assert.equal(rowsOf(saved).length, 3);
  assert.equal(saved?.content?.at(-1)?.content?.[0]?.text, 'Typed while the row was added.');
  assert.equal(docmost.writes().length, 0);
});

test('the saved page is read again after the live attempt, so a save made meanwhile is kept', async (t) => {
  const { docmost, add, saved } = await harness(t, 'saved');
  docmost.onRequest((request) => {
    const stored = docmost.page('p1');
    if (request.endpoint === '/auth/collab-token' && stored?.json) {
      stored.json = doc(...(stored.json.content ?? []), paragraph(text('Saved meanwhile.')));
    }
  });
  const { summary, text: output } = await add({ rows: [['x', 'y']] });
  assert.ok(summary, output);
  assert.equal(rowsOf(saved()).length, 3);
  assert.deepEqual(saved()?.content?.at(-1), paragraph(text('Saved meanwhile.')));
});

test('a save made during the live attempt is refused when expectedUpdatedAt is passed', async (t) => {
  const { docmost, add } = await harness(t, 'saved');
  const before = docmost.page('p1')?.updatedAt;
  const earlierTable = table(row(cell('tableHeader', text('Other')), cell('tableHeader', text('Table'))));
  docmost.onRequest((request) => {
    const stored = docmost.page('p1');
    if (request.endpoint === '/auth/collab-token' && stored?.json) {
      stored.json = doc(earlierTable, ...(stored.json.content ?? []));
      stored.updatedAt = '2026-11-25T10:05:00.000Z';
    }
  });
  const result = await add({ rows: [['x', 'y']], table: 1, expectedUpdatedAt: before });
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, /^Page changed at 2026-11-25T10:05:00\.000Z/);
  assert.equal(docmost.writes().length, 0);
  assert.deepEqual(docmost.page('p1')?.json, doc(earlierTable, ...(contactLog().content ?? [])));
});

test('an update Docmost accepts without saving is reported as an error', async (t) => {
  const { docmost, add, saved } = await harness(t, 'saved');
  docmost.dropContentUpdates();
  const result = await add({ rows: [['x', 'y']] });
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'Docmost accepted the update but did not save it: table 1 has 2 rows, not 3. Nothing changed.',
  );
  assert.deepEqual(saved(), contactLog());
});
