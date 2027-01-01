import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { test } from 'node:test';
import { SPACE_ID, makePage } from './fake-docmost.ts';
import { connectHttpClient, runHttpServer, startHarness } from './helpers.ts';

const statusWithHost = (url: string, host: string, token: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    request(url, {
      method: 'POST',
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
    })
      .on('response', (response) => {
        response.resume();
        resolve(response.statusCode);
      })
      .on('error', reject)
      .end(body);
  });

test('lists the 31 tools with their annotations and sends the instructions', async (t) => {
  const { docmost, server } = await startHarness(t, []);
  const { tools } = await server.client.listTools();
  const readOnly = { readOnlyHint: true, openWorldHint: true };
  const write = { readOnlyHint: false, idempotentHint: false, openWorldHint: true };

  assert.deepEqual(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations])), {
    get_workspace: readOnly,
    get_space: readOnly,
    list_members: readOnly,
    list_notifications: readOnly,
    mark_notifications_read: { ...write, destructiveHint: false, idempotentHint: true },
    set_watch: { ...write, destructiveHint: false, idempotentHint: true },
    list_favorites: readOnly,
    update_favorite: { ...write, destructiveHint: false, idempotentHint: true },
    create_space: { ...write, destructiveHint: false },
    update_space: { ...write, destructiveHint: true, idempotentHint: true },
    list_pages: readOnly,
    find_pages: readOnly,
    get_page: readOnly,
    list_page_history: readOnly,
    diff_page_versions: readOnly,
    list_page_links: readOnly,
    create_page: { ...write, destructiveHint: false },
    update_page: { ...write, destructiveHint: true },
    replace_page_text: { ...write, destructiveHint: true },
    move_page: { ...write, destructiveHint: true },
    delete_page: { ...write, destructiveHint: true, idempotentHint: true },
    restore_page: { ...write, destructiveHint: true },
    list_comments: readOnly,
    create_comment: { ...write, destructiveHint: false },
    update_comment: { ...write, destructiveHint: true, idempotentHint: true },
    delete_comment: { ...write, destructiveHint: true },
    upload_attachment: { ...write, destructiveHint: false },
    list_attachments: readOnly,
    delete_attachment: { ...write, destructiveHint: true },
    export_pages: { ...write, destructiveHint: false },
    import_pages: { ...write, destructiveHint: false },
  });
  assert.match(server.client.getInstructions() ?? '', /Read a page with get_page before changing it/);
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(server.client.getServerVersion()?.version, packageJson.version);
  assert.equal(docmost.requests.length, 0);
});

test('every tool but get_page publishes an output schema that allows fields it does not list', async (t) => {
  const { server } = await startHarness(t, []);
  const { tools } = await server.client.listTools();

  assert.deepEqual(
    tools.filter((tool) => tool.outputSchema === undefined).map((tool) => tool.name),
    ['get_page'],
  );
  assert.doesNotMatch(JSON.stringify(tools.map((tool) => tool.outputSchema)), /"additionalProperties":false/);
});

test('results carry their data as structured content too, except get_page and errors', async (t) => {
  const { server } = await startHarness(t, [makePage({ id: 'p1' })]);

  const workspace = await server.call('get_workspace');
  assert.deepEqual(workspace.structured, JSON.parse(workspace.text));

  const pages = await server.call('list_pages', { spaceId: SPACE_ID });
  assert.deepEqual(pages.structured, { pages: JSON.parse(pages.text) });

  const page = await server.call('get_page', { pageId: 'p1' });
  assert.equal(page.isError, false);
  assert.equal(page.structured, undefined);

  const refused = await server.call('list_pages');
  assert.equal(refused.isError, true);
  assert.equal(refused.structured, undefined);
});

test('read-only mode lists only the tools that leave Docmost unchanged, and rejects a bad value', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })], { env: { DOCMOST_READ_ONLY: 'Yes' } });
  const { tools } = await server.client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      'get_workspace',
      'get_space',
      'list_members',
      'list_notifications',
      'list_favorites',
      'list_pages',
      'find_pages',
      'get_page',
      'list_page_history',
      'diff_page_versions',
      'list_page_links',
      'list_comments',
      'list_attachments',
      'export_pages',
    ],
  );
  assert.match(server.client.getInstructions() ?? '', /^Read-only Docmost wiki access/);
  const refused = await server.call('delete_page', { pageId: 'p1' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /delete_page not found/);
  assert.equal(docmost.requests.length, 0);

  const { exited } = runHttpServer(t, docmost.url, [], { DOCMOST_READ_ONLY: 'maybe' });
  const { code, stderr } = await exited;
  assert.notEqual(code, 0);
  assert.match(stderr, /Invalid DOCMOST_READ_ONLY maybe; pass true or false\./);
});

test('serves the same tools over Streamable HTTP with --http, behind the bearer token', async (t) => {
  const { docmost, server } = await startHarness(t, []);
  const token = 'test-token';
  const url = await runHttpServer(t, docmost.url, ['--http', '--port', '0'], { DOCMOST_MCP_TOKEN: token }).listening();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

  const httpClient = await connectHttpClient(t, url, token);
  const toolNames = async (client: typeof httpClient) => (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(await toolNames(httpClient), await toolNames(server.client));
  assert.match(httpClient.getInstructions() ?? '', /Read a page with get_page before changing it/);

  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(url.replace('/mcp', '/other'))).status, 404);
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
  assert.equal(await statusWithHost(url, 'attacker.example', token), 403);
  assert.equal(docmost.requests.length, 0);
});

test('accepts uploads past the transport default of 4 MiB over Streamable HTTP and refuses content over 50 MB', async (t) => {
  const { docmost } = await startHarness(t, [makePage({ id: 'p1' })]);
  const token = 'test-token';
  const url = await runHttpServer(t, docmost.url, ['--http', '--port', '0'], { DOCMOST_MCP_TOKEN: token }).listening();
  const httpClient = await connectHttpClient(t, url, token);
  const bytes = Buffer.alloc(5 * 1024 * 1024, 7);

  const result = await httpClient.callTool({
    name: 'upload_attachment',
    arguments: { pageId: 'p1', fileName: 'scan.bin', content: bytes.toString('base64') },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.equal(docmost.uploads()[0]?.bytes.byteLength, bytes.byteLength);

  const large = await httpClient.callTool({
    name: 'upload_attachment',
    arguments: { pageId: 'p1', fileName: 'large.bin', content: Buffer.alloc(50 * 1024 * 1024 + 3).toString('base64') },
  });
  assert.equal(large.isError, true);
  assert.match(JSON.stringify(large.content), /large\.bin is 50\.0 MB; uploads are limited to 50 MB\./);
  assert.equal(docmost.uploads().length, 1);
});

test('refuses to bind beyond loopback without DOCMOST_MCP_TOKEN', async (t) => {
  const { exited } = runHttpServer(t, 'http://127.0.0.1:9', ['--http', '--port', '0', '--host', '0.0.0.0']);
  const { code, stderr } = await exited;
  assert.notEqual(code, 0);
  assert.match(stderr, /Set DOCMOST_MCP_TOKEN to serve on 0\.0\.0\.0/);
});
