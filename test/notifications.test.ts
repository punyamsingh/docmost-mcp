import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT, makePage, SPACE_ID, type FakeNotification } from './fake-docmost.ts';
import { startHarness } from './helpers.ts';

const notice = (id: string, type: string, createdAt: string, readAt?: string): FakeNotification => ({
  id,
  type,
  createdAt,
  readAt: readAt ?? null,
  pageId: 'p1',
  spaceId: SPACE_ID,
  actorId: ACCOUNT.id,
});

const resultOf = (result: { isError: boolean; text: string; structured?: unknown }) => {
  assert.equal(result.isError, false, result.text);
  const parsed = JSON.parse(result.text);
  assert.deepEqual(result.structured, parsed);
  return parsed;
};

const notifications = [
  notice('n1', 'comment.created', '2026-11-20T10:00:00.000Z'),
  notice('n2', 'page.updated', '2026-11-22T10:00:00.000Z'),
  notice('n3', 'page.user_mention', '2026-11-21T10:00:00.000Z', '2026-11-21T11:00:00.000Z'),
];

test('lists notifications newest first, filters by type, and pages with a cursor', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', title: 'Notes' })], { notifications });

  const first = resultOf(await server.call('list_notifications', { limit: 2 }));
  assert.equal(first.unreadCount, 2);
  assert.deepEqual(
    first.notifications.map((item: { id: string; type: string; readAt: string | null }) => [
      item.id,
      item.type,
      item.readAt,
    ]),
    [
      ['n2', 'page.updated', null],
      ['n3', 'page.user_mention', '2026-11-21T11:00:00.000Z'],
    ],
  );
  assert.equal(first.notifications[0].actor, ACCOUNT.name);
  assert.equal(first.notifications[0].page.title, 'Notes');
  assert.equal(first.notifications[0].page.url, `${docmost.url}/p/Sp1`);
  assert.equal(first.notifications[0].space.name, 'General');
  assert.equal(typeof first.nextCursor, 'string');

  const rest = resultOf(await server.call('list_notifications', { limit: 2, cursor: first.nextCursor }));
  assert.deepEqual(
    rest.notifications.map((item: { id: string }) => item.id),
    ['n1'],
  );
  assert.equal(rest.nextCursor, null);

  const updates = resultOf(await server.call('list_notifications', { type: 'updates' }));
  assert.deepEqual(
    updates.notifications.map((item: { id: string }) => item.id),
    ['n2'],
  );
  const direct = resultOf(await server.call('list_notifications', { type: 'direct' }));
  assert.deepEqual(
    direct.notifications.map((item: { type: string }) => item.type),
    ['page.user_mention', 'comment.created'],
  );
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint === '/notifications').map((entry) => entry.body.type ?? null),
    [null, null, 'updates', 'direct'],
  );
});

test('marks selected notifications read, or all of them, and refuses a mixed request', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })], { notifications });

  const marked = resultOf(await server.call('mark_notifications_read', { notificationIds: ['n1', 'n3'] }));
  assert.equal(marked.unreadCount, 1);
  assert.deepEqual(docmost.requests.at(-2)?.body, { notificationIds: ['n1', 'n3'] });
  assert.equal(docmost.requests.at(-2)?.endpoint, '/notifications/mark-read');

  const again = resultOf(await server.call('mark_notifications_read', { notificationIds: ['n1'] }));
  assert.equal(again.unreadCount, 1);

  const all = resultOf(await server.call('mark_notifications_read', { all: true }));
  assert.equal(all.unreadCount, 0);
  assert.equal(docmost.requests.at(-2)?.endpoint, '/notifications/mark-all-read');

  const mixed = await server.call('mark_notifications_read', { notificationIds: ['n2'], all: true });
  assert.equal(mixed.isError, true);
  assert.equal(mixed.text, 'Pass notificationIds, or all: true, and not both.');
  const neither = await server.call('mark_notifications_read');
  assert.equal(neither.text, 'Pass notificationIds, or all: true, and not both.');
});

