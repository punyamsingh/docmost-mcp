import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMAIL, SPACE_ID, makePage } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const manyPages = (count: number) => Array.from({ length: count }, (_, index) => makePage({ id: `p${index + 1}` }));

test('list_pages returns root pages with updatedAt, and the children of a page', async (t) => {
  const { server } = await startHarness(t, [
    makePage({ id: 'root', updatedAt: '2026-11-20T08:00:00.000Z' }),
    makePage({ id: 'child', parentPageId: 'root' }),
  ]);

  const roots = JSON.parse((await server.call('list_pages', { spaceId: SPACE_ID })).text);
  assert.deepEqual(
    roots.map((page: { id: string; hasChildren: boolean; updatedAt: string }) => [
      page.id,
      page.hasChildren,
      page.updatedAt,
    ]),
    [['root', true, '2026-11-20T08:00:00.000Z']],
  );

  const children = JSON.parse((await server.call('list_pages', { parentPageId: 'Sroot' })).text);
  assert.deepEqual(
    children.map((page: { id: string }) => page.id),
    ['child'],
  );
});

test('list_pages with depth nests the sidebar that many levels and stops at the cap', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'root' }),
    makePage({ id: 'child', parentPageId: 'root' }),
    makePage({ id: 'grand', parentPageId: 'child' }),
    makePage({ id: 'great', parentPageId: 'grand' }),
    makePage({ id: 'leaf' }),
  ]);

  const tree = JSON.parse((await server.call('list_pages', { spaceId: SPACE_ID, depth: 3 })).text);
  assert.deepEqual(
    tree.map((page: { id: string; children: { id: string; children: { id: string; hasChildren: boolean }[] }[] }) => ({
      id: page.id,
      children: page.children.map((child) => ({
        id: child.id,
        children: child.children.map((grand) => ({ id: grand.id, hasChildren: grand.hasChildren })),
      })),
    })),
    [
      { id: 'root', children: [{ id: 'child', children: [{ id: 'grand', hasChildren: true }] }] },
      { id: 'leaf', children: [] },
    ],
  );
  assert.equal(tree[0].children[0].children[0].children, undefined);
  assert.deepEqual(
    docmost.requests
      .filter((request) => request.endpoint === '/pages/sidebar-pages')
      .map((request) => request.body.pageId),
    [undefined, 'root', 'child'],
  );

  const capped = await startHarness(t, [...manyPages(1000), makePage({ id: 'hidden', parentPageId: 'p1' })]);
  const cappedResult = await capped.server.call('list_pages', { spaceId: SPACE_ID, depth: 2 });
  const [json, note] = cappedResult.text.split('\n\n[');
  const pages = JSON.parse(json ?? '');
  assert.equal(pages.length, 1000);
  assert.deepEqual(pages[0].children, []);
  assert.equal(pages[0].hasChildren, true);
  assert.equal(note, 'first 1000 pages only; the rest were not fetched]');
});

test('list_pages reports updatedAt as null when Docmost does not return it', async (t) => {
  const { server } = await startHarness(t, [makePage({ id: 'root' })], { sidebarWithoutUpdatedAt: true });

  const [page] = JSON.parse((await server.call('list_pages', { spaceId: SPACE_ID })).text);
  assert.equal(page.id, 'root');
  assert.equal(page.updatedAt, null);
});

test('list_pages says when it stopped at the item cap', async (t) => {
  const { server } = await startHarness(t, manyPages(1001));

  const result = await server.call('list_pages', { spaceId: SPACE_ID });
  const [json, note] = result.text.split('\n\n[');
  assert.equal(JSON.parse(json ?? '').length, 1000);
  assert.equal(note, 'first 1000 pages only; the rest were not fetched]');
  assert.equal(result.structured?.note, 'first 1000 pages only; the rest were not fetched');
});

