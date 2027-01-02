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

// The token a mention is written as for Docmost's Markdown parser, with its random part left out.
const TOKEN = '\uE000#0\uE001';

const lastCreated = (docmost: { requests: { endpoint: string; body: Record<string, unknown> }[] }) => {
  const content = docmost.requests.filter((entry) => entry.endpoint === '/pages/create').at(-1)?.body.content;
  return typeof content === 'string' ? content.replace(/\uE000[0-9a-f]{12}x(\d+)\uE001/g, '\uE000#$1\uE001') : content;
};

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
  assert.equal(lastCreated(docmost), `${TABLE}\n\n> \`\`\`\n> @[Priya Sharma]\n> \`\`\`\n\nAsk ${TOKEN}.`);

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
    `${TABLE}\n\nRun \`\`echo \` @[Priya Sharma]\`\` and \`first\n@[Priya Sharma] second\`, then ask ${TOKEN}.`,
  );

  // Docmost reads a table row by row, so a stray backtick in one row does not reach into the next.
  resultOf(
    await server.call('create_page', {
      title: 'Rows',
      markdown: '| Name |\n| --- |\n| Ada ` |\n| @[Priya Sharma] ` |',
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(lastCreated(docmost), `| Name |\n| --- |\n| Ada \` |\n| ${TOKEN} \` |`);

  assert.equal(await bodyOf(server, 'p1'), 'Run ``echo ` @Priya Sharma`` and ask @[Priya Sharma].');
});

test('get_page marks the mention node, not typed text that reads the same', async (t) => {
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: 'Literal @Priya Sharma; owner @Priya Sharma.',
        json: doc(paragraph(text('Literal @Priya Sharma; owner '), mention('Priya Sharma', PRIYA.id), text('.'))),
      }),
      // A name that starts another, a name printed with an escape, and a name that runs into the next word.
      makePage({
        id: 'p2',
        markdown: '@Priya Sharma, @Priya Sharma, @dev\\_ops and @Priyanka; not @Priya\\_Sharma or **@Priya** Sharma.',
        json: doc(
          paragraph(
            mention('Priya', 'user-3', 'm1'),
            text(' Sharma, '),
            mention('Priya Sharma', PRIYA.id, 'm2'),
            text(', '),
            mention('dev_ops', 'user-4', 'm3'),
            text(' and '),
            mention('Priya', 'user-3', 'm4'),
            text('nka; not @Priya_Sharma or '),
            text('@Priya', [{ type: 'bold' }]),
            text(' Sharma.'),
          ),
        ),
      }),
      // The export left one of the two mentions out, so the order cannot be trusted: the first match is taken.
      makePage({
        id: 'p3',
        markdown: 'Ask @Priya Sharma.',
        json: doc(
          paragraph(text('Ask '), mention('Priya Sharma', PRIYA.id, 'm1'), mention('Priya Sharma', PRIYA.id, 'm2')),
        ),
      }),
    ],
    { members: [PRIYA] },
  );

  const body = await bodyOf(server, 'p1');
  assert.equal(body, 'Literal @Priya Sharma; owner @[Priya Sharma].');
  assert.equal(
    await bodyOf(server, 'p2'),
    '@[Priya] Sharma, @[Priya Sharma], @[dev_ops] and @[Priya]nka; not @Priya\\_Sharma or **@Priya** Sharma.',
  );
  assert.equal(await bodyOf(server, 'p3'), 'Ask @[Priya Sharma].');

  resultOf(await server.call('update_page', { pageId: 'p1', markdown: body }));
  assert.deepEqual(
    docmost.page('p1')?.json?.content?.[0]?.content?.map((node) => node.text ?? node.attrs?.entityId),
    ['Literal @Priya Sharma; owner ', PRIYA.id, '.'],
  );
});

