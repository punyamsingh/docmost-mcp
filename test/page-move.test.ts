import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { ACCOUNT, commentMark, doc, makePage, paragraph, SPACE_ID, START_TIME, text } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const OTHER_SPACE_ID = 'space-2';

const resultSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  parentPageId: z.string().nullable(),
  inTrash: z.boolean().optional(),
  note: z.string().optional(),
});

const parseResult = (text: string) => resultSchema.parse(JSON.parse(text));

const pageMoveRequests = (requests: { endpoint: string }[]) =>
  requests.map((entry) => entry.endpoint).filter((endpoint) => /^\/pages\/(move|delete|restore)/.test(endpoint));

test('create_page creates a page at the space root or under a parent, and needs one of them', async (t) => {
  const { server } = await startHarness(t, [makePage({ id: 'parent' })]);

  const root = await server.call('create_page', { title: 'Root', markdown: 'Body', spaceId: SPACE_ID });
  assert.equal(root.isError, false);
  assert.deepEqual(root.structured, JSON.parse(root.text));
  assert.equal(root.structured?.title, 'Root');
  assert.equal(root.structured?.parentPageId, null);

  const child = await server.call('create_page', { title: 'Child', markdown: 'Body', parentPageId: 'parent' });
  assert.equal(child.structured?.parentPageId, 'parent');
  assert.equal(child.structured?.spaceId, SPACE_ID);
  assert.equal((await server.call('get_page', { pageId: String(child.structured?.id) })).isError, false);

  const refused = await server.call('create_page', { title: 'Nowhere', markdown: 'Body' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Provide spaceId, parentPageId, or both\./);
});

test('moves a page by URL under a parent given by slug, after its last child', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', position: 'a0abc' }),
    makePage({ id: 'p2', position: 'a1abc' }),
    makePage({ id: 'c1', parentPageId: 'p2', position: 'a0xyz' }),
    makePage({ id: 'c2', parentPageId: 'p2', position: 'azQ12' }),
  ]);

  const result = await server.call('move_page', { pageId: `${docmost.url}/p/page-one-Sp1`, parentPageId: 'Sp2' });
  assert.equal(result.isError, false, result.text);
  assert.equal(parseResult(result.text).parentPageId, 'p2');

  const moved = docmost.page('p1');
  assert.equal(moved?.parentPageId, 'p2');
  assert.ok((moved?.position ?? '') > 'azQ12');
  assert.ok((moved?.position ?? '').length >= 5 && (moved?.position ?? '').length <= 12);
  assert.deepEqual(pageMoveRequests(docmost.requests), ['/pages/move']);
});

test('moves a subpage to the root of its own space', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', position: 'a0abc' }),
    makePage({ id: 'p2', position: 'a5abc' }),
    makePage({ id: 'c1', parentPageId: 'p1', position: 'a0xyz' }),
  ]);

  const result = await server.call('move_page', { pageId: 'c1', spaceId: SPACE_ID });
  assert.equal(result.isError, false, result.text);
  assert.equal(parseResult(result.text).parentPageId, null);
  assert.ok((docmost.page('c1')?.position ?? '') > 'a5abc');
  assert.ok((docmost.page('c1')?.position ?? '').length >= 5 && (docmost.page('c1')?.position ?? '').length <= 12);
});

test('moves a page with its subpages under a page in another space', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', position: 'a0abc' }),
    makePage({ id: 'c1', parentPageId: 'p1', position: 'a0xyz' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID, position: 'a0abc' }),
  ]);

  const result = await server.call('move_page', { pageId: 'p1', parentPageId: 'q1' });
  assert.equal(result.isError, false, result.text);
  const moved = parseResult(result.text);
  assert.equal(moved.spaceId, OTHER_SPACE_ID);
  assert.equal(moved.parentPageId, 'q1');
  const placed = docmost.page('p1')?.position ?? '';
  assert.ok(placed.length >= 5 && placed.length <= 12);
  assert.equal(docmost.page('c1')?.spaceId, OTHER_SPACE_ID);
  assert.deepEqual(pageMoveRequests(docmost.requests), ['/pages/move-to-space', '/pages/move']);
});

