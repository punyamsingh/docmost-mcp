import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT, commentMark, doc, makePage, paragraph, SPACE_ID, text, type EditorNode } from './fake-docmost.ts';
import { closedPortUrl, readPageResult, startHarness } from './helpers.ts';

const PRIYA = { id: 'user-2', name: 'Priya Sharma' };
const mention = (label: string, entityId: string, id = 'mention-1'): EditorNode => ({
  type: 'mention',
  attrs: { id, label, entityType: 'user', entityId, creatorId: ACCOUNT.id },
});

const resultOf = (result: { isError: boolean; text: string }) => {
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text);
};

const refusal = (result: { isError: boolean; text: string }, pattern: RegExp) => {
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, pattern);
};

const mentionsIn = (node: EditorNode | null | undefined): EditorNode[] =>
  node === null || node === undefined
    ? []
    : [...(node.type === 'mention' ? [node] : []), ...(node.content ?? []).flatMap(mentionsIn)];

const mentionAttrs = (node: EditorNode | undefined) =>
  node?.attrs === undefined ? undefined : { ...node.attrs, id: 'any' };

const bodyOf = async (
  server: { call: (name: string, args: Record<string, unknown>) => Promise<{ text: string }> },
  pageId: string,
) => readPageResult((await server.call('get_page', { pageId })).text).body;

test('create_page turns @[Full Name] into a mention and get_page reads it back', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: 'Ask @[priya sharma] today.',
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(await bodyOf(server, created.id), 'Ask @[Priya Sharma] today.');
  assert.deepEqual(mentionsIn(docmost.page(created.id)?.json).map(mentionAttrs), [
    { id: 'any', label: 'Priya Sharma', entityType: 'user', entityId: PRIYA.id, creatorId: ACCOUNT.id },
  ]);
});

test('update_page replace, append and prepend keep member mentions', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });
  const created = resultOf(await server.call('create_page', { title: 'Plan', markdown: 'Intro.', spaceId: SPACE_ID }));

  resultOf(await server.call('update_page', { pageId: created.id, markdown: 'Ask @[Priya Sharma] today.' }));
  assert.equal(await bodyOf(server, created.id), 'Ask @[Priya Sharma] today.');

  resultOf(
    await server.call('update_page', { pageId: created.id, markdown: 'Thanks @[priya sharma].', operation: 'append' }),
  );
  resultOf(
    await server.call('update_page', { pageId: created.id, markdown: 'Hello @[Priya Sharma].', operation: 'prepend' }),
  );
  assert.equal(
    await bodyOf(server, created.id),
    'Hello @[Priya Sharma].\n\nAsk @[Priya Sharma] today.\n\nThanks @[Priya Sharma].',
  );
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 3);
  assert.equal(new Set(mentionsIn(docmost.page(created.id)?.json).map((node) => node.attrs?.id)).size, 3);
});

test('writing the get_page body back keeps the mention', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });
  const created = resultOf(
    await server.call('create_page', { title: 'Plan', markdown: 'Ask @[Priya Sharma] today.', spaceId: SPACE_ID }),
  );
  const body = await bodyOf(server, created.id);

  resultOf(await server.call('update_page', { pageId: created.id, markdown: `${body}\n\nDone.` }));
  assert.equal(await bodyOf(server, created.id), 'Ask @[Priya Sharma] today.\n\nDone.');
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 1);
});

test('get_page renders a stored member mention as @[Full Name] and leaves email and code alone', async (t) => {
  const stored = mention('Priya Sharma', PRIYA.id);
  const { server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown:
          'Mail ada@example.com or @Priya Sharma.\n\n```\n@[Not A Person]\n@Priya Sharma\n```\n\n`@Priya Sharma`',
        json: doc(
          paragraph(text('Mail ada@example.com or '), stored, text('.')),
          { type: 'codeBlock', attrs: { language: null }, content: [text('@[Not A Person]\n@Priya Sharma')] },
          paragraph(text('@Priya Sharma', [{ type: 'code' }])),
        ),
      }),
    ],
    { members: [PRIYA] },
  );

  assert.equal(
    await bodyOf(server, 'p1'),
    'Mail ada@example.com or @[Priya Sharma].\n\n```\n@[Not A Person]\n@Priya Sharma\n```\n\n`@Priya Sharma`',
  );
});