test('rewriting a body keeps the account each stored mention points to', async (t) => {
  const formerId = 'user-9';
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: 'Ask @Priya Sharma today.',
        json: doc(paragraph(text('Ask '), mention('Priya Sharma', formerId), text(' today.'))),
      }),
      makePage({
        id: 'p2',
        markdown: '# Owners\n\nOwner: @Priya Sharma.\n\n# Notes\n\nNone.',
        json: doc(
          { type: 'heading', attrs: { level: 1 }, content: [text('Owners')] },
          paragraph(text('Owner: '), mention('Priya Sharma', formerId), text('.')),
          { type: 'heading', attrs: { level: 1 }, content: [text('Notes')] },
          paragraph(text('None.')),
        ),
      }),
      makePage({
        id: 'p3',
        markdown: '@Priya Sharma and @Priya Sharma',
        json: doc(
          paragraph(mention('Priya Sharma', PRIYA.id, 'm1'), text(' and '), mention('Priya Sharma', formerId, 'm2')),
        ),
      }),
    ],
    // The account the pages mention no longer carries the name; another member does.
    { members: [PRIYA] },
  );
  const entityIds = (pageId: string) => mentionsIn(docmost.page(pageId)?.json).map((node) => node.attrs?.entityId);

  resultOf(await server.call('update_page', { pageId: 'p1', markdown: `${await bodyOf(server, 'p1')}\n\nDone.` }));
  assert.deepEqual(entityIds('p1'), [formerId]);
  assert.deepEqual(lookups(docmost), []);

  // One mention more than the page held: it cannot be told from the stored one, whose account differs.
  const writes = docmost.writes().length;
  refusal(
    await server.call('update_page', { pageId: 'p1', markdown: 'Ask @[Priya Sharma] today.\n\nAlso @[Priya Sharma].' }),
    /mentions an account as "@\[Priya Sharma\]" that is not the member now named that.*Nothing changed\./,
  );
  assert.equal(docmost.writes().length, writes);

  resultOf(
    await server.call('update_page', { pageId: 'p2', heading: 'Owners', markdown: 'Owned by @[Priya Sharma].' }),
  );
  docmost.saveLive('p2');
  assert.deepEqual(entityIds('p2'), [formerId]);

  // A mention added outside the section that held the stored one is a new mention of the member named so now.
  resultOf(await server.call('update_page', { pageId: 'p2', heading: 'Notes', markdown: 'Ask @[Priya Sharma].' }));
  docmost.saveLive('p2');
  assert.deepEqual(entityIds('p2'), [formerId, PRIYA.id]);

  refusal(
    await server.call('update_page', { pageId: 'p3', markdown: '@[Priya Sharma] and @[Priya Sharma]' }),
    /mentions different members as "@\[Priya Sharma\]", and Markdown cannot tell them apart\. Nothing changed\./,
  );
  assert.deepEqual(entityIds('p3'), [PRIYA.id, formerId]);
});

test('a body with a mention and inline Markdown only Docmost reads goes to its parser', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });
  const formatOf = async (markdown: string) => {
    resultOf(await server.call('create_page', { title: 'Plan', markdown, spaceId: SPACE_ID }));
    return docmost.requests.filter((entry) => entry.endpoint === '/pages/create').at(-1)?.body.format;
  };

  assert.equal(await formatOf('Owner @[Priya Sharma]. Formula $x$.'), 'markdown');
  assert.equal(lastCreated(docmost), `Owner ${TOKEN}. Formula $x$.`);
  for (const inline of [
    'An <u>underlined</u> word.',
    'Fish &amp; chips.',
    'A note[^1].',
    '==Marked==.',
    'See https://example.com/docs.',
    'See www.example.com.',
    'A [link](https://example.com "Title").',
    'A [link][docs].',
  ]) {
    assert.equal(await formatOf(`Owner @[Priya Sharma]. ${inline}`), 'markdown', inline);
  }
  assert.equal(
    await formatOf('Owner @[Priya Sharma]. A [link](https://example.com), <https://example.com> and `$x$`.'),
    'json',
  );
  for (const page of docmost.pages()) {
    docmost.saveLive(page.id);
    assert.equal(mentionsIn(page.json).length, 1, page.markdown);
    assert.equal(JSON.stringify(page.json).includes('\uE000'), false, page.markdown);
  }
});

test('text saved without its mentions comes back with the page and what was left undone', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', markdown: 'Intro.' })], {
    members: [PRIYA],
    collabUrl: await closedPortUrl(),
  });
  const markdown = `${TABLE}\n\nAsk @[Priya Sharma].`;

  docmost.failEndpoint('/pages/update', 500, 'Docmost is restarting');
  const created = resultOf(await server.call('create_page', { title: 'Plan', markdown, spaceId: SPACE_ID }));
  assert.match(
    created.mentionsFailed,
    /^The text was saved to page created2, but its mentions were not made: .+\. A placeholder between the characters U\+E000 and U\+E001 stands where each of @\[Priya Sharma\] belongs\. Do not repeat this call/,
  );
  assert.equal(docmost.page(created.id)?.title, 'Plan');
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/create').length, 1);

  docmost.restoreEndpoint('/pages/update');
  docmost.onRequest((request) => {
    if (request.endpoint === '/pages/update') {
      docmost.failEndpoint('/pages/info', 500, 'Docmost is restarting');
    }
  });
  const replaced = resultOf(await server.call('update_page', { pageId: 'p1', markdown, operation: 'replace' }));
  assert.equal(replaced.id, 'p1');
  assert.match(replaced.mentionsFailed, /^The text was saved to page p1, but its mentions were not made: /);
  assert.match(
    replaced.mentionsFailed,
    /on a page whose body update_page refuses to rewrite, put each mention in by hand/,
  );
});