test('moves a page to the root of another space with one request', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p2', position: 'a0abc' }),
    makePage({ id: 'p1', parentPageId: 'p2', position: 'a0abc' }),
  ]);

  const result = await server.call('move_page', { pageId: 'p1', spaceId: OTHER_SPACE_ID });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(parseResult(result.text), { id: 'p1', spaceId: OTHER_SPACE_ID, parentPageId: null });
  assert.deepEqual(pageMoveRequests(docmost.requests), ['/pages/move-to-space']);
});

test('creates and moves a page immediately before or after a sibling', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'a', position: 'a0aaa' }),
    makePage({ id: 'b', position: 'a1aaa' }),
    makePage({ id: 'c', position: 'a2aaa' }),
    makePage({ id: 'mover', position: 'a3aaa' }),
  ]);

  const created = await server.call('create_page', {
    title: 'Between',
    markdown: 'Body',
    spaceId: SPACE_ID,
    afterPageId: 'a',
    beforePageId: 'b',
  });
  assert.equal(created.isError, false, created.text);
  const createdPage = docmost.page(String(created.structured?.id));
  assert.ok((createdPage?.position ?? '') > 'a0aaa' && (createdPage?.position ?? '') < 'a1aaa');
  assert.ok((createdPage?.position ?? '').length >= 5 && (createdPage?.position ?? '').length <= 12);

  const beforeFirst = await server.call('create_page', {
    title: 'First',
    markdown: 'Body',
    spaceId: SPACE_ID,
    beforePageId: 'Sa',
  });
  assert.equal(beforeFirst.isError, false, beforeFirst.text);
  assert.ok((docmost.page(String(beforeFirst.structured?.id))?.position ?? '') < 'a0aaa');

  const afterLast = await server.call('move_page', { pageId: 'mover', afterPageId: 'c' });
  assert.equal(afterLast.isError, false, afterLast.text);
  assert.equal(docmost.page('mover')?.parentPageId, null);
  assert.ok((docmost.page('mover')?.position ?? '') > 'a2aaa');

  const placed = docmost.page('mover')?.position;
  const notNextTo = await server.call('move_page', { pageId: 'mover', afterPageId: 'a', beforePageId: 'c' });
  assert.equal(notNextTo.isError, true);
  assert.match(notNextTo.text, /not next to each other/);
  assert.equal(docmost.page('mover')?.position, placed);

  const creates = docmost.requests.filter((request) => request.endpoint === '/pages/create').length;
  const stranger = await server.call('create_page', {
    title: 'Nope',
    markdown: 'Body',
    parentPageId: 'a',
    afterPageId: 'b',
  });
  assert.equal(stranger.isError, true);
  assert.match(stranger.text, /not a sibling/);
  assert.equal(docmost.requests.filter((request) => request.endpoint === '/pages/create').length, creates);
});

// Sibling number `index` in sidebar order: a position key that sorts by index.
const siblingPosition = (index: number) =>
  `a0${[676, 26, 1].map((place) => String.fromCharCode(97 + (Math.floor(index / place) % 26))).join('')}`;

const manySiblings = (count: number) => [
  makePage({ id: 'mover', position: 'a1aaa' }),
  ...Array.from({ length: count }, (_, index) => makePage({ id: `s${index}`, position: siblingPosition(index) })),
];

test('places a page next to a sibling that is past the first 1000 pages of its parent', async (t) => {
  const { docmost, server } = await startHarness(t, manySiblings(1002));
  const positionOf = (id: string) => docmost.page(id)?.position ?? '';

  const beforeLate = await server.call('move_page', { pageId: 'mover', beforePageId: 's1001' });
  assert.equal(beforeLate.isError, false, beforeLate.text);
  assert.ok(positionOf('mover') > positionOf('s1000') && positionOf('mover') < positionOf('s1001'));

  // s998 is the last sibling in the first 1000 listed, so the page that follows it is past them.
  const afterEdge = await server.call('move_page', { pageId: 'mover', afterPageId: 's998' });
  assert.equal(afterEdge.isError, false, afterEdge.text);
  assert.ok(positionOf('mover') > positionOf('s998') && positionOf('mover') < positionOf('s999'));
});