test('a mention in a heading, a list and bold text is written, and a section edit can add one', async (t) => {
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        json: doc({ type: 'heading', attrs: { level: 2 }, content: [text('Setup')] }, paragraph(text('Old.'))),
      }),
    ],
    { members: [PRIYA] },
  );
  docmost.setCollabMode('notFound');

  const summary = resultOf(
    await server.call('update_page', {
      pageId: 'p1',
      heading: 'setup',
      markdown: 'Ask **@[Priya Sharma]**.\n\n- Ping @[priya sharma]',
    }),
  );
  assert.equal(summary.liveMerge, false);
  assert.equal(summary.blocksAdded, 2);
  const saved = docmost.page('p1')?.json;
  assert.equal(mentionsIn(saved).length, 2);
  assert.deepEqual(mentionAttrs(mentionsIn(saved)[0]), {
    id: 'any',
    label: 'Priya Sharma',
    entityType: 'user',
    entityId: PRIYA.id,
    creatorId: ACCOUNT.id,
  });
  assert.equal(saved?.content?.[1]?.content?.[0]?.marks, undefined);
});

test('a live section edit inserts the mention and leaves a mention outside the section', async (t) => {
  const outside = mention('Priya Sharma', PRIYA.id, 'outside');
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        json: doc(
          paragraph(text('Owner '), outside),
          { type: 'heading', attrs: { level: 2 }, content: [text('Setup')] },
          paragraph(text('Old.')),
        ),
      }),
    ],
    { members: [PRIYA] },
  );

  const summary = resultOf(
    await server.call('update_page', {
      pageId: 'p1',
      heading: '## Setup',
      operation: 'append',
      markdown: 'See @[Priya Sharma].',
    }),
  );
  assert.equal(summary.liveMerge, true);
  docmost.saveLive('p1');
  const saved = mentionsIn(docmost.page('p1')?.json);
  assert.equal(saved.length, 2);
  assert.equal(saved[0]?.attrs?.id, 'outside');
  assert.equal(saved[1]?.attrs?.entityId, PRIYA.id);
});

test('replace_page_text can introduce a mention, and a plain edit beside one keeps it', async (t) => {
  const stored = mention('Priya Sharma', PRIYA.id);
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: 'Hello @Priya Sharma today.',
        json: doc(paragraph(text('Hello '), stored, text(' today.'))),
      }),
    ],
    { members: [PRIYA] },
  );
  docmost.setCollabMode('notFound');

  const introduced = resultOf(
    await server.call('replace_page_text', { pageId: 'p1', oldText: 'Hello', newText: 'Hello @[Priya Sharma],' }),
  );
  assert.equal(introduced.editedInPlace, false);
  assert.equal(await bodyOf(server, 'p1'), 'Hello @[Priya Sharma], @[Priya Sharma] today.');

  const edited = resultOf(
    await server.call('replace_page_text', { pageId: 'p1', oldText: 'today', newText: 'tomorrow' }),
  );
  assert.equal(edited.editedInPlace, true);
  assert.equal(mentionsIn(docmost.page('p1')?.json).length, 2);
  assert.equal(await bodyOf(server, 'p1'), 'Hello @[Priya Sharma], @[Priya Sharma] tomorrow.');
});

test('an unknown, ambiguous or unconfirmable name is refused before a page is written', async (t) => {
  const twin = { id: 'user-3', name: 'Priya Sharma' };
  const { docmost, server } = await startHarness(t, [], {
    members: [PRIYA, twin, { id: 'user-4', name: 'Nobody Else' }],
  });

  refusal(
    await server.call('create_page', { title: 'Plan', markdown: 'Hi @[Nobody]', spaceId: SPACE_ID }),
    /no member is named "Nobody"; closest: Nobody Else\. Nothing was created\./,
  );
  refusal(
    await server.call('create_page', { title: 'Plan', markdown: 'Hi @[Priya Sharma]', spaceId: SPACE_ID }),
    /2 members are named "Priya Sharma", so the mention is ambiguous\. Nothing was created\./,
  );
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint === '/pages/create'),
    false,
  );

  const page = resultOf(await server.call('create_page', { title: 'Plan', markdown: 'Intro.', spaceId: SPACE_ID }));
  const writes = docmost.writes().length;
  refusal(
    await server.call('update_page', { pageId: page.id, markdown: 'Hi @[Nobody]' }),
    /no member is named "Nobody".*Nothing changed\./,
  );
  assert.equal(docmost.writes().length, writes);
});

test('a mention is written once Docmost recovers from a failed account lookup', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });
  const create = () =>
    server.call('create_page', { title: 'Plan', markdown: 'Ask @[Priya Sharma] today.', spaceId: SPACE_ID });

  docmost.failEndpoint('/users/me', 503, 'Service Unavailable');
  refusal(await create(), /Docmost \/users\/me failed \(503\)/);
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint === '/pages/create'),
    false,
  );

  docmost.restoreEndpoint('/users/me');
  const created = resultOf(await create());
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 1);
});