test('an append that needs the live document for its mention is refused when it cannot be opened', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', markdown: 'Intro.' })], {
    members: [PRIYA],
    collabUrl: await closedPortUrl(),
  });

  for (const operation of ['append', 'prepend']) {
    refusal(
      await server.call('update_page', { pageId: 'p1', markdown: `${TABLE}\n\nAsk @[Priya Sharma].`, operation }),
      new RegExp(
        `^Refused: this text mentions a member next to Markdown that only Docmost's own parser reads.* On ${operation} the mention is then made through the page's live document, which could not be opened \\(.+\\)\\. Nothing changed\\.`,
      ),
    );
  }
  assert.equal(docmost.writes().length, 0);

  // Without the table the mention goes in as a node, which needs no second step.
  resultOf(await server.call('update_page', { pageId: 'p1', markdown: 'Ask @[Priya Sharma].', operation: 'append' }));
  assert.equal(mentionsIn(docmost.page('p1')?.json).length, 1);
});

test('an append is never followed by a rewrite of the whole page to make its mention', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', markdown: 'Intro.' })], { members: [PRIYA] });
  docmost.setCollabMode('staleLoad');

  const appended = resultOf(
    await server.call('update_page', {
      pageId: 'p1',
      markdown: `${TABLE}\n\nAsk @[Priya Sharma].`,
      operation: 'append',
    }),
  );
  assert.match(
    appended.mentionsFailed,
    /^The text was saved to page p1, but its mentions were not made: the live document did not hold the text that was just written\. /,
  );
  assert.equal(docmost.writes().filter((write) => write.body.operation === 'append').length, 1);
  assert.equal(docmost.writes().filter((write) => write.body.operation === 'replace').length, 0);
});

test('a rewrite Docmost answers without applying is reported, not counted as done', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA], collabUrl: await closedPortUrl() });
  docmost.dropContentUpdates();

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: `${TABLE}\n\nAsk @[Priya Sharma].`,
      spaceId: SPACE_ID,
    }),
  );
  assert.match(
    created.mentionsFailed,
    /its mentions were not made: Docmost answered the rewrite, but the saved page still holds the placeholders\. /,
  );
  assert.equal(JSON.stringify(docmost.page(created.id)?.json).includes('\uE000'), true);
});

test('an escaped \\@[ and an "@" before a link are text, and neither is looked up', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', markdown: 'Intro.' })], {
    members: [PRIYA, { id: 'user-3', name: 'hubber' }],
  });
  const searches = () => docmost.requests.filter((entry) => entry.endpoint === '/search/suggest').length;

  const literal = [
    'Write \\@[Nobody Here] for a mention, like \\@[Priya Sharma].',
    'Thanks @[hubber](https://example.test/hubber) and @[nobody](https://example.test/nobody) and @[x][ref].',
  ].join('\n\n');
  const created = resultOf(await server.call('create_page', { title: 'Notes', markdown: literal, spaceId: SPACE_ID }));
  assert.equal(mentionsIn(docmost.page(created.id)?.json).length, 0);
  resultOf(await server.call('update_page', { pageId: 'p1', markdown: literal, operation: 'append' }));
  resultOf(await server.call('update_page', { pageId: 'p1', markdown: literal, operation: 'replace' }));
  assert.equal(mentionsIn(docmost.page('p1')?.json).length, 0);
  assert.equal(searches(), 0);

  // The same on both ways a mention is written: as a node, and as a token for Docmost's own parser.
  for (const markdown of [
    'Ask @[Priya Sharma], written \\@[Priya Sharma].',
    `${TABLE}\n\nAsk @[Priya Sharma], written \\@[Priya Sharma].`,
  ]) {
    const page = resultOf(await server.call('create_page', { title: 'Mixed', markdown, spaceId: SPACE_ID }));
    assert.equal(page.mentionsFailed, undefined);
    docmost.saveLive(page.id);
    const saved = docmost.page(page.id)?.json;
    assert.equal(mentionsIn(saved).length, 1, markdown);
    assert.equal(JSON.stringify(saved).split('@[Priya Sharma]').length - 1, 1, markdown);
  }

  refusal(
    await server.call('create_page', { title: 'Plan', markdown: 'Hi @[Nobody]', spaceId: SPACE_ID }),
    /no member is named "Nobody"\. Nothing was created\. To write "@\[" as text and not as a mention, put a backslash before the "@" or put it in code\.$/,
  );
});

test('a name typed with combining accents finds the member stored with composed letters', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [{ id: 'user-5', name: 'Jos\u00e9 Ni\u00f1o' }] });

  const created = resultOf(
    await server.call('create_page', { title: 'Plan', markdown: 'Ask @[Jose\u0301 Nin\u0303o].', spaceId: SPACE_ID }),
  );
  assert.deepEqual(
    mentionsIn(docmost.page(created.id)?.json).map((node) => node.attrs?.entityId),
    ['user-5'],
  );
});

