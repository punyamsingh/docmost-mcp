import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SPACE_ID, makePage, type FakeFavorite } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const OTHER_SPACE = 'space-2';
const PAGE_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const resultOf = (result: { isError: boolean; text: string; structured?: unknown }) => {
  assert.equal(result.isError, false, result.text);
  const parsed = JSON.parse(result.text);
  assert.deepEqual(result.structured, parsed);
  return parsed;
};

const favorite = (id: string, fields: Omit<FakeFavorite, 'id'>): FakeFavorite => ({ id, ...fields });

const seeded = [
  favorite('fav-1', { type: 'page', pageId: 'p1' }),
  favorite('fav-2', { type: 'page', pageId: 'p2' }),
  favorite('fav-3', { type: 'space', spaceId: SPACE_ID }),
  favorite('fav-4', { type: 'page', pageId: 'p3' }),
  favorite('fav-5', { type: 'space', spaceId: 'not-a-member' }),
  favorite('fav-6', {
    type: 'template',
    templateId: 'tpl-1',
    template: { id: 'tpl-1', title: 'Weekly', spaceId: SPACE_ID },
  }),
];

const harnessPages = () => [
  makePage({ id: 'p1', title: 'Notes' }),
  makePage({ id: 'p2', title: 'Other notes', spaceId: OTHER_SPACE }),
  makePage({ id: 'p3', title: 'Gone', deletedAt: '2026-11-01T00:00:00.000Z' }),
];

const spaces = [
  { id: SPACE_ID, name: 'General', slug: 'general' },
  { id: OTHER_SPACE, name: 'Other', slug: 'other' },
];

test('lists favorites newest first, filters by type and space, and pages with a cursor', async (t) => {
  const { docmost, server } = await startHarness(t, harnessPages(), { spaces, favorites: seeded });

  const first = resultOf(await server.call('list_favorites', { limit: 2 }));
  assert.deepEqual(
    first.favorites.map((item: { type: string; id: string }) => [item.type, item.id]),
    [
      ['template', 'tpl-1'],
      ['space', SPACE_ID],
    ],
  );
  assert.equal(first.favorites[0].title, 'Weekly');
  assert.equal(first.favorites[0].name, null);
  assert.equal(first.favorites[0].url, null);
  assert.equal(first.favorites[0].space, null);
  assert.deepEqual(first.favorites[1], {
    type: 'space',
    id: SPACE_ID,
    title: null,
    name: 'General',
    slugId: null,
    space: { id: SPACE_ID, name: 'General' },
    url: `${docmost.url}/s/general`,
  });
  assert.equal(typeof first.nextCursor, 'string');

  const rest = resultOf(await server.call('list_favorites', { limit: 2, cursor: first.nextCursor }));
  assert.deepEqual(
    rest.favorites.map((item: { id: string; title: string | null; slugId: string | null; url: string | null }) => [
      item.id,
      item.title,
      item.slugId,
      item.url,
    ]),
    [
      ['p2', 'Other notes', 'Sp2', `${docmost.url}/p/Sp2`],
      ['p1', 'Notes', 'Sp1', `${docmost.url}/p/Sp1`],
    ],
  );
  assert.deepEqual(rest.favorites[1].space, { id: SPACE_ID, name: 'General' });
  assert.equal(rest.favorites[1].name, null);
  assert.equal(rest.nextCursor, null);
  assert.equal(
    rest.favorites.some((item: { id: string }) => item.id === 'p3' || item.id === 'not-a-member'),
    false,
  );

  const pages = resultOf(await server.call('list_favorites', { type: 'page' }));
  assert.deepEqual(
    pages.favorites.map((item: { id: string }) => item.id),
    ['p2', 'p1'],
  );
  const inOther = resultOf(await server.call('list_favorites', { type: 'page', spaceId: OTHER_SPACE }));
  assert.deepEqual(
    inOther.favorites.map((item: { id: string }) => item.id),
    ['p2'],
  );
  const spacesOnly = resultOf(await server.call('list_favorites', { type: 'space', spaceId: SPACE_ID }));
  assert.deepEqual(
    spacesOnly.favorites.map((item: { id: string }) => item.id),
    [SPACE_ID],
  );
  // Docmost applies spaceId only together with type, so a bare spaceId does not narrow the list.
  const bareSpace = resultOf(await server.call('list_favorites', { spaceId: OTHER_SPACE }));
  assert.equal(bareSpace.favorites.length, 4);

  assert.deepEqual(
    docmost.requests
      .filter((entry) => entry.endpoint === '/favorites')
      .map((entry) => [entry.body.type ?? null, entry.body.spaceId ?? null, entry.body.limit]),
    [
      [null, null, 2],
      [null, null, 2],
      ['page', null, 20],
      ['page', OTHER_SPACE, 20],
      ['space', SPACE_ID, 20],
      [null, OTHER_SPACE, 20],
    ],
  );
});