test('a mention is refused when the people search is full, since uniqueness cannot be confirmed', async (t) => {
  const others = Array.from({ length: 99 }, (_, index) => ({ id: `user-sam-${index}`, name: `Sam ${index}` }));
  const { docmost, server } = await startHarness(t, [], { members: [{ id: 'user-sam', name: 'Sam' }, ...others] });

  refusal(
    await server.call('create_page', { title: 'Plan', markdown: '@[Sam]', spaceId: SPACE_ID }),
    /at least 100 members match "Sam".*Nothing was created\./,
  );
  assert.equal(
    docmost.requests.some((entry) => entry.endpoint === '/pages/create'),
    false,
  );
});

test('emails, bare @names and @[text] inside code are not turned into mentions', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown:
        'Mail ada@example.com or ping @someone.\n\n```\n@[Not A Person]\n```\n\nSee `@[Priya Sharma]` and @[Priya Sharma].',
      spaceId: SPACE_ID,
    }),
  );
  const saved = docmost.page(created.id)?.json;
  assert.equal(mentionsIn(saved).length, 1);
  assert.equal(mentionsIn(saved)[0]?.attrs?.entityId, PRIYA.id);
  assert.equal(
    await bodyOf(server, created.id),
    'Mail ada@example.com or ping @someone.\n\n```\n@[Not A Person]\n```\n\nSee `@[Priya Sharma]` and @[Priya Sharma].',
  );
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint === '/search/suggest').map((entry) => entry.body.query),
    ['Priya Sharma'],
  );
});

test('a mention next to a table is spliced in through the live document', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: '| Name | Note |\n| --- | --- |\n| Ada | @[Priya Sharma] |',
      spaceId: SPACE_ID,
    }),
  );
  docmost.saveLive(created.id);
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 1);
  assert.match(await bodyOf(server, created.id), /@\[Priya Sharma\]/);
  assert.equal(JSON.stringify(docmost.page(created.id)?.json).includes('\uE000'), false);
  assert.equal(
    docmost.writes().some((write) => write.body.format === 'json' && write.body.operation === 'replace'),
    false,
  );
});

test('a mention next to a table falls back to the saved page when the live document is unreachable', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA], collabUrl: await closedPortUrl() });

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: '| Name | Note |\n| --- | --- |\n| Ada | @[Priya Sharma] |',
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 1);
  assert.ok(docmost.writes().some((write) => write.body.format === 'json'));
});

test('appending a mention keeps a comment, and a whole-body replace is still refused', async (t) => {
  const commented = text('words', [commentMark('comment-1')]);
  const { docmost, server } = await startHarness(
    t,
    [makePage({ id: 'p1', markdown: 'Some words.', json: doc(paragraph(text('Some '), commented, text('.'))) })],
    { members: [PRIYA] },
  );

  const refused = await server.call('update_page', { pageId: 'p1', markdown: 'Ask @[Priya Sharma].' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /cannot carry \(comment\)/);
  assert.equal(docmost.writes().length, 0);

  resultOf(await server.call('update_page', { pageId: 'p1', markdown: 'Ask @[Priya Sharma].', operation: 'append' }));
  const saved = docmost.page('p1')?.json;
  assert.equal(mentionsIn(saved).length, 1);
  assert.equal(JSON.stringify(saved).includes('comment-1'), true);
});

test('a heading that is itself a mention can be updated by the text get_page shows', async (t) => {
  const stored = mention('Priya Sharma', PRIYA.id);
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: '## Thanks @Priya Sharma\n\nOld.',
        json: doc(
          { type: 'heading', attrs: { level: 2 }, content: [text('Thanks '), stored] },
          paragraph(text('Old.')),
        ),
      }),
    ],
    { members: [PRIYA] },
  );
  docmost.setCollabMode('notFound');
  assert.equal(await bodyOf(server, 'p1'), '## Thanks @[Priya Sharma]\n\nOld.');

  resultOf(
    await server.call('update_page', {
      pageId: 'p1',
      heading: 'Thanks @[Priya Sharma]',
      markdown: 'Updated.',
    }),
  );
  const saved = docmost.page('p1')?.json;
  assert.equal(saved?.content?.[1]?.content?.[0]?.text, 'Updated.');
  assert.equal(mentionsIn(saved?.content?.[0]).length, 1);
});

const codeBlock = (value: string): EditorNode => ({
  type: 'codeBlock',
  attrs: { language: null },
  content: [text(value)],
});

const TABLE = '| Name |\n| --- |\n| Ada |';

const lookups = (docmost: { requests: { endpoint: string; body: Record<string, unknown> }[] }) =>
  docmost.requests.filter((entry) => entry.endpoint === '/search/suggest').map((entry) => entry.body.query);

