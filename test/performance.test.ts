import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { MAX_EDIT_DEPTH, unifiedDiff } from '../src/diff.ts';
import { ACCOUNT, doc, makePage, paragraph, text, type EditorNode } from './fake-docmost.ts';
import { readPageResult, startHarness } from './helpers.ts';

const { applyMentionSyntax, commentContent, headingLine, markdownToBlocks, restoreTableHeaders } = createRequire(
  import.meta.url,
)('../build/docmost.js') as typeof import('../src/docmost.ts');

// Each input below took from several seconds to minutes at this size before its scan was made linear. They now take
// a fraction of a second, so the bound leaves room for a slow machine and still fails if a scan goes quadratic again.
const SIZE = 80_000;
const LIMIT_MS = 2000;

// The time is checked when `run` throws too: a refusal that comes late is as slow as an answer that does.
const timed = <Result>(run: () => Result): Result => {
  const started = performance.now();
  try {
    return run();
  } finally {
    const elapsed = performance.now() - started;
    assert.ok(elapsed < LIMIT_MS, `took ${Math.round(elapsed)} ms, the limit is ${LIMIT_MS} ms`);
  }
};

const plainParagraph = (value: string): EditorNode[] => [
  { type: 'paragraph', content: [{ type: 'text', text: value }] },
];

const PRIYA = { id: 'user-2', name: 'Priya Sharma' };
const members = new Map([['priya sharma', PRIYA]]);

test('a heading line with a long run of spaces inside is read in one pass', () => {
  const spaced = `x${' '.repeat(SIZE)}x`;

  assert.deepEqual(
    timed(() => headingLine(`# ${spaced}`)),
    { level: 1, text: spaced },
  );
  assert.deepEqual(
    timed(() => markdownToBlocks(`## ${spaced} ##`)),
    [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: spaced }] }],
  );
  assert.deepEqual(
    timed(() => headingLine(`# ${'a #'.repeat(SIZE)}b`)),
    { level: 1, text: `${'a #'.repeat(SIZE)}b` },
  );
  // A lone carriage return keeps the line from being a heading, as before.
  assert.equal(
    timed(() => headingLine(`# ${' '.repeat(SIZE)}${'x'.repeat(SIZE)}\r`)),
    undefined,
  );
});

test('a closing run of # is left out of a heading only when a space comes before it', () => {
  assert.deepEqual(headingLine('# Title'), { level: 1, text: 'Title' });
  assert.deepEqual(headingLine('   ###   Title   ###   '), { level: 3, text: 'Title' });
  assert.deepEqual(headingLine('# C#'), { level: 1, text: 'C#' });
  assert.deepEqual(headingLine('# ##'), { level: 1, text: '##' });
  assert.deepEqual(headingLine('# a ## ##'), { level: 1, text: 'a ##' });
  assert.deepEqual(headingLine('######'), { level: 6, text: '' });
  assert.deepEqual(headingLine('## \t'), { level: 2, text: '' });
  assert.equal(headingLine('#######'), undefined);
  assert.equal(headingLine('#Title'), undefined);
  assert.equal(headingLine('    # Title'), undefined);
});

test('a fence line with a long info string and a stray backtick is read in one pass', () => {
  const line = `\`\`\`${'a'.repeat(SIZE)}\``;

  assert.deepEqual(
    timed(() => markdownToBlocks(line)),
    plainParagraph(line),
  );
  assert.deepEqual(markdownToBlocks('```js\nlet a;\n```'), [
    { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'let a;' }] },
  ]);
});

test('a line that is nearly a table divider is read in one pass', () => {
  for (const divider of [`${' '.repeat(SIZE)}-x`, `-${'| -'.repeat(SIZE)}x`, `:-${' '.repeat(SIZE)}x`]) {
    assert.deepEqual(
      timed(() => markdownToBlocks(`a|b\n${divider}`)),
      plainParagraph(`a|b ${divider.trim()}`),
    );
  }
  for (const divider of ['-|-', '| --- | :-: |', `${' '.repeat(SIZE)}|-|-|${' '.repeat(SIZE)}`]) {
    assert.throws(() => timed(() => markdownToBlocks(`a|b\n${divider}`)), /can't write tables/);
  }
});

test('a list line with a long run of spaces and a stray carriage return is read in one pass', () => {
  const line = `- ${' '.repeat(SIZE)}\r`;

  assert.deepEqual(
    timed(() => markdownToBlocks(line)),
    plainParagraph('-'),
  );
});

test('the empty header rows of many small tables are restored in one pass', () => {
  const restored = timed(() => restoreTableHeaders('| |\n|-|\n|a|\n\n'.repeat(SIZE)));

  assert.equal(restored, '|a|\n|-|\n\n'.repeat(SIZE));
});

test('emphasis that is never closed is looked for once and stays text', () => {
  for (const opener of ['*a ', '**a ', '_a ', '__a ', '~~a ']) {
    const markdown = opener.repeat(SIZE);

    assert.deepEqual(
      timed(() => markdownToBlocks(markdown)),
      plainParagraph(markdown.trim()),
    );
  }
  // A delimiter that found no closer does not stop another one from closing.
  assert.deepEqual(markdownToBlocks('*a **b** _c'), [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: '*a ' },
        { type: 'text', text: 'b', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' _c' },
      ],
    },
  ]);
});