test('refuses to place a page among more siblings than can be checked', async (t) => {
  const { docmost, server } = await startHarness(t, manySiblings(10_001), { sidebarPageSize: 5000 });

  const result = await server.call('move_page', { pageId: 'mover', afterPageId: 's3' });
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'There are more than 10000 pages at that space root, too many to check where the page goes. Nothing changed.',
  );
  assert.equal(docmost.page('mover')?.position, 'a1aaa');
  assert.deepEqual(pageMoveRequests(docmost.requests), []);
});

test('move_page refuses anchors in the wrong order, the page itself, or the same sibling twice', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'a', position: 'a0aaa' }),
    makePage({ id: 'b', position: 'a1aaa' }),
    makePage({ id: 'c', position: 'a2aaa' }),
  ]);
  const moves = () => docmost.requests.filter((request) => request.endpoint === '/pages/move').length;
  const before = moves();

  const wrongOrder = await server.call('move_page', { pageId: 'c', afterPageId: 'b', beforePageId: 'a' });
  assert.equal(wrongOrder.isError, true);
  assert.match(wrongOrder.text, /does not come before/);

  const itself = await server.call('move_page', { pageId: 'b', afterPageId: 'b' });
  assert.equal(itself.isError, true);
  assert.match(itself.text, /before or after itself/);

  const sameTwice = await server.call('move_page', { pageId: 'c', afterPageId: 'a', beforePageId: 'a' });
  assert.equal(sameTwice.isError, true);
  assert.match(sameTwice.text, /two different siblings/);

  assert.equal(moves(), before);
  assert.equal(docmost.page('b')?.position, 'a1aaa');
  assert.equal(docmost.page('c')?.position, 'a2aaa');
});

test('a created page stays at the end when the follow-up move is refused', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'a', position: 'a0aaa' })]);
  docmost.rejectMoves(400, 'Invalid move position');

  const created = await server.call('create_page', {
    title: 'Stuck',
    markdown: 'Body',
    spaceId: SPACE_ID,
    beforePageId: 'a',
  });
  assert.equal(created.isError, false, created.text);
  assert.match(String(created.structured?.placementFailed), /could not be moved into place/);
  assert.equal(docmost.page(String(created.structured?.id))?.title, 'Stuck');
});

test('move_page with copy places the copy after a sibling, and a cross-space move can land before one', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'a', title: 'Alpha', position: 'a0aaa' }),
    makePage({ id: 'b', position: 'a1aaa' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID, position: 'a5aaa' }),
  ]);

  const copied = await server.call('move_page', { pageId: 'a', copy: true, afterPageId: 'b' });
  assert.equal(copied.isError, false, copied.text);
  const copy = docmost.page(String(copied.structured?.id));
  assert.match(copy?.title ?? '', /^Copy of /);
  assert.ok((copy?.position ?? '') > 'a1aaa');

  const moved = await server.call('move_page', { pageId: 'a', spaceId: OTHER_SPACE_ID, beforePageId: 'q1' });
  assert.equal(moved.isError, false, moved.text);
  assert.equal(docmost.page('a')?.spaceId, OTHER_SPACE_ID);
  assert.equal(docmost.page('a')?.parentPageId, null);
  assert.ok((docmost.page('a')?.position ?? '') < 'a5aaa');
  assert.deepEqual(
    docmost.requests.map((request) => request.endpoint).filter((endpoint) => endpoint === '/pages/move-to-space'),
    ['/pages/move-to-space'],
  );
});