test('list_pages never returns more than the cap, even from a batch larger than asked for', async (t) => {
  const exact = await startHarness(t, manyPages(1000), { sidebarPageSize: 200 });
  const exactResult = await exact.server.call('list_pages', { spaceId: SPACE_ID });
  assert.equal(JSON.parse(exactResult.text).length, 1000);

  const over = await startHarness(t, manyPages(1100), { sidebarPageSize: 300 });
  const overResult = await over.server.call('list_pages', { spaceId: SPACE_ID });
  const [json, note] = overResult.text.split('\n\n[');
  assert.equal(JSON.parse(json ?? '').length, 1000);
  assert.equal(note, 'first 1000 pages only; the rest were not fetched]');
});

test('get_workspace with spaceId returns that space with its role and home page', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'home', title: 'Start here' })], {
    spaces: [
      {
        id: SPACE_ID,
        name: 'General',
        slug: 'general',
        description: 'Company wiki',
        visibility: 'private',
        memberCount: 4,
        role: 'writer',
        homePage: { id: 'home', slugId: 'Shome', title: 'Start here', icon: '🏠' },
      },
    ],
  });

  const result = await server.call('get_workspace', { spaceId: SPACE_ID });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(Object.keys(JSON.parse(result.text)), ['workspace', 'account', 'space']);
  assert.equal(JSON.parse(result.text).account.email, EMAIL);
  assert.deepEqual(JSON.parse(result.text).space, {
    id: SPACE_ID,
    name: 'General',
    slug: 'general',
    description: 'Company wiki',
    visibility: 'private',
    memberCount: 4,
    role: 'writer',
    watching: false,
    homePage: {
      id: 'home',
      slugId: 'Shome',
      title: 'Start here',
      icon: '🏠',
      url: `${docmost.url}/p/Shome`,
    },
  });
  assert.deepEqual(result.structured, JSON.parse(result.text));

  const missing = await server.call('get_workspace', { spaceId: 'missing' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Space not found/);
});

test('get_workspace lists every space, and says when it stopped at the item cap', async (t) => {
  const spaces = Array.from({ length: 1001 }, (_, index) => ({
    id: `s${index}`,
    name: `Space ${index}`,
    slug: `s${index}`,
  }));
  const { server } = await startHarness(t, [], { spaces });

  const result = JSON.parse((await server.call('get_workspace')).text);
  assert.equal(result.spaces.length, 1000);
  assert.equal(result.note, 'first 1000 spaces only; the rest were not fetched');

  const { server: smallServer } = await startHarness(t, []);
  const small = JSON.parse((await smallServer.call('get_workspace')).text);
  assert.deepEqual(small.spaces, [{ id: SPACE_ID, name: 'General', slug: 'general', watching: false }]);
  assert.equal(small.note, undefined);
});

test('find_pages with a query returns spaceId and updatedAt, and pages through results by cursor', async (t) => {
  const { docmost, server } = await startHarness(t, manyPages(5));

  const first = JSON.parse((await server.call('find_pages', { query: 'page', limit: 2 })).text);
  assert.deepEqual(
    first.pages.map((result: { id: string; spaceId: string; space: string; updatedAt: string }) => [
      result.id,
      result.spaceId,
      result.space,
      result.updatedAt,
    ]),
    [
      ['p1', SPACE_ID, 'General', '2026-11-25T10:00:00.000Z'],
      ['p2', SPACE_ID, 'General', '2026-11-25T10:00:00.000Z'],
    ],
  );
  assert.equal(first.nextCursor, '2');

  const last = JSON.parse((await server.call('find_pages', { query: 'page', limit: 2, cursor: '4' })).text);
  assert.deepEqual(
    last.pages.map((result: { id: string }) => result.id),
    ['p5'],
  );
  assert.equal(last.nextCursor, null);
  assert.deepEqual(
    docmost.requests.filter((request) => request.endpoint === '/search').map((request) => request.body.offset),
    [0, 4],
  );
});