test('blank lines in a list are read once', () => {
  const item = (...values: string[]): EditorNode => ({
    type: 'listItem',
    content: values.map((value) => ({ type: 'paragraph', content: [{ type: 'text', text: value }] })),
  });

  assert.deepEqual(
    timed(() => markdownToBlocks(`- a${'\n'.repeat(SIZE)}  b`)),
    [{ type: 'bulletList', content: [item('a', 'b')] }],
  );
  assert.deepEqual(
    timed(() => markdownToBlocks(`- a${'\n'.repeat(SIZE)}b`)),
    [{ type: 'bulletList', content: [item('a')] }, ...plainParagraph('b')],
  );
  const separate = timed(() => markdownToBlocks('- a\n\n'.repeat(SIZE)));
  assert.equal(separate.length, SIZE);
  assert.deepEqual(separate.at(-1), { type: 'bulletList', content: [item('a')] });
});

test('brackets that nothing closes are paired once and stay text', () => {
  for (const markdown of ['['.repeat(SIZE), `${'[a'.repeat(SIZE)}${']'.repeat(SIZE)}`, '@['.repeat(SIZE)]) {
    assert.deepEqual(
      timed(() => markdownToBlocks(markdown, { members })),
      plainParagraph(markdown),
    );
  }
  const linked = timed(() =>
    markdownToBlocks(`${'['.repeat(SIZE)}[a](https://example.com) @[Priya Sharma]`, { members }),
  );
  assert.deepEqual(
    linked[0]?.content?.slice(1).map((node) => [node.type, node.text ?? node.attrs?.label]),
    [
      ['text', 'a'],
      ['text', ' '],
      ['mention', 'Priya Sharma'],
    ],
  );
});

test('nested @[ labels are not each read to their end', () => {
  const nested = `${'@[\n'.repeat(SIZE)}${']'.repeat(SIZE)}`;

  const [block] = timed(() => markdownToBlocks(`@[Priya Sharma] ${nested} @[ priya\nSHARMA ]`, { members }));

  assert.deepEqual(
    block?.content?.map((node) => [node.type, node.text ?? node.attrs?.label]),
    [
      ['mention', 'Priya Sharma'],
      ['text', ` ${'@[ '.repeat(SIZE)}${']'.repeat(SIZE)} `],
      ['mention', 'Priya Sharma'],
    ],
  );
});

test('an @[ that nothing closes is passed over once in a comment', () => {
  const unclosed = '@['.repeat(SIZE);

  assert.deepEqual(
    timed(() => commentContent(unclosed, members)),
    { type: 'doc', content: plainParagraph(unclosed) },
  );
  const content = timed(() => commentContent(`${unclosed}\n${unclosed} @[a[b] @[Priya Sharma] @[]`, members));
  assert.deepEqual(
    content.content?.[0]?.content?.map((node) => node.type),
    ['text', 'hardBreak', 'text', 'mention', 'text'],
  );
  assert.equal(content.content?.[0]?.content?.at(-1)?.text, ' @[]');
});

test('backtick runs that close nothing are listed once and stay text', () => {
  let descending = '';
  for (let length = 800; length >= 1; length -= 1) {
    descending += `${'`'.repeat(length)}a`;
  }
  const escaped = '\\``a'.repeat(SIZE);

  assert.deepEqual(
    timed(() => markdownToBlocks(descending)),
    plainParagraph(descending),
  );
  assert.deepEqual(
    timed(() => markdownToBlocks(escaped)),
    plainParagraph('``a'.repeat(SIZE)),
  );
  assert.deepEqual(markdownToBlocks('`` a ` b `` ` c'), [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'a ` b', marks: [{ type: 'code' }] },
        { type: 'text', text: ' ` c' },
      ],
    },
  ]);
});