test('a move into another space that cannot then be placed reports the transfer it made', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'a', position: 'a0aaa' }),
    makePage({ id: 'b', position: 'a1aaa' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID, position: 'a5aaa' }),
    makePage({ id: 'q2', spaceId: OTHER_SPACE_ID, title: 'Target', position: 'a6aaa' }),
  ]);
  docmost.rejectMoves(400, 'position is taken');

  const placed = await server.call('move_page', { pageId: 'a', spaceId: OTHER_SPACE_ID, beforePageId: 'q1' });
  assert.equal(placed.isError, false, placed.text);
  assert.equal(placed.structured?.spaceId, OTHER_SPACE_ID);
  assert.match(
    String(placed.structured?.placementFailed),
    /^The page and its subpages were moved to space space-2, but could not be placed among the pages there: .*position is taken/,
  );
  assert.equal(docmost.page('a')?.spaceId, OTHER_SPACE_ID);

  const nested = await server.call('move_page', { pageId: 'b', parentPageId: 'q2' });
  assert.equal(nested.isError, false, nested.text);
  assert.match(
    String(nested.structured?.placementFailed),
    /^The page and its subpages were moved to space space-2, but could not be moved under Target: /,
  );
  assert.equal(docmost.page('b')?.spaceId, OTHER_SPACE_ID);
  assert.equal(docmost.page('b')?.parentPageId, null);

  // Nothing was done before a move inside one space fails, so that stays an error.
  const sameSpace = await server.call('move_page', { pageId: 'q1', afterPageId: 'q2' });
  assert.equal(sameSpace.isError, true);
  assert.match(sameSpace.text, /position is taken/);
});

test('a move needs a destination, and a parent outside the given space is refused', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID }),
  ]);

  const noDestination = await server.call('move_page', { pageId: 'p1' });
  assert.equal(noDestination.isError, true);
  assert.equal(noDestination.text, 'Provide parentPageId or spaceId.');

  const wrongSpace = await server.call('move_page', { pageId: 'p1', parentPageId: 'q1', spaceId: SPACE_ID });
  assert.equal(wrongSpace.isError, true);
  assert.equal(wrongSpace.text, `Parent page q1 is in space ${OTHER_SPACE_ID}, not ${SPACE_ID}.`);
  assert.deepEqual(pageMoveRequests(docmost.requests), []);
});

test('a move under the page itself or one of its subpages is refused before Docmost is asked', async (t) => {
  // Docmost before 0.96 accepts such a move, and the subtree then drops out of the sidebar.
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', title: 'Top', position: 'a0abc' }),
    makePage({ id: 'c1', title: 'Child', parentPageId: 'p1', position: 'a0abc' }),
    makePage({ id: 'g1', title: 'Grandchild', parentPageId: 'c1', position: 'a0abc' }),
  ]);

  for (const parentPageId of ['c1', 'g1']) {
    const result = await server.call('move_page', { pageId: 'p1', parentPageId });
    assert.equal(result.isError, true, parentPageId);
    assert.match(
      result.text,
      /^Refused: .+ is a subpage of Top, and a page cannot be moved under itself\. Nothing changed\.$/,
    );
  }
  const own = await server.call('move_page', { pageId: 'p1', parentPageId: 'p1' });
  assert.match(
    own.text,
    /^Refused: Top is the page itself, and a page cannot be moved under itself\. Nothing changed\.$/,
  );
  assert.deepEqual(pageMoveRequests(docmost.requests), []);
  assert.equal(docmost.page('p1')?.parentPageId, null);

  // Where the pages above the parent cannot be read, Docmost's own answer is passed on.
  docmost.removeEndpoints('/pages/breadcrumbs');
  const result = await server.call('move_page', { pageId: 'p1', parentPageId: 'c1' });
  assert.equal(result.isError, true);
  assert.match(result.text, /A page cannot be moved under its descendant/);
  assert.equal(docmost.page('p1')?.parentPageId, null);
});

test('a page that was created or moved is returned also when reading it back fails', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'a', position: 'a0aaa' }),
    makePage({ id: 'b', position: 'a1aaa' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID, position: 'a0abc' }),
  ]);
  // An error here would read as if nothing was written, and the caller would create the page a second time.
  docmost.onRequest((request) => {
    if (request.endpoint === '/pages/move') {
      docmost.failEndpoint('/pages/info', 500, 'Docmost is restarting');
    }
  });

  const created = await server.call('create_page', {
    title: 'Between',
    markdown: 'Body',
    spaceId: SPACE_ID,
    afterPageId: 'a',
  });
  assert.equal(created.isError, false, created.text);
  const page = parseResult(created.text);
  const placed = docmost.page(page.id)?.position ?? '';
  assert.ok(placed > 'a0aaa' && placed < 'a1aaa', placed);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/create').length, 1);

  docmost.restoreEndpoint('/pages/info');
  const moved = await server.call('move_page', { pageId: 'b', parentPageId: 'q1' });
  assert.equal(moved.isError, false, moved.text);
  assert.deepEqual(
    { spaceId: parseResult(moved.text).spaceId, parentPageId: parseResult(moved.text).parentPageId },
    { spaceId: OTHER_SPACE_ID, parentPageId: 'q1' },
  );
  assert.equal(docmost.page('b')?.parentPageId, 'q1');
});

