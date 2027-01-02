import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { doc, makeComment, makePage, paragraph, text, type EditorNode, type FakeDocmost } from './fake-docmost.ts';
import { readPageResult, startHarness } from './helpers.ts';

const page = (id = 'p1') =>
  makePage({
    id,
    markdown: 'Intro line.\n\nThe launch is on Monday.',
    json: doc(paragraph(text('Intro line.')), paragraph(text('The launch is on Monday.'))),
  });

const summaryOf = (result: { isError: boolean; text: string }) => {
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text);
};

// Each call below took several seconds before the loop behind it was made to read its input once. They now take a
// fraction of a second, so the bound leaves room for a slow machine and still fails if a loop goes quadratic again.
const LIMIT_MS = 3000;

const clocked = async <Result>(run: () => Promise<Result>) => {
  const started = performance.now();
  const result = await run();
  return { result, elapsed: performance.now() - started };
};

const timed = async <Result>(run: () => Promise<Result>): Promise<Result> => {
  const { result, elapsed } = await clocked(run);
  assert.ok(elapsed < LIMIT_MS, `took ${Math.round(elapsed)} ms, the limit is ${LIMIT_MS} ms`);
  return result;
};

// Changes a page's live document as a member with edit rights can, through a collaboration client of their own.
const editLiveDocument = async (
  t: TestContext,
  docmost: FakeDocmost,
  pageId: string,
  change: (fragment: Y.XmlFragment) => void,
) => {
  const ydoc = new Y.Doc();
  const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
    const instance: HocuspocusProvider = new HocuspocusProvider({
      url: `${docmost.url.replace(/^http/, 'ws')}/collab`,
      name: `page.${pageId}`,
      document: ydoc,
      token: docmost.issueCollabToken(),
      onSynced: ({ state }) => {
        if (state) {
          resolve(instance);
        }
      },
      onAuthenticationFailed: ({ reason }) => reject(new Error(reason)),
    });
  });
  t.after(() => provider.destroy());
  ydoc.transact(() => change(ydoc.getXmlFragment('default')));
  while (provider.unsyncedChanges > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// Appends a paragraph that sits `depth` elements deep, inside quotes in quotes.
const appendNested = (fragment: Y.XmlFragment, depth: number, words: string) => {
  let parent: Y.XmlFragment | Y.XmlElement = fragment;
  for (let level = 1; level < depth; level += 1) {
    const quote = new Y.XmlElement('blockquote');
    parent.insert(parent.length, [quote]);
    parent = quote;
  }
  const block = new Y.XmlElement('paragraph');
  parent.insert(parent.length, [block]);
  const run = new Y.XmlText();
  block.insert(0, [run]);
  run.insert(0, words);
};

// Appends a paragraph whose one text is cut into `count` pieces, each holding `words` under the marks `marksOf` gives.
const appendPieces = (
  fragment: Y.XmlFragment,
  count: number,
  words: string,
  marksOf: (index: number) => Record<string, unknown>,
) => {
  const block = new Y.XmlElement('paragraph');
  fragment.insert(fragment.length, [block]);
  const run = new Y.XmlText();
  block.insert(0, [run]);
  run.applyDelta(Array.from({ length: count }, (_, index) => ({ insert: words, attributes: marksOf(index) })));
};

// The deepest page Markdown written through this server makes: a list in a list 100 times, which is 201 elements.
const nestedList = (levels: number, words: string): EditorNode => {
  let block = paragraph(text(words));
  for (let level = 0; level < levels; level += 1) {
    block = { type: 'bulletList', content: [{ type: 'listItem', content: [block] }] };
  }
  return block;
};

const websocketFrame = (opcode: number, payload: Uint8Array) =>
  Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);

const BINARY = 2;
const TEXT = 1;

// Answers the websocket upgrade as a collaboration server would, then sends each connection the next of `frames`.
const startHostileCollab = async (t: TestContext, frames: Buffer[]) => {
  const sockets = new Set<Duplex>();
  let connections = 0;
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.write(frames[connections % frames.length] ?? Buffer.alloc(0));
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('No TCP port for the hostile collaboration server.');
  }
  return { url: `ws://127.0.0.1:${address.port}/collab`, connections: () => connections };
};

