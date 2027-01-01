import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { doc, makePage, paragraph, text, type EditorNode } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const { markdownToBlocks } = createRequire(import.meta.url)(
  '../build/docmost.js',
) as typeof import('../src/docmost.ts');

const inlineOf = (markdown: string): EditorNode[] => markdownToBlocks(markdown)[0]?.content ?? [];

const hrefsIn = (node: EditorNode | null | undefined): unknown[] =>
  node === null || node === undefined
    ? []
    : [
        ...(node.marks ?? []).filter((mark) => mark.type === 'link').map((mark) => mark.attrs?.href),
        ...(node.content ?? []).flatMap(hrefsIn),
      ];

test('a link to a web address, a mail address, a phone number or a path is made a link', () => {
  const targets = [
    'https://example.com/a?b=c#d',
    'http://example.com',
    'HTTPS://EXAMPLE.COM',
    'mailto:ada@example.com',
    'tel:+15551234567',
    '/p/page-slug-abc123',
    '#section',
    './notes.md',
    'notes/2026:plan',
    '?tab=a:b',
    '//cdn.example.com/x.png',
  ];
  for (const target of targets) {
    assert.deepEqual(
      inlineOf(`see [the page](${target}) now`),
      [
        { type: 'text', text: 'see ' },
        { type: 'text', text: 'the page', marks: [{ type: 'link', attrs: { href: target } }] },
        { type: 'text', text: ' now' },
      ],
      target,
    );
  }
});

test('a link with any other scheme stays the text that was written', () => {
  const targets = [
    'javascript:alert`1`',
    'JavaScript:alert%281%29',
    'javascript://example.com/%0Aalert%281%29',
    '\u0001javascript:alert`1`',
    'java\u0000script:alert`1`',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'vbscript:msgbox',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'blob:https://example.com/1',
    'x-custom+app.v1:open',
  ];
  for (const target of targets) {
    const written = `see [the page](${target}) now`;
    assert.deepEqual(inlineOf(written), [{ type: 'text', text: written }], JSON.stringify(target));
  }
  // The label is kept as written too, and a safe link beside it is still a link.
  assert.deepEqual(inlineOf('[*a* `b`](javascript:x) and [c](https://example.com)'), [
    { type: 'text', text: '[*a* `b`](javascript:x) and ' },
    { type: 'text', text: 'c', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
  ]);
  assert.deepEqual(inlineOf('**[a](data:text/html,x)**'), [
    { type: 'text', text: '[a](data:text/html,x)', marks: [{ type: 'bold' }] },
  ]);
});

test('an autolink is made only for a web or mail address', () => {
  assert.deepEqual(inlineOf('at <https://example.com> or <mailto:ada@example.com>'), [
    { type: 'text', text: 'at ' },
    { type: 'text', text: 'https://example.com', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
    { type: 'text', text: ' or ' },
    {
      type: 'text',
      text: 'mailto:ada@example.com',
      marks: [{ type: 'link', attrs: { href: 'mailto:ada@example.com' } }],
    },
  ]);
  assert.deepEqual(inlineOf('at <javascript:alert(1)> or <data:text/html,x>'), [
    { type: 'text', text: 'at <javascript:alert(1)> or <data:text/html,x>' },
  ]);
});

test('a section edit writes no link for a javascript: target', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({
      id: 'p1',
      json: doc({ type: 'heading', attrs: { level: 2 }, content: [text('Setup')] }, paragraph(text('Install it.'))),
    }),
  ]);
  docmost.setCollabMode('notFound');

  const result = await server.call('update_page', {
    pageId: 'p1',
    heading: 'Setup',
    markdown: 'Run [the installer](javascript:alert`1`) or read [the guide](https://example.com/guide).',
  });

  assert.equal(result.isError, false, result.text);
  const saved = docmost.page('p1')?.json;
  assert.deepEqual(hrefsIn(saved), ['https://example.com/guide']);
  assert.deepEqual(saved?.content?.[1]?.content?.[0], {
    type: 'text',
    text: 'Run [the installer](javascript:alert`1`) or read ',
  });
});