test('delete_page moves a page and its subpages to the trash, never permanently', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'c1', parentPageId: 'p1' }),
  ]);

  const result = await server.call('delete_page', { pageId: 'Sp1' });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(parseResult(result.text), { id: 'p1', spaceId: SPACE_ID, parentPageId: null, inTrash: true });
  assert.ok(docmost.page('p1')?.deletedAt);
  assert.ok(docmost.page('c1')?.deletedAt);
  const deletes = docmost.requests.filter((entry) => entry.endpoint === '/pages/delete');
  assert.deepEqual(
    deletes.map((entry) => entry.body),
    [{ pageId: 'p1' }],
  );

  const again = await server.call('delete_page', { pageId: 'p1' });
  assert.equal(again.isError, false, again.text);
  assert.equal(parseResult(again.text).note, 'The page was already in the trash.');
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/delete').length, 1);
});

test('restore_page brings a page back to its parent, or to the root when the parent is still in the trash', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'c1', parentPageId: 'p1' }),
    makePage({ id: 'c2', parentPageId: 'p1' }),
  ]);

  await server.call('delete_page', { pageId: 'c1' });
  const toParent = await server.call('restore_page', { pageId: 'c1' });
  assert.equal(toParent.isError, false, toParent.text);
  assert.deepEqual(parseResult(toParent.text), { id: 'c1', spaceId: SPACE_ID, parentPageId: 'p1' });
  assert.equal(docmost.page('c1')?.deletedAt, null);

  await server.call('delete_page', { pageId: 'p1' });
  const toRoot = await server.call('restore_page', { pageId: 'Sc2' });
  assert.equal(toRoot.isError, false, toRoot.text);
  const restored = parseResult(toRoot.text);
  assert.equal(restored.parentPageId, null);
  assert.equal(restored.note, 'Restored to the space root because its parent page is still in the trash.');
  assert.ok(docmost.page('p1')?.deletedAt);
});

test('restore_page refuses a page that is not in the trash', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);

  const result = await server.call('restore_page', { pageId: 'p1' });
  assert.equal(result.isError, true);
  assert.equal(result.text, 'Page p1 is not in the trash.');
  assert.deepEqual(pageMoveRequests(docmost.requests), []);
});

test('find_pages with inTrash lists the top deleted page of each deleted subtree, newest first, with who deleted it', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'old', deletedAt: '2026-11-24T10:00:00.000Z' }),
    makePage({ id: 'p1', deletedAt: '2026-11-26T10:00:00.000Z' }),
    makePage({ id: 'c1', parentPageId: 'p1', deletedAt: '2026-11-26T10:00:00.000Z' }),
    makePage({ id: 'live' }),
    makePage({ id: 'elsewhere', spaceId: OTHER_SPACE_ID, deletedAt: '2026-11-26T11:00:00.000Z' }),
  ]);

  const result = await server.call('find_pages', { spaceId: SPACE_ID, inTrash: true });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(JSON.parse(result.text), {
    pages: [
      {
        id: 'p1',
        slugId: 'Sp1',
        title: 'Page p1',
        parentPageId: null,
        deletedAt: '2026-11-26T10:00:00.000Z',
        deletedBy: ACCOUNT.name,
        url: `${docmost.url}/p/Sp1`,
      },
      {
        id: 'old',
        slugId: 'Sold',
        title: 'Page old',
        parentPageId: null,
        deletedAt: '2026-11-24T10:00:00.000Z',
        deletedBy: ACCOUNT.name,
        url: `${docmost.url}/p/Sold`,
      },
    ],
    nextCursor: null,
  });
});