test('watches and unwatches a page or a space, and reports that on the workspace and the space', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })], { watchedSpaceIds: [SPACE_ID] });

  const workspace = resultOf(await server.call('get_workspace'));
  assert.equal(workspace.spaces[0].watching, true);
  const { space } = resultOf(await server.call('get_workspace', { spaceId: SPACE_ID }));
  assert.equal(space.watching, true);

  const unwatched = resultOf(await server.call('update_space', { spaceId: SPACE_ID, watching: false }));
  assert.deepEqual(unwatched, { id: SPACE_ID, watching: false });
  assert.equal(resultOf(await server.call('get_workspace', { spaceId: SPACE_ID })).space.watching, false);

  const watched = resultOf(await server.call('update_page', { pageId: `${docmost.url}/p/page-Sp1`, watching: true }));
  assert.deepEqual(watched, { id: 'p1', watching: true });
  const stopped = resultOf(await server.call('update_page', { pageId: 'p1', watching: false }));
  assert.deepEqual(stopped, { id: 'p1', watching: false });
  assert.deepEqual(
    docmost.requests
      .filter((entry) => entry.endpoint.endsWith('/watch') || entry.endpoint.endsWith('/unwatch'))
      .map((entry) => [entry.endpoint, entry.body]),
    [
      ['/spaces/unwatch', { spaceId: SPACE_ID }],
      ['/pages/watch', { pageId: 'p1' }],
      ['/pages/unwatch', { pageId: 'p1' }],
    ],
  );

  const both = await server.call('update_page', { pageId: 'p1', watching: true, favorite: true });
  assert.equal(
    both.text,
    'Set watching or favorite in a separate update_page call with only pageId and that one field. Nothing changed.',
  );
  const missing = await server.call('update_page', { pageId: 'missing', watching: true });
  assert.match(missing.text, /Page not found/);
});

test('an older Docmost without watch endpoints still returns the workspace and the space', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  docmost.removeEndpoints('/spaces/watched-ids', '/spaces/watch-status');

  const workspace = resultOf(await server.call('get_workspace'));
  assert.equal(workspace.spaces[0].watching, undefined);
  const { space } = resultOf(await server.call('get_workspace', { spaceId: SPACE_ID }));
  assert.equal(space.watching, undefined);
});

test('a space the account cannot inspect for watches still returns the space', async (t) => {
  const { docmost, server } = await startHarness(t, []);
  docmost.failEndpoint('/spaces/watch-status', 403, 'Forbidden');

  const { space } = resultOf(await server.call('get_workspace', { spaceId: SPACE_ID }));
  assert.equal(space.watching, undefined);
  assert.equal(space.name, 'General');
});

test('get_workspace still answers when the watched spaces cannot be read', async (t) => {
  const { docmost, server } = await startHarness(t, []);
  docmost.failEndpoint('/spaces/watched-ids', 403, 'Forbidden');

  const workspace = resultOf(await server.call('get_workspace'));
  assert.equal(workspace.spaces[0].watching, undefined);
  assert.equal(workspace.spaces[0].name, 'General');
});

test('a watched list Docmost cut short leaves the spaces it does not name without an answer', async (t) => {
  // Docmost returns the first 250 watched spaces and takes no cursor for the rest.
  const { docmost, server } = await startHarness(t, [], {
    spaces: [
      { id: SPACE_ID, name: 'General', slug: 'general' },
      { id: 'space-2', name: 'Second', slug: 'second' },
    ],
  });
  docmost.answerWith('/spaces/watched-ids', { items: [SPACE_ID], meta: { hasNextPage: true, nextCursor: null } });

  const cut = resultOf(await server.call('get_workspace'));
  assert.deepEqual(
    cut.spaces.map((space: { id: string; watching?: boolean }) => [space.id, space.watching]),
    [
      [SPACE_ID, true],
      ['space-2', undefined],
    ],
  );

  docmost.answerWith('/spaces/watched-ids', { items: [SPACE_ID], meta: { hasNextPage: false, nextCursor: null } });
  const whole = resultOf(await server.call('get_workspace'));
  assert.deepEqual(
    whole.spaces.map((space: { id: string; watching?: boolean }) => [space.id, space.watching]),
    [
      [SPACE_ID, true],
      ['space-2', false],
    ],
  );
});

test('a Docmost without notifications, favorites or watching gets a needs-version error', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  docmost.removeEndpoints(
    '/notifications',
    '/notifications/unread-count',
    '/notifications/mark-all-read',
    '/favorites',
    '/favorites/add',
    '/pages/watch',
    '/spaces/watch',
  );

  const calls: [string, Record<string, unknown>, string][] = [
    ['list_notifications', {}, '0.70'],
    ['mark_notifications_read', { all: true }, '0.70'],
    ['update_page', { pageId: 'p1', watching: true }, '0.70'],
    ['update_space', { spaceId: SPACE_ID, watching: true }, '0.80'],
    ['list_favorites', {}, '0.80'],
    ['update_page', { pageId: 'p1', favorite: true }, '0.80'],
    ['update_space', { spaceId: SPACE_ID, favorite: true }, '0.80'],
  ];
  for (const [tool, args, version] of calls) {
    const result = await server.call(tool, args);
    assert.equal(result.isError, true, tool);
    assert.match(
      result.text,
      new RegExp(
        `^This needs Docmost ${version.replace('.', '\\.')} or newer \\(Docmost /\\S+ failed \\(404\\): Cannot POST `,
      ),
      `${tool} ${JSON.stringify(args)}`,
    );
  }
});