test('adds and removes page and space favorites, including a page given by slug or URL, and repeats cleanly', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1', title: 'Notes' }),
    makePage({ id: PAGE_UUID }),
  ]);

  const bySlug = resultOf(await server.call('update_favorite', { type: 'page', pageId: 'Sp1', favorite: true }));
  assert.deepEqual(bySlug, { type: 'page', pageId: 'p1', favorite: true });
  const byUrl = resultOf(
    await server.call('update_favorite', { type: 'page', pageId: `${docmost.url}/p/page-Sp1`, favorite: true }),
  );
  assert.deepEqual(byUrl, { type: 'page', pageId: 'p1', favorite: true });
  const listed = resultOf(await server.call('list_favorites', { type: 'page' }));
  assert.deepEqual(
    listed.favorites.map((item: { id: string }) => item.id),
    ['p1'],
  );

  const byUuid = resultOf(await server.call('update_favorite', { type: 'page', pageId: PAGE_UUID, favorite: true }));
  assert.deepEqual(byUuid, { type: 'page', pageId: PAGE_UUID, favorite: true });
  const space = resultOf(await server.call('update_favorite', { type: 'space', spaceId: SPACE_ID, favorite: true }));
  assert.deepEqual(space, { type: 'space', spaceId: SPACE_ID, favorite: true });
  const spaceAgain = resultOf(
    await server.call('update_favorite', { type: 'space', spaceId: SPACE_ID, favorite: true }),
  );
  assert.deepEqual(spaceAgain, { type: 'space', spaceId: SPACE_ID, favorite: true });

  const both = resultOf(await server.call('list_favorites'));
  assert.deepEqual(
    both.favorites.map((item: { type: string; id: string }) => [item.type, item.id]).sort(),
    [
      ['page', PAGE_UUID],
      ['page', 'p1'],
      ['space', SPACE_ID],
    ].sort(),
  );

  const removed = resultOf(await server.call('update_favorite', { type: 'page', pageId: 'p1', favorite: false }));
  assert.deepEqual(removed, { type: 'page', pageId: 'p1', favorite: false });
  const removedAgain = resultOf(await server.call('update_favorite', { type: 'page', pageId: 'p1', favorite: false }));
  assert.deepEqual(removedAgain, { type: 'page', pageId: 'p1', favorite: false });
  const removedSpace = resultOf(
    await server.call('update_favorite', { type: 'space', spaceId: SPACE_ID, favorite: false }),
  );
  assert.equal(removedSpace.favorite, false);

  const left = resultOf(await server.call('list_favorites'));
  assert.deepEqual(
    left.favorites.map((item: { id: string }) => item.id),
    [PAGE_UUID],
  );

  assert.deepEqual(
    docmost.requests
      .filter((entry) => entry.endpoint === '/favorites/add' || entry.endpoint === '/favorites/remove')
      .map((entry) => [entry.endpoint, entry.body]),
    [
      ['/favorites/add', { type: 'page', pageId: 'p1' }],
      ['/favorites/add', { type: 'page', pageId: 'p1' }],
      ['/favorites/add', { type: 'page', pageId: PAGE_UUID }],
      ['/favorites/add', { type: 'space', spaceId: SPACE_ID }],
      ['/favorites/add', { type: 'space', spaceId: SPACE_ID }],
      ['/favorites/remove', { type: 'page', pageId: 'p1' }],
      ['/favorites/remove', { type: 'page', pageId: 'p1' }],
      ['/favorites/remove', { type: 'space', spaceId: SPACE_ID }],
    ],
  );
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint === '/pages/info' && entry.body.pageId === PAGE_UUID),
    false,
  );
});