test('a paragraph of many lines is joined without copying it for every line', () => {
  assert.deepEqual(
    timed(() => markdownToBlocks('a\n'.repeat(SIZE))),
    plainParagraph('a '.repeat(SIZE).trim()),
  );
  assert.deepEqual(markdownToBlocks('one  \ntwo \nthree\\\nfour'), [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'one' },
        { type: 'hardBreak' },
        { type: 'text', text: 'two three' },
        { type: 'hardBreak' },
        { type: 'text', text: 'four' },
      ],
    },
  ]);
});

test('quotes and lists nest to a fixed depth, and deeper markers are text', () => {
  const depthOf = (blocks: EditorNode[], type: string): { depth: number; innermost: EditorNode[] } => {
    let depth = 0;
    let current = blocks;
    for (;;) {
      const container = current.find((block) => block.type === type);
      if (container === undefined) {
        return { depth, innermost: current };
      }
      depth += 1;
      current = type === 'blockquote' ? (container.content ?? []) : (container.content?.[0]?.content ?? []);
    }
  };

  const quotes = depthOf(
    timed(() => markdownToBlocks(`${'>'.repeat(SIZE)}x`)),
    'blockquote',
  );
  assert.equal(quotes.depth, 100);
  assert.deepEqual(quotes.innermost, plainParagraph(`${'>'.repeat(SIZE - 100)}x`));

  const lists = depthOf(
    timed(() => markdownToBlocks(`${'- '.repeat(SIZE)}x`)),
    'bulletList',
  );
  assert.equal(lists.depth, 100);
  assert.deepEqual(lists.innermost.at(-1), plainParagraph(`${'- '.repeat(SIZE - 100)}x`)[0]);

  assert.equal(depthOf(markdownToBlocks(`${'> '.repeat(40)}x`), 'blockquote').depth, 40);
});

test('links and emphasis nest to a fixed depth, and deeper markers are text', () => {
  const [linked] = timed(() => markdownToBlocks(`${'['.repeat(SIZE)}a${'](u)'.repeat(SIZE)}`));
  assert.equal(linked?.content?.length, 1);
  assert.equal(linked?.content?.[0]?.text, `${'['.repeat(SIZE - 100)}a${'](u)'.repeat(SIZE - 100)}`);
  assert.deepEqual(
    linked?.content?.[0]?.marks,
    Array.from({ length: 100 }, () => ({ type: 'link', attrs: { href: 'u' } })),
  );

  // Each label opens emphasis that nothing closes: the search for its closer is not made again in every label.
  const opened = timed(() => markdownToBlocks(`${'[ *a '.repeat(5000)}x${'](u)'.repeat(5000)}`));
  assert.equal(opened.length, 1);

  assert.deepEqual(markdownToBlocks('[**[_a_](/inner)**](/outer)'), [
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: 'a',
          marks: [
            { type: 'link', attrs: { href: '/outer' } },
            { type: 'bold' },
            { type: 'link', attrs: { href: '/inner' } },
            { type: 'italic' },
          ],
        },
      ],
    },
  ]);
});

test('mentions the export prints out of step with the document are marked in one pass', () => {
  const stored = (index: number): EditorNode => ({
    type: 'mention',
    attrs: { id: `mention-${index}`, label: PRIYA.name, entityType: 'user', entityId: PRIYA.id },
  });
  const content = Array.from({ length: SIZE }, (_, index) => [stored(index), text(' ')]).flat();
  // The name typed as text after the mentions leaves the export one "@Priya Sharma" ahead of the document.
  const exported = `${'@Priya Sharma '.repeat(SIZE)}@Priya Sharma.x`;

  const marked = timed(() => applyMentionSyntax(exported, doc({ type: 'paragraph', content })));

  assert.equal(marked, `${'@[Priya Sharma] '.repeat(SIZE)}@Priya Sharma.x`);
});