test('creates a space, then renames it and changes its slug and description as its creator', async (t) => {
  const { docmost, server } = await startHarness(t, []);

  const created = await server.call('create_space', { name: 'Engineering', slug: 'eng' });
  assert.equal(created.isError, false, created.text);
  assert.deepEqual(JSON.parse(created.text), { id: 'space-2', name: 'Engineering', slug: 'eng', description: null });
  assert.match((await server.call('get_workspace')).text, /Engineering/);

  const taken = await server.call('create_space', { name: 'General two', slug: 'general' });
  assert.equal(taken.isError, true);
  assert.match(taken.text, /failed \(400\): Space slug exists/);

  const refused = await server.call('update_space', { spaceId: SPACE_ID, name: 'Everyone' });
  assert.equal(refused.text, 'Docmost /spaces/update failed (403): Forbidden');

  const renamed = await server.call('update_space', { spaceId: 'space-2', name: 'Engineering team', slug: 'ENG' });
  assert.equal(renamed.isError, false, renamed.text);
  assert.equal(JSON.parse(renamed.text).name, 'Engineering team');
  const unchanged = await server.call('update_space', { spaceId: 'space-2', slug: 'eng' });
  assert.equal(unchanged.isError, false, unchanged.text);
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint === '/spaces/update').map((entry) => entry.body),
    [
      { spaceId: SPACE_ID, name: 'Everyone' },
      { spaceId: 'space-2', name: 'Engineering team' },
    ],
  );

  const updated = await server.call('update_space', {
    spaceId: 'space-2',
    name: 'Platform',
    slug: 'platform',
    description: 'Infra and tooling',
  });
  assert.equal(updated.isError, false, updated.text);
  assert.deepEqual(JSON.parse(updated.text), {
    id: 'space-2',
    name: 'Platform',
    slug: 'platform',
    description: 'Infra and tooling',
  });
  assert.deepEqual(docmost.requests.filter((entry) => entry.endpoint === '/spaces/update').at(-1)?.body, {
    spaceId: 'space-2',
    name: 'Platform',
    slug: 'platform',
    description: 'Infra and tooling',
  });
});

test('space writes refuse a bad slug or an empty update before calling Docmost', async (t) => {
  const { docmost, server } = await startHarness(t, []);

  const badSlug = await server.call('create_space', { name: 'Ops', slug: '-ops' });
  assert.equal(badSlug.isError, true);
  const empty = await server.call('update_space', { spaceId: SPACE_ID });
  assert.equal(empty.isError, true);
  assert.equal(empty.text, 'Provide at least one of name, slug, description, watching or favorite.');
  assert.equal(docmost.requests.filter((entry) => entry.endpoint.startsWith('/spaces/')).length, 0);
});

test('find_pages refuses filters Docmost cannot combine, a trash list without a space, and a foreign cursor', async (t) => {
  const { docmost, server } = await startHarness(t, manyPages(2));

  for (const args of [
    { query: 'page', label: 'runbook' },
    { query: 'page', inTrash: true, spaceId: SPACE_ID },
    { label: 'runbook', inTrash: true, spaceId: SPACE_ID },
  ]) {
    const result = await server.call('find_pages', args);
    assert.equal(result.text, 'Pass one of query, label or inTrash; Docmost cannot combine them in one search.');
  }
  const trash = await server.call('find_pages', { inTrash: true });
  assert.equal(trash.text, 'inTrash needs spaceId, since each space has its own trash.');
  const cursor = await server.call('find_pages', { query: 'page', cursor: 'abc' });
  assert.match(cursor.text, /^cursor "abc" is not from a search/);
  assert.equal(docmost.requests.filter((request) => request.endpoint !== '/auth/login').length, 0);

  const list = await server.call('list_pages', {});
  assert.equal(list.text, 'Provide spaceId or parentPageId; find_pages lists recently updated pages.');
});