test('refuses a favorite whose type does not match the id', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const cases: [Record<string, unknown>, string][] = [
    [{ type: 'page', spaceId: SPACE_ID, favorite: true }, 'A page favorite takes pageId and not spaceId.'],
    [
      { type: 'page', pageId: 'p1', spaceId: SPACE_ID, favorite: true },
      'A page favorite takes pageId and not spaceId.',
    ],
    [{ type: 'page', favorite: false }, 'A page favorite takes pageId and not spaceId.'],
    [{ type: 'space', pageId: 'p1', favorite: true }, 'A space favorite takes spaceId and not pageId.'],
    [
      { type: 'space', pageId: 'p1', spaceId: SPACE_ID, favorite: false },
      'A space favorite takes spaceId and not pageId.',
    ],
    [{ type: 'space', favorite: true }, 'A space favorite takes spaceId and not pageId.'],
  ];
  for (const [args, message] of cases) {
    const result = await server.call('update_favorite', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(result.text, message);
  }
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint.startsWith('/favorites')),
    false,
  );
});

test('reports no access as 403 and a missing page or space as 404', async (t) => {
  const { docmost, server } = await startHarness(t, [
    makePage({ id: 'p1' }),
    makePage({ id: 'secret', spaceId: 'hidden-space' }),
  ]);

  const forbidden = await server.call('update_favorite', { type: 'page', pageId: 'secret', favorite: true });
  assert.equal(forbidden.isError, true);
  assert.equal(forbidden.text, 'Docmost /favorites/add failed (403): Forbidden');

  const missingPage = await server.call('update_favorite', {
    type: 'page',
    pageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    favorite: true,
  });
  assert.equal(missingPage.isError, true);
  assert.equal(missingPage.text, 'Docmost /favorites/add failed (404): Page not found');

  const missingSlug = await server.call('update_favorite', { type: 'page', pageId: 'no-such-page', favorite: false });
  assert.equal(missingSlug.isError, true);
  assert.equal(missingSlug.text, 'Docmost /pages/info failed (404): Page not found');

  const missingSpace = await server.call('update_favorite', {
    type: 'space',
    spaceId: 'missing-space',
    favorite: false,
  });
  assert.equal(missingSpace.isError, true);
  assert.equal(missingSpace.text, 'Docmost /favorites/remove failed (404): Space not found');

  docmost.failEndpoint('/favorites/add', 403, 'Forbidden');
  const denied = await server.call('update_favorite', { type: 'space', spaceId: SPACE_ID, favorite: true });
  assert.equal(denied.isError, true);
  assert.equal(denied.text, 'Docmost /favorites/add failed (403): Forbidden');

  const listed = resultOf(await server.call('list_favorites'));
  assert.deepEqual(listed.favorites, []);
});

test('read-only mode keeps list_favorites and hides update_favorite', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })], {
    favorites: [favorite('fav-1', { type: 'page', pageId: 'p1' })],
    env: { DOCMOST_READ_ONLY: 'true' },
  });
  const { tools } = await server.client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.equal(names.includes('list_favorites'), true);
  assert.equal(names.includes('update_favorite'), false);
  assert.equal(tools.find((tool) => tool.name === 'list_favorites')?.annotations?.readOnlyHint, true);

  const listed = resultOf(await server.call('list_favorites'));
  assert.deepEqual(
    listed.favorites.map((item: { id: string }) => item.id),
    ['p1'],
  );
  const hidden = await server.call('update_favorite', { type: 'page', pageId: 'p1', favorite: false });
  assert.equal(hidden.isError, true);
  assert.match(hidden.text, /update_favorite not found/);
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint.startsWith('/favorites/')),
    false,
  );
});