test('a live document nested thousands of elements deep is refused, and the server keeps working', async (t) => {
  const deepestWritten = makePage({ id: 'p2', json: doc(nestedList(100, 'The launch is on Monday.')) });
  const { docmost, server } = await startHarness(t, [page(), deepestWritten]);
  await editLiveDocument(t, docmost, 'p1', (fragment) => appendNested(fragment, 3000, 'Buried text.'));

  const refused = await server.call('replace_page_text', { pageId: 'p1', oldText: 'Monday', newText: 'Tuesday' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /live document is nested more than 400 elements deep/);
  assert.deepEqual(docmost.writes(), []);

  const summary = summaryOf(
    await server.call('replace_page_text', { pageId: 'p2', oldText: 'Monday', newText: 'Tuesday' }),
  );
  assert.equal(summary.liveMerge, true);
  docmost.saveLive('p2');
  assert.deepEqual(docmost.page('p2')?.json, doc(nestedList(100, 'The launch is on Tuesday.')));
});

test('a frame that is not a collaboration message is a skipped live merge, and the server keeps working', async (t) => {
  const documentName = Buffer.from('page.p1');
  const hostile = await startHostileCollab(t, [
    websocketFrame(BINARY, Buffer.alloc(0)),
    websocketFrame(TEXT, Buffer.from('hello')),
    // A message for this page that ends where its type should start.
    websocketFrame(BINARY, Buffer.concat([Buffer.from([documentName.length]), documentName])),
  ]);
  const { docmost, server } = await startHarness(t, [page()], { collabUrl: hostile.url });

  for (const [oldText, newText] of [
    ['Intro', 'Opening'],
    ['launch', 'release'],
    ['Monday', 'Tuesday'],
  ]) {
    const summary = summaryOf(await server.call('replace_page_text', { pageId: 'p1', oldText, newText }));
    assert.equal(summary.liveMerge, false);
    assert.match(summary.liveMergeSkipped, /live-editing connection sent data that could not be read/);
  }
  assert.equal(hostile.connections(), 3);
  assert.equal(docmost.writes().length, 3);

  const read = await server.call('get_page', { pageId: 'p1' });
  assert.equal(read.isError, false, read.text);
  assert.equal(readPageResult(read.text).body, 'Opening line.\n\nThe release is on Tuesday.');
});

test('a mark with a very long name of dashes is read in one pass, and the server keeps working', async (t) => {
  const { docmost, server } = await startHarness(t, [page()]);
  await editLiveDocument(t, docmost, 'p1', (fragment) => {
    const block = new Y.XmlElement('paragraph');
    fragment.insert(fragment.length, [block]);
    const run = new Y.XmlText();
    block.insert(0, [run]);
    run.insert(0, 'Marked text.', { [`${'-'.repeat(100_000)}\n`]: {} });
  });

  const summary = summaryOf(
    await timed(() => server.call('replace_page_text', { pageId: 'p1', oldText: 'Monday', newText: 'Tuesday' })),
  );
  assert.equal(summary.liveMerge, true);

  const read = await server.call('get_page', { pageId: 'p1' });
  assert.equal(read.isError, false, read.text);
});

test('a section of thousands of blocks is deleted in one pass', async (t) => {
  const heading = (value: string): EditorNode => ({ type: 'heading', attrs: { level: 2 }, content: [text(value)] });
  const json = doc(heading('Notes'), heading('Aside'), paragraph(text('One block.')), heading('Log'));
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', json })]);
  const entries = (count: number) =>
    Array.from({ length: count }, (_, index) => {
      const block = new Y.XmlElement('paragraph');
      block.insert(0, [new Y.XmlText(`Entry ${index}.`)]);
      return block;
    });
  await editLiveDocument(t, docmost, 'p1', (fragment) => {
    fragment.insert(4, entries(3000));
    fragment.insert(1, entries(30_000));
  });
  const deleteSection = (heading: string) =>
    clocked(() => server.call('update_page', { pageId: 'p1', heading, operation: 'delete' }));

  // Both calls open and read the same long page, so the time between them is what deleting the blocks costs. Every
  // block was looked up in the whole page and deleted on its own before, which took 8 s longer for the long section.
  const short = await deleteSection('Aside');
  const long = await deleteSection('Log');
  assert.equal(summaryOf(short.result).blocksRemoved, 2);
  assert.equal(summaryOf(long.result).blocksRemoved, 3001);
  const extra = long.elapsed - short.elapsed;
  assert.ok(extra < 4000, `deleting 3001 blocks took ${Math.round(extra)} ms longer than deleting 2`);
  const left = docmost.liveJson('p1')?.content ?? [];
  assert.equal(left.length, 30_001);
  assert.deepEqual([left[0], left.at(-1)], [heading('Notes'), paragraph(text('Entry 29999.'))]);
});

test('a comment highlight cut into thousands of pieces is removed in one pass', async (t) => {
  const { docmost, server } = await startHarness(t, [page()], {
    comments: [makeComment({ id: 'c1', pageId: 'p1', type: 'inline' })],
  });
  await editLiveDocument(t, docmost, 'p1', (fragment) =>
    appendPieces(fragment, 16_000, 'ab', (index) =>
      index % 2 === 0 ? { comment: { commentId: 'c1', resolved: false } } : { bold: {} },
    ),
  );

  const result = summaryOf(await timed(() => server.call('delete_comment', { commentId: 'c1' })));
  assert.deepEqual(result, { deleted: ['c1'], highlightRemoved: true });
  const live = JSON.stringify(docmost.liveJson('p1'));
  assert.equal(live.includes('commentId'), false);
  assert.equal(live.split('"ab"').length - 1, 16_000);
});

test('a word in thousands of pieces of one text is replaced everywhere in one pass', async (t) => {
  const { docmost, server } = await startHarness(t, [page()]);
  await editLiveDocument(t, docmost, 'p1', (fragment) =>
    appendPieces(fragment, 4000, 'cat ', (index) => (index % 2 === 0 ? { bold: {} } : { italic: {} })),
  );

  const summary = summaryOf(
    await timed(() =>
      server.call('replace_page_text', { pageId: 'p1', oldText: 'cat', newText: 'dog', replaceAll: true }),
    ),
  );
  assert.equal(summary.liveMerge, true);
  assert.equal(summary.replacements, 4000);
  const pieces = docmost.liveJson('p1')?.content?.at(-1)?.content ?? [];
  assert.equal(pieces.length, 4000);
  assert.deepEqual(pieces.slice(0, 2), [text('dog ', [{ type: 'bold' }]), text('dog ', [{ type: 'italic' }])]);
  assert.equal(
    pieces.every((piece) => piece.text === 'dog '),
    true,
  );
});
