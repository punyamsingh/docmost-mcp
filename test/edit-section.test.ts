import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { commentMark, doc, makePage, paragraph, text, type EditorNode, type FakeDocmost } from './fake-docmost.ts';
import { openTestEditor, startHarness } from './helpers.ts';

type Mode = 'live' | 'saved';

const MODES: Mode[] = ['live', 'saved'];

const heading = (level: number, value: string): EditorNode => ({
  type: 'heading',
  attrs: { level },
  content: [text(value)],
});

const guide = () =>
  doc(
    paragraph(text('Intro.')),
    heading(2, 'Setup'),
    paragraph(text('Install it.')),
    heading(3, 'From a clone'),
    paragraph(text('Clone it.')),
    heading(2, 'Usage'),
    paragraph(text('Use it.', [commentMark('comment-1')])),
  );

const harness = async (t: TestContext, mode: Mode, json: EditorNode = guide()) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', json })]);
  if (mode === 'saved') {
    docmost.setCollabMode('notFound');
  }
  const edit = async (args: Record<string, unknown>) => {
    const result = await server.call('update_page', { pageId: 'p1', ...args });
    docmost.saveLive('p1');
    return { ...result, summary: result.isError ? undefined : JSON.parse(result.text) };
  };
  return { docmost, server, edit, saved: () => docmost.page('p1')?.json };
};

const checkPath = (mode: Mode, docmost: FakeDocmost, summary: { liveMerge: boolean; updatedAt: string | null }) => {
  assert.equal(summary.liveMerge, mode === 'live');
  assert.equal(docmost.writes().length, mode === 'live' ? 0 : 1);
  assert.equal(summary.updatedAt === null, mode === 'live');
};

for (const mode of MODES) {
  test(`[${mode}] replace swaps a section's content, subsections included, and keeps the rest`, async (t) => {
    const { docmost, edit, saved } = await harness(
      t,
      mode,
      doc(
        paragraph(text('Intro.')),
        heading(2, 'Setup'),
        paragraph(text('Install it.')),
        heading(3, 'From a clone'),
        paragraph(text('Clone it.')),
        heading(2, 'Usage'),
        paragraph(text('Use it.')),
      ),
    );
    const { summary, text: output } = await edit({
      heading: '## setup',
      operation: 'replace',
      markdown: 'New **setup** steps.\n\n- one\n- [two](https://two.test)',
    });
    assert.ok(summary, output);
    checkPath(mode, docmost, summary);
    assert.deepEqual(
      [summary.section, summary.blocksRemoved, summary.blocksAdded, summary.commentHighlightsRemoved],
      ['Setup', 3, 2, 0],
    );
    assert.deepEqual(
      saved(),
      doc(
        paragraph(text('Intro.')),
        heading(2, 'Setup'),
        paragraph(text('New '), text('setup', [{ type: 'bold' }]), text(' steps.')),
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [paragraph(text('one'))] },
            {
              type: 'listItem',
              content: [paragraph(text('two', [{ type: 'link', attrs: { href: 'https://two.test' } }]))],
            },
          ],
        },
        heading(2, 'Usage'),
        paragraph(text('Use it.')),
      ),
    );
  });

  test(`[${mode}] append adds after the subsections, prepend right under the heading`, async (t) => {
    const { edit, saved } = await harness(t, mode);
    assert.equal((await edit({ heading: 'Setup', operation: 'append', markdown: 'Last.' })).isError, false);
    assert.equal((await edit({ heading: 'Setup', operation: 'prepend', markdown: 'First.' })).isError, false);
    assert.deepEqual(
      saved(),
      doc(
        paragraph(text('Intro.')),
        heading(2, 'Setup'),
        paragraph(text('First.')),
        paragraph(text('Install it.')),
        heading(3, 'From a clone'),
        paragraph(text('Clone it.')),
        paragraph(text('Last.')),
        heading(2, 'Usage'),
        paragraph(text('Use it.', [commentMark('comment-1')])),
      ),
    );
  });

  test(`[${mode}] delete removes the heading with its content`, async (t) => {
    const { edit, saved } = await harness(t, mode);
    const { summary } = await edit({ heading: 'from a clone', operation: 'delete' });
    assert.deepEqual([summary?.blocksRemoved, summary?.blocksAdded], [2, 0]);
    assert.deepEqual(
      saved(),
      doc(
        paragraph(text('Intro.')),
        heading(2, 'Setup'),
        paragraph(text('Install it.')),
        heading(2, 'Usage'),
        paragraph(text('Use it.', [commentMark('comment-1')])),
      ),
    );
  });

  test(`[${mode}] Markdown blocks and inline formatting become Docmost's editor nodes`, async (t) => {
    const { edit, saved } = await harness(t, mode, doc(heading(2, 'Notes')));
    const markdown = [
      '### Steps',
      '',
      '3. first',
      '4. second',
      '   - nested',
      '',
      '- [x] done',
      '- [ ] todo',
      '',
      '```ts',
      'const a = 1;',
      '```',
      '',
      '> quoted _text_',
      '',
      '---',
      '',
      'Line one  ',
      'line ~~two~~ `code` and <https://a.test>, snake_case \\*kept\\*',
    ].join('\n');
    const result = await edit({ heading: 'Notes', operation: 'append', markdown });
    assert.equal(result.isError, false, result.text);
    const item = (...content: EditorNode[]): EditorNode => ({ type: 'listItem', content });
    assert.deepEqual(
      saved(),
      doc(
        heading(2, 'Notes'),
        heading(3, 'Steps'),
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            item(paragraph(text('first'))),
            item(paragraph(text('second')), { type: 'bulletList', content: [item(paragraph(text('nested')))] }),
          ],
        },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('done'))] },
            { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('todo'))] },
          ],
        },
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1;')] },
        { type: 'blockquote', content: [paragraph(text('quoted '), text('text', [{ type: 'italic' }]))] },
        { type: 'horizontalRule' },
        paragraph(
          text('Line one'),
          { type: 'hardBreak' },
          text('line '),
          text('two', [{ type: 'strike' }]),
          text(' '),
          text('code', [{ type: 'code' }]),
          text(' and '),
          text('https://a.test', [{ type: 'link', attrs: { href: 'https://a.test' } }]),
          text(', snake_case *kept*'),
        ),
      ),
    );
  });
}