const lastCreated = (docmost: { requests: { endpoint: string; body: Record<string, unknown> }[] }) =>
  docmost.requests.filter((entry) => entry.endpoint === '/pages/create').at(-1)?.body.content;

test('@[text] in a fence inside a blockquote or a list item is code when written and when read', async (t) => {
  const stored = mention('Priya Sharma', PRIYA.id);
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: '> ```\n> @Priya Sharma\n> ```\n\n- ```\n  @Priya Sharma\n  ```\n\nAsk @Priya Sharma.',
        json: doc(
          { type: 'blockquote', content: [codeBlock('@Priya Sharma')] },
          {
            type: 'bulletList',
            content: [{ type: 'listItem', content: [{ type: 'paragraph' }, codeBlock('@Priya Sharma')] }],
          },
          paragraph(text('Ask '), stored, text('.')),
        ),
      }),
    ],
    { members: [PRIYA] },
  );
  const fences = '> ```\n> @[Nobody]\n> ```\n\n- ```\n  @[Not A Person]\n  ```';

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: `${fences}\n\nAsk @[Priya Sharma].`,
      spaceId: SPACE_ID,
    }),
  );
  assert.deepEqual(lookups(docmost), ['Priya Sharma']);
  const saved = docmost.page(created.id)?.json;
  assert.deepEqual(saved?.content?.[0], { type: 'blockquote', content: [codeBlock('@[Nobody]')] });
  assert.deepEqual(saved?.content?.[1]?.content?.[0]?.content, [{ type: 'paragraph' }, codeBlock('@[Not A Person]')]);
  assert.equal(mentionsIn(saved).length, 1);

  // A table goes to Docmost's own Markdown parser, so the mention is marked in the Markdown that is sent.
  resultOf(
    await server.call('create_page', {
      title: 'Table',
      markdown: `${TABLE}\n\n> \`\`\`\n> @[Priya Sharma]\n> \`\`\`\n\nAsk @[Priya Sharma].`,
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(
    lastCreated(docmost),
    `${TABLE}\n\n> \`\`\`\n> @[Priya Sharma]\n> \`\`\`\n\nAsk \uE000priya sharma\uE001.`,
  );

  assert.equal(
    await bodyOf(server, 'p1'),
    '> ```\n> @Priya Sharma\n> ```\n\n- ```\n  @Priya Sharma\n  ```\n\nAsk @[Priya Sharma].',
  );
});

test('a code span runs to a backtick run of its own length, over single backticks and a line break', async (t) => {
  const stored = mention('Priya Sharma', PRIYA.id);
  const code = (value: string) => text(value, [{ type: 'code' }]);
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: 'Run ``echo ` @Priya Sharma`` and ask @Priya Sharma.',
        json: doc(paragraph(text('Run '), code('echo ` @Priya Sharma'), text(' and ask '), stored, text('.'))),
      }),
    ],
    { members: [PRIYA] },
  );

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: 'Run ``echo ` @[Nobody]`` and `first\n@[Not A Person] second`, then ask @[Priya Sharma].',
      spaceId: SPACE_ID,
    }),
  );
  assert.deepEqual(lookups(docmost), ['Priya Sharma']);
  const inline = docmost.page(created.id)?.json?.content?.[0]?.content ?? [];
  assert.deepEqual(
    inline.map((node) => (node.type === 'mention' ? node.attrs?.label : node)),
    [
      text('Run '),
      code('echo ` @[Nobody]'),
      text(' and '),
      code('first @[Not A Person] second'),
      text(', then ask '),
      'Priya Sharma',
      text('.'),
    ],
  );

  resultOf(
    await server.call('create_page', {
      title: 'Table',
      markdown: `${TABLE}\n\nRun \`\`echo \` @[Priya Sharma]\`\` and \`first\n@[Priya Sharma] second\`, then ask @[Priya Sharma].`,
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(
    lastCreated(docmost),
    `${TABLE}\n\nRun \`\`echo \` @[Priya Sharma]\`\` and \`first\n@[Priya Sharma] second\`, then ask \uE000priya sharma\uE001.`,
  );

  // Docmost reads a table row by row, so a stray backtick in one row does not reach into the next.
  resultOf(
    await server.call('create_page', {
      title: 'Rows',
      markdown: '| Name |\n| --- |\n| Ada ` |\n| @[Priya Sharma] ` |',
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(lastCreated(docmost), '| Name |\n| --- |\n| Ada ` |\n| \uE000priya sharma\uE001 ` |');

  assert.equal(await bodyOf(server, 'p1'), 'Run ``echo ` @Priya Sharma`` and ask @[Priya Sharma].');
});