test('a diff between two large texts with nothing in common stays within the edit limit', () => {
  const lines = (prefix: string) => Array.from({ length: 4000 }, (_, index) => `${prefix} ${index}`).join('\n');
  const heldBefore = process.memoryUsage().arrayBuffers;

  const result = timed(() => unifiedDiff(lines('old'), lines('new'), { context: 3, maxLines: 20_000 }));

  // The search used to keep about 400 MB of frontiers for this input.
  assert.ok(process.memoryUsage().arrayBuffers - heldBefore < 64 * 1024 * 1024);
  assert.equal(result.added, 4000);
  assert.equal(result.removed, 4000);
  assert.equal(result.truncated, false);
  const body = result.diff.split('\n').slice(3);
  assert.deepEqual(
    body.slice(0, 4000),
    lines('old')
      .split('\n')
      .map((line) => `-${line}`),
  );
  assert.deepEqual(
    body.slice(4000),
    lines('new')
      .split('\n')
      .map((line) => `+${line}`),
  );
  assert.ok(MAX_EDIT_DEPTH < 4000);
});

test('get_page reads a page of crafted lines that holds a mention without stalling', async (t) => {
  const crafted = [
    'Ask @Priya Sharma.',
    `# x${' '.repeat(SIZE)}x`,
    `\`\`\`${'a'.repeat(SIZE)}\``,
    `- ${' '.repeat(SIZE)}\rx`,
    `${'- '.repeat(SIZE)}x`,
    '`a '.repeat(SIZE),
    '| |\n|-|\n|a|\n'.repeat(SIZE / 2),
  ].join('\n\n');
  const stored: EditorNode = {
    type: 'mention',
    attrs: { id: 'mention-1', label: PRIYA.name, entityType: 'user', entityId: PRIYA.id, creatorId: ACCOUNT.id },
  };
  const { server } = await startHarness(
    t,
    [makePage({ id: 'p1', markdown: crafted, json: doc(paragraph(text('Ask '), stored, text('.'))) })],
    { members: [PRIYA] },
  );

  for (const options of [{}, { outline: true }, { section: 'missing' }]) {
    const started = performance.now();
    const result = await server.call('get_page', { pageId: 'p1', ...options });
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 5 * LIMIT_MS, `get_page took ${Math.round(elapsed)} ms with ${JSON.stringify(options)}`);
    if ('section' in options) {
      assert.match(result.text, /No heading matches "missing"/);
    } else {
      assert.equal(result.isError, false, result.text);
    }
    if (Object.keys(options).length === 0) {
      assert.ok(readPageResult(result.text).body.startsWith('Ask @[Priya Sharma].\n\n# x'));
    }
  }
});

test('a mention label of backslashes is matched in the export without trying every split', () => {
  // An export writes each backslash twice. A pattern that took one or two for each needed seconds at 26 of them.
  const label = `${'\\'.repeat(2000)}x`;
  const stored: EditorNode = {
    type: 'mention',
    attrs: { id: 'mention-1', label, entityType: 'user', entityId: 'user-9', creatorId: ACCOUNT.id },
  };
  const root = doc(paragraph(text('See '), stored, text(' and more.')));

  const nearMiss = `See @${'\\'.repeat(3999)}y and more.`;
  assert.equal(
    timed(() => applyMentionSyntax(nearMiss, root)),
    nearMiss,
  );

  const exported = `See @${'\\'.repeat(4000)}x and more.`;
  assert.equal(
    timed(() => applyMentionSyntax(exported, root)),
    `See @[${label}] and more.`,
  );
  const named = doc(paragraph(text('See '), { ...stored, attrs: { ...stored.attrs, label: 'a\\.b' } }, text('.')));
  assert.equal(applyMentionSyntax('See @a\\\\\\.b.', named), 'See @[a\\.b].');
});

test('an @[ before a link is passed over once, however many stand before it', () => {
  const nearMiss = `${'@['.repeat(SIZE)}](https://example.test)`;

  assert.deepEqual(
    timed(() => commentContent(nearMiss, members)),
    { type: 'doc', content: plainParagraph(nearMiss) },
  );
  const content = timed(() => commentContent(`${nearMiss} @[Priya Sharma] \\@[Priya Sharma]`, members));
  assert.deepEqual(
    content.content?.[0]?.content?.map((node) => node.type),
    ['text', 'mention', 'text'],
  );
});

test('link addresses that nothing closes are passed over once when mentions are marked', () => {
  const unclosed = `${']('.repeat(SIZE)} `;
  const stored: EditorNode = {
    type: 'mention',
    attrs: { id: 'mention-1', label: PRIYA.name, entityType: 'user', entityId: PRIYA.id },
  };

  for (const content of [
    [text(unclosed), stored],
    [text(unclosed), stored, stored],
  ]) {
    const marked = timed(() => applyMentionSyntax(`${unclosed}@Priya Sharma`, doc({ type: 'paragraph', content })));
    assert.equal(marked, `${unclosed}@[Priya Sharma]`);
  }
});
