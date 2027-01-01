import assert from 'node:assert/strict';
import { test } from 'node:test';
import { doc, makePage, paragraph, text, type EditorNode } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const heading = (level: number, value: string): EditorNode => ({
  type: 'heading',
  attrs: { level },
  content: [text(value)],
});

const revision = (content: EditorNode) => ({
  id: 'h1',
  title: 'Blocks',
  content,
  createdAt: '2026-11-20T10:00:00.000Z',
  authorId: 'user-1',
});

const bodyOf = async (
  server: { call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }> },
  pageId = 'p1',
) => {
  const result = await server.call('get_page', { pageId, historyId: 'h1' });
  assert.equal(result.isError, false, result.text);
  const separator = '\n\n---\n\n';
  return result.text.slice(result.text.indexOf(separator) + separator.length);
};

const footnoteRef = (id: string, referenceNumber: string): EditorNode => ({
  type: 'footnoteReference',
  attrs: { 'data-id': id, referenceNumber },
});

const footnote = (id: string, dataId: string, value: string): EditorNode => ({
  type: 'footnote',
  attrs: { id, 'data-id': dataId },
  content: [paragraph(text(value))],
});

const tab = (label: string, ...panel: EditorNode[]): EditorNode => ({
  type: 'tab',
  content: [
    { type: 'tabLabel', content: [text(label)] },
    { type: 'tabPanel', content: panel },
  ],
});

test('get_page renders footnotes, tabs, synced blocks, link previews, list blocks and page mentions', async (t) => {
  const content = doc(
    paragraph(text('See '), footnoteRef('fn-a', '1'), text(' and '), footnoteRef('fn-b', '2'), text('.')),
    {
      type: 'bulletList',
      content: [{ type: 'listItem', content: [paragraph(text('Item '), footnoteRef('fn-c', '3'))] }],
    },
    {
      type: 'footnotes',
      content: [footnote('fn:1', 'fn-a', 'First note.'), footnote('fn:2', 'fn-b', 'Second note.')],
    },
    {
      type: 'callout',
      attrs: { type: 'info' },
      content: [{ type: 'tabs', content: [tab('One', paragraph(text('Alpha'))), tab('Two', paragraph(text('Beta')))] }],
    },
    {
      type: 'transclusionSource',
      attrs: { id: 'sync-1' },
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [paragraph(text('A'))] },
                { type: 'tableHeader', content: [paragraph(text('B'))] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [paragraph(text('1'))] },
                { type: 'tableCell', content: [paragraph(text('2'))] },
              ],
            },
          ],
        },
      ],
    },
    { type: 'transclusionReference', attrs: { sourcePageId: 'page-9', transclusionId: 'sync-9' } },
    { type: 'transclusionReference', attrs: {} },
    paragraph(
      text('See '),
      { type: 'linkMention', attrs: { url: 'https://docs.example', title: 'Docs' } },
      text(' and '),
      {
        type: 'mention',
        attrs: { label: 'Ada Lovelace', entityType: 'user', entityId: 'user-2', creatorId: 'user-1' },
      },
      text(' plus '),
      {
        type: 'mention',
        attrs: { label: 'Notes', entityType: 'page', entityId: 'p9', slugId: 'Sp9', anchorId: 'heading-1' },
      },
      text(' and '),
      { type: 'mention', attrs: { label: 'Bare', entityType: 'page', entityId: 'p8' } },
      text('.'),
    ),
    { type: 'linkCard', attrs: { url: 'https://example.test', title: 'Example' } },
    { type: 'itemsByLabel', attrs: { heading: 'Recent specs' } },
    { type: 'itemsByLabel', attrs: { heading: '' } },
    { type: 'recentlyUpdated', attrs: { limit: 5 } },
    paragraph(text('Orphan '), footnoteRef('missing', '4')),
    { type: 'footnotes', content: [footnote('fn:9', 'lonely', 'Unreferenced.')] },
  );
  const { server } = await startHarness(t, [makePage({ id: 'p1', json: content, history: [revision(content)] })]);

  assert.equal(
    await bodyOf(server),
    [
      'See [^1] and [^2].',
      '',
      '- Item [^3]',
      '',
      '[^1]: First note.',
      '[^2]: Second note.',
      '',
      ':::info',
      '#### One',
      '',
      'Alpha',
      '',
      '#### Two',
      '',
      'Beta',
      ':::',
      '',
      '<!-- synced-block sync-1 -->',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '[synced block from page page-9]',
      '',
      '[synced block]',
      '',
      'See [Docs](https://docs.example) and @[Ada Lovelace] plus [Notes](/p/Sp9#heading-1) and Bare.',
      '',
      '[Example](https://example.test)',
      '',
      'Recent specs',
      '',
      'Pages by label',
      '',
      '[recently updated pages]',
      '',
      'Orphan [^4]',
      '',
      '[^9]: Unreferenced.',
    ].join('\n'),
  );
});

test('replacing a section that holds a footnote is refused and the page stays unchanged', async (t) => {
  const content = doc(heading(2, 'Notes'), paragraph(text('See '), footnoteRef('fn-a', '1')), {
    type: 'footnotes',
    content: [footnote('fn:1', 'fn-a', 'First note.')],
  });
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', json: content })]);
  docmost.setCollabMode('notFound');

  const result = await server.call('update_page', {
    pageId: 'p1',
    heading: 'Notes',
    operation: 'replace',
    markdown: 'Gone.',
  });
  assert.equal(result.isError, true);
  assert.match(result.text, /content Markdown cannot carry \(footnoteReference, footnotes, footnote\)/);
  assert.equal(result.text.endsWith('Nothing changed.'), true);
  assert.deepEqual(docmost.page('p1')?.json, content);
  assert.deepEqual(docmost.writes(), []);
});