test("find_pages with inTrash reports Docmost's refusal for an account that can only view the space", async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', deletedAt: START_TIME })]);
  docmost.makeSpaceViewer();

  const result = await server.call('find_pages', { spaceId: SPACE_ID, inTrash: true });
  assert.equal(result.isError, true);
  assert.match(result.text, /\/pages\/trash failed \(403\)/);
});

test('move_page with copy copies a page and its subpages next to the original as "Copy of" its title', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', title: 'Runbook' }),
    makePage({ id: 'c1', parentPageId: 'p1' }),
    makePage({ id: 'trashedChild', parentPageId: 'p1', deletedAt: START_TIME }),
  ]);

  const result = await server.call('move_page', { pageId: `${docmost.url}/p/runbook-Sp1`, copy: true });
  assert.equal(result.isError, false, result.text);
  const copy = JSON.parse(result.text);
  assert.equal(copy.title, 'Copy of Runbook');
  assert.equal(copy.spaceId, SPACE_ID);
  assert.equal(copy.parentPageId, null);
  assert.equal(copy.subpagesCopied, 1);
  assert.equal(copy.moveFailed, undefined);
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint === '/pages/duplicate').map((entry) => entry.body),
    [{ pageId: 'p1' }],
  );
  assert.equal(docmost.page('c1')?.parentPageId, 'p1');
  assert.ok(docmost.page('c1-copy4'), 'the subpage is copied once, the trashed one not at all');
  assert.equal(docmost.page('c1-copy4')?.parentPageId, copy.id);
  assert.equal(docmost.page('trashedChild-copy4'), undefined);
});

test('move_page with copy copies into another space and under the given page there', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', title: 'Runbook' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID }),
  ]);

  const result = await server.call('move_page', { pageId: 'p1', parentPageId: 'q1', copy: true });
  assert.equal(result.isError, false, result.text);
  const copy = JSON.parse(result.text);
  assert.equal(copy.title, 'Runbook');
  assert.equal(copy.spaceId, OTHER_SPACE_ID);
  assert.equal(copy.parentPageId, 'q1');
  assert.deepEqual(
    docmost.requests
      .filter((entry) => /^\/pages\/(duplicate|move)/.test(entry.endpoint))
      .map((entry) => entry.endpoint),
    ['/pages/duplicate', '/pages/move'],
  );
  assert.equal(docmost.requests.find((entry) => entry.endpoint === '/pages/duplicate')?.body.spaceId, OTHER_SPACE_ID);
});

test('move_page with copy leaves comment highlights behind, as Docmost does', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', json: doc(paragraph(text('Ship '), text('on Monday', [commentMark('c1')]))) }),
  ]);

  const copy = JSON.parse((await server.call('move_page', { pageId: 'p1', copy: true })).text);
  assert.deepEqual(docmost.page(copy.id)?.json, doc(paragraph(text('Ship '), text('on Monday'))));
  assert.deepEqual(docmost.page('p1')?.json, doc(paragraph(text('Ship '), text('on Monday', [commentMark('c1')]))));
});

test('move_page with copy reports a copy it made but could not move under the parent', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'trashed', title: 'Old parent', deletedAt: START_TIME }),
  ]);

  const result = await server.call('move_page', { pageId: 'p1', parentPageId: 'trashed', copy: true });
  assert.equal(result.isError, false, result.text);
  const copy = JSON.parse(result.text);
  assert.equal(copy.parentPageId, null);
  assert.match(copy.moveFailed, /^The copy was made but not moved under Old parent: .*Parent page not found/);
  assert.ok(docmost.page(copy.id));
});

test('move_page with copy refuses a parent outside the given space before copying', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'q1', spaceId: OTHER_SPACE_ID }),
  ]);

  const result = await server.call('move_page', { pageId: 'p1', parentPageId: 'q1', spaceId: SPACE_ID, copy: true });
  assert.equal(result.isError, true);
  assert.match(result.text, /Parent page q1 is in space space-2, not space-1/);
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint === '/pages/duplicate'),
    false,
  );
});