test('lines that start with dates are written, and an impossible date or HTML after a date is refused', async (t) => {
  const { edit, saved } = await harness(t, 'saved', doc(heading(2, 'Notes')));
  const result = await edit({
    heading: 'Notes',
    operation: 'append',
    markdown:
      '<time data-type="date" datetime="2026-12-16"></time> call\n<time data-type="date" datetime="2026-12-17"></time><time data-type="date" datetime="2026-12-18"></time>',
  });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(
    saved(),
    doc(
      heading(2, 'Notes'),
      paragraph(
        { type: 'date', attrs: { date: '2026-12-16' } },
        text(' call '),
        { type: 'date', attrs: { date: '2026-12-17' } },
        { type: 'date', attrs: { date: '2026-12-18' } },
      ),
    ),
  );
  for (const markdown of [
    '<time data-type="date" datetime="2026-02-30"></time>',
    '<time data-type="date" datetime="2026-12-16"></time> <b>x</b>',
  ]) {
    const refused = await edit({ heading: 'Notes', operation: 'append', markdown });
    assert.match(refused.text, /can't write HTML/, markdown);
  }
});

test('typing someone has not saved yet survives a section replace', async (t) => {
  const { docmost, edit } = await harness(t, 'live');
  const editor = await openTestEditor(t, docmost, 'p1');
  await editor.typeParagraph('Typed but not saved.');
  await editor.typeInto(0, 0, 'Note: ');

  const { summary } = await edit({ heading: 'Setup', operation: 'replace', markdown: 'Run it.' });
  assert.equal(summary?.liveMerge, true);
  assert.deepEqual(
    docmost.page('p1')?.json,
    doc(
      paragraph(text('Note: Intro.')),
      heading(2, 'Setup'),
      paragraph(text('Run it.')),
      heading(2, 'Usage'),
      paragraph(text('Use it.', [commentMark('comment-1')])),
      paragraph(text('Typed but not saved.')),
    ),
  );
});

test('a missing or repeated heading is refused with the headings listed, and nothing is written', async (t) => {
  const { docmost, edit } = await harness(
    t,
    'saved',
    doc(heading(2, 'Setup'), paragraph(text('a')), heading(2, 'Setup'), paragraph(text('b'))),
  );
  const missing = await edit({ heading: 'Install', operation: 'delete' });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, `No heading matches "Install". Nothing changed. The page's headings: ## Setup; ## Setup.`);
  const repeated = await edit({ heading: 'setup', operation: 'delete' });
  assert.equal(repeated.isError, true);
  assert.match(repeated.text, /^"setup" matches 2 headings, so the section is ambiguous/);
  assert.deepEqual(docmost.writes(), []);
});