test('a member name that reads as Markdown is still made a mention by the Docmost parser', async (t) => {
  const starred = { id: 'user-3', name: 'Priya *Sharma*' };
  const { docmost, server } = await startHarness(t, [], { members: [starred], markdownEmphasis: true });

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: `${TABLE}\n\nAsk @[Priya *Sharma*] and *nobody else*.`,
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(created.mentionsFailed, undefined);
  docmost.saveLive(created.id);
  const saved = docmost.page(created.id)?.json;
  assert.deepEqual(
    mentionsIn(saved).map((node) => [node.attrs?.label, node.attrs?.entityId]),
    [[starred.name, starred.id]],
  );
  assert.equal(JSON.stringify(saved).includes('\uE000'), false);
  assert.equal(JSON.stringify(saved).includes('nobody else'), true);
});

test('mentions are made from the saved page when the live document does not hold the write yet', async (t) => {
  const { docmost, server } = await startHarness(t, [], { members: [PRIYA] });
  docmost.setCollabMode('staleLoad');

  const created = resultOf(
    await server.call('create_page', {
      title: 'Plan',
      markdown: `${TABLE}\n\nAsk @[Priya Sharma].`,
      spaceId: SPACE_ID,
    }),
  );
  assert.equal(created.mentionsFailed, undefined);
  const saved = docmost.page(created.id)?.json;
  assert.equal(mentionsIn(saved).length, 1);
  assert.equal(JSON.stringify(saved).includes('\uE000'), false);
  assert.ok(docmost.writes().some((write) => write.body.format === 'json' && write.body.operation === 'replace'));
});

test('a name in a link address is not taken for the mention that follows it', async (t) => {
  const ALICE = { id: 'user-5', name: 'Alice' };
  const profile = 'https://example.test/@Alice';
  const link = (label: string) => text(label, [{ type: 'link', attrs: { href: profile } }]);
  const { docmost, server } = await startHarness(
    t,
    [
      makePage({
        id: 'p1',
        markdown: `[Contact](${profile}) or <${profile}>, then @Alice.`,
        json: doc(
          paragraph(
            link('Contact'),
            text(' or '),
            link(profile),
            text(', then '),
            mention('Alice', ALICE.id),
            text('.'),
          ),
        ),
      }),
      // The export left one of the two mentions out, so the first place that reads like one is taken: not the address.
      makePage({
        id: 'p2',
        markdown: `[Contact](${profile}) @Alice`,
        json: doc(
          paragraph(link('Contact'), text(' '), mention('Alice', ALICE.id, 'm1'), mention('Alice', ALICE.id, 'm2')),
        ),
      }),
      // The same with a mail address, between "<" and ">" and written out.
      makePage({
        id: 'p3',
        markdown: '<mailto:contact+@Alice.test> or mailto:team+@Alice.test or <xmpp:room+@Alice.test>, then @Alice',
        json: doc(
          paragraph(link('Mail'), text(' '), mention('Alice', ALICE.id, 'm1'), mention('Alice', ALICE.id, 'm2')),
        ),
      }),
      makePage({
        id: 'p4',
        markdown: '<mailto:contact+@Alice.test> and @Alice',
        json: doc(
          paragraph(
            text('mailto:contact+@Alice.test', [{ type: 'link', attrs: { href: 'mailto:contact+@Alice.test' } }]),
            text(' and '),
            mention('Alice', ALICE.id),
          ),
        ),
      }),
    ],
    { members: [ALICE] },
  );

  const body = await bodyOf(server, 'p1');
  assert.equal(body, `[Contact](${profile}) or <${profile}>, then @[Alice].`);
  assert.equal(await bodyOf(server, 'p2'), `[Contact](${profile}) @[Alice]`);
  assert.equal(
    await bodyOf(server, 'p3'),
    '<mailto:contact+@Alice.test> or mailto:team+@Alice.test or <xmpp:room+@Alice.test>, then @[Alice]',
  );
  assert.equal(await bodyOf(server, 'p4'), '<mailto:contact+@Alice.test> and @[Alice]');

  resultOf(await server.call('update_page', { pageId: 'p1', markdown: body }));
  const saved = docmost.page('p1')?.json;
  assert.deepEqual(
    (saved?.content?.[0]?.content ?? []).flatMap((node) => (node.marks ?? []).map((mark) => mark.attrs?.href)),
    [profile, profile],
  );
  assert.deepEqual(
    mentionsIn(saved).map((node) => node.attrs?.entityId),
    [ALICE.id],
  );
});