test('unsupported Markdown, a stale read and mismatched arguments are refused before anything changes', async (t) => {
  const { docmost, edit } = await harness(t, 'saved');
  for (const [markdown, construct] of [
    ['| a | b |\n| --- | --- |\n| 1 | 2 |', 'tables'],
    ['See ![chart](chart.png)', 'images'],
    [':::info\nNote\n:::', 'callouts'],
    ['<details>x</details>', 'HTML'],
  ] as const) {
    const result = await edit({ heading: 'Setup', operation: 'replace', markdown });
    assert.equal(result.isError, true, construct);
    assert.equal(
      result.text,
      `Refused: a section edit can't write ${construct}; use replace_page_text, or update_page without heading, for that content. Nothing changed.`,
    );
  }
  const stale = await edit({
    heading: 'Setup',
    operation: 'append',
    markdown: 'x',
    expectedUpdatedAt: '2026-11-01T00:00:00.000Z',
  });
  assert.match(stale.text, /^Page changed at /);
  const deleteWithMarkdown = await edit({ heading: 'Setup', operation: 'delete', markdown: 'x' });
  assert.equal(deleteWithMarkdown.text, 'delete takes no markdown. Nothing changed.');
  const replaceWithout = await edit({ heading: 'Setup', operation: 'replace' });
  assert.equal(replaceWithout.text, 'replace under a heading needs markdown. Nothing changed.');
  assert.deepEqual(docmost.writes(), []);
});

test('delete needs a heading, and a section edit with a title or icon is refused before anything changes', async (t) => {
  const { docmost, edit } = await harness(t, 'saved');
  const deleteWithout = await edit({ operation: 'delete' });
  assert.equal(deleteWithout.text, 'delete removes one section, so it needs heading. Nothing changed.');

  for (const rename of [{ title: 'Guide' }, { icon: '📘' }]) {
    const result = await edit({ heading: 'Usage', operation: 'append', markdown: 'More.', ...rename });
    assert.equal(
      result.text,
      'Change the title or icon in a separate update_page call without heading. Nothing changed.',
    );
  }
  assert.deepEqual(docmost.writes(), []);
  assert.equal(docmost.page('p1')?.title, 'Page p1');
});

for (const mode of MODES) {
  test(`[${mode}] a section edit keeps comment threads but is refused when it would delete an unsupported block`, async (t) => {
    const { edit } = await harness(t, mode, guide());
    const { summary } = await edit({ heading: 'Usage', operation: 'replace', markdown: 'Fresh.' });
    assert.equal(summary.commentHighlightsRemoved, 1);

    const diagram = doc(
      heading(2, 'Diagrams'),
      { type: 'drawio', attrs: { src: '/files/flow.drawio.svg' } },
      heading(2, 'After'),
      paragraph(text('Kept.')),
    );
    const guarded = await harness(t, mode, diagram);
    const removed = await guarded.edit({ heading: 'Diagrams', operation: 'delete' });
    assert.equal(removed.isError, true);
    assert.match(removed.text, /content Markdown cannot carry \(drawio\)/);
    assert.deepEqual(guarded.saved(), diagram);
    assert.deepEqual(guarded.docmost.writes(), []);
  });
}
