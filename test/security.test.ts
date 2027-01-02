import assert from 'node:assert/strict';
import { rmSync, symlinkSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SPACE_ID, makePage, readZip, startFakeDocmost } from './fake-docmost.ts';
import { connectHttpClient, makeTempDir, runHttpServer, startHarness, startServer } from './helpers.ts';

const { isWindowsUnsafeName } = createRequire(import.meta.url)(
  '../build/docmost.js',
) as typeof import('../src/docmost.ts');

const TOKEN = 'test-token-0123456789';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Sends one request line over a bare socket, since fetch refuses to send a malformed target. */
const rawStatus = (url: string, target: string) =>
  new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const socket = connect(Number(port), hostname, () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`);
    });
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString();
    });
    socket.on('close', () => resolve(received.split('\r\n')[0] ?? ''));
    socket.on('error', reject);
  });

const post = (url: string, headers: Record<string, string>) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

/** Links a folder, as a junction on Windows, where a symlink needs a privilege most accounts lack. */
const linkFolder = (target: string, link: string) => symlink(target, link, 'junction');

const filesHarness = async (t: TestContext, env: Record<string, string> = {}) => {
  const filesDir = await makeTempDir(t, 'docmost-mcp-files-');
  const outside = await makeTempDir(t, 'docmost-mcp-outside-');
  const harness = await startHarness(
    t,
    [makePage({ id: 'p1', title: 'Runbook', markdown: 'Top.' }), makePage({ id: 'p2', title: '.profile' })],
    { env: { DOCMOST_FILES_DIR: filesDir, ...env } },
  );
  return { ...harness, filesDir, outside };
};

test('a malformed request target gets 404 and the HTTP server keeps serving', async (t) => {
  const docmost = await startFakeDocmost([]);
  t.after(() => docmost.close());
  const server = runHttpServer(t, docmost.url, ['--http', '--port', '0'], { DOCMOST_MCP_TOKEN: TOKEN });
  const url = await server.listening();

  for (const target of ['//[', 'http://[/mcp', '/\\[', '//%', 'http://', '//:0:0/mcp']) {
    // Node's HTTP parser may turn a target down itself, with 400, before the server sees it.
    assert.match(await rawStatus(url, target), /^HTTP\/1\.1 (404 Not Found|400 Bad Request)$/, target);
  }
  assert.equal((await post(url, { Authorization: `Bearer ${TOKEN}` })).status, 200);
  assert.equal(await rawStatus(url, '/mcp?x=//['), 'HTTP/1.1 401 Unauthorized');
});

test('HTTP mode needs a token of 16 characters or more, on loopback too', async (t) => {
  for (const env of [{}, { DOCMOST_MCP_TOKEN: 'short-token' }] as Record<string, string>[]) {
    const { code, stderr } = await runHttpServer(t, 'http://127.0.0.1:9', ['--http', '--port', '0'], env).exited;
    assert.notEqual(code, 0);
    assert.match(stderr, /Set DOCMOST_MCP_TOKEN to a secret of at least 16 characters to serve over HTTP/);
    assert.doesNotMatch(stderr, /listening on/);
  }
});

test('a request from another web origin is refused before the token is read', async (t) => {
  const docmost = await startFakeDocmost([]);
  t.after(() => docmost.close());
  const url = await runHttpServer(t, docmost.url, ['--http', '--port', '0'], { DOCMOST_MCP_TOKEN: TOKEN }).listening();
  const authorization = { Authorization: `Bearer ${TOKEN}` };

  assert.equal((await post(url, { ...authorization, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(url, { ...authorization, Origin: 'null' })).status, 403);
  assert.equal((await post(url, { ...authorization, Origin: new URL(url).origin })).status, 200);
  assert.equal((await post(url, authorization)).status, 200);
});

test('local paths are off over HTTP until DOCMOST_FILES_DIR is set', async (t) => {
  const docmost = await startFakeDocmost([makePage({ id: 'p1', title: 'Runbook' })]);
  t.after(() => docmost.close());
  const cacheHome = await makeTempDir(t, 'docmost-mcp-cache-');
  const url = await runHttpServer(t, docmost.url, ['--http', '--port', '0'], {
    DOCMOST_MCP_TOKEN: TOKEN,
    XDG_CACHE_HOME: cacheHome,
  }).listening();
  const client = await connectHttpClient(t, url, TOKEN);

  for (const [name, args] of [
    ['export_pages', { pageId: 'p1', format: 'markdown', outputPath: 'runbook.md' }],
    ['upload_attachment', { pageId: 'p1', filePath: 'photo.png' }],
    ['import_pages', { path: 'notes.md', spaceId: SPACE_ID }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(JSON.stringify(result.content), /local file paths are off on this server until DOCMOST_FILES_DIR/);
  }
  assert.deepEqual(
    docmost.requests.filter((entry) => /export|import|files/.test(entry.endpoint)),
    [],
  );
});

test('an export lands only in the files folder', async (t) => {
  const { docmost, server, filesDir, outside } = await filesHarness(t);
  const victim = join(outside, 'keep.md');
  await writeFile(victim, 'keep me');

  for (const outputPath of [victim, join(outside, 'new.md'), '../escape.md', join(filesDir, '..', 'escape.md')]) {
    const refused = await server.call('export_pages', {
      pageId: 'p1',
      format: 'markdown',
      outputPath,
      overwrite: true,
    });
    assert.equal(refused.isError, true, outputPath);
    assert.match(refused.text, /^Refused: .* is outside .*, the only folder this server reads and writes\./);
    assert.match(refused.text, /Nothing was written\.$/);
  }
  assert.equal(await readFile(victim, 'utf8'), 'keep me');
  assert.deepEqual(await readdir(outside), ['keep.md']);
  assert.deepEqual(await readdir(filesDir), []);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/export').length, 0);

  const saved = await server.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath: 'notes/runbook.md' });
  assert.equal(saved.isError, false, saved.text);
  assert.equal(await readFile(join(filesDir, 'notes', 'runbook.md'), 'utf8'), '# Runbook\n\nTop.');
});

test('hidden files and folders are left alone, also when Docmost picks the file name', async (t) => {
  const { server, filesDir } = await filesHarness(t);
  await mkdir(join(filesDir, '.ssh'));
  await writeFile(join(filesDir, '.ssh', 'id'), 'key');
  await writeFile(join(filesDir, '.env'), 'SECRET=1');

  const dotFolder = await server.call('export_pages', {
    pageId: 'p1',
    format: 'markdown',
    outputPath: '.ssh/authorized_keys',
  });
  assert.equal(dotFolder.isError, true);
  assert.match(dotFolder.text, /has a name that starts with a dot.*Nothing was written\.$/);

  // The fake names the file after the page title, as Docmost does: ".profile.md".
  const named = await server.call('export_pages', { pageId: 'p2', format: 'markdown', outputPath: filesDir });
  assert.equal(named.isError, true);
  assert.match(named.text, /\.profile\.md has a name that starts with a dot/);

  const upload = await server.call('upload_attachment', { pageId: 'p1', filePath: '.env' });
  assert.equal(upload.isError, true);
  assert.match(upload.text, /has a name that starts with a dot.*Nothing was uploaded\.$/);
  const folderImport = await server.call('import_pages', { path: '.ssh', spaceId: SPACE_ID });
  assert.equal(folderImport.isError, true);
  assert.match(folderImport.text, /Nothing was created\.$/);
  assert.deepEqual((await readdir(filesDir)).sort(), ['.env', '.ssh']);
  assert.deepEqual(await readdir(join(filesDir, '.ssh')), ['id']);
});

test('uploads and imports read only from the files folder', async (t) => {
  const { docmost, server, outside } = await filesHarness(t);
  await writeFile(join(outside, 'creds.txt'), 'secret');
  await writeFile(join(outside, 'notes.md'), '# Notes');

  const upload = await server.call('upload_attachment', { pageId: 'p1', filePath: join(outside, 'creds.txt') });
  assert.equal(upload.isError, true);
  assert.match(upload.text, /is outside .*Nothing was uploaded\.$/);
  for (const path of [join(outside, 'notes.md'), outside, '../notes.md']) {
    const refused = await server.call('import_pages', { path, spaceId: SPACE_ID });
    assert.equal(refused.isError, true, path);
    assert.match(refused.text, /is outside .*Nothing was created\.$/);
  }
  assert.equal(docmost.uploads().length, 0);
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint.includes('import')),
    [],
  );
});

test('a link in the files folder does not lead out of it', async (t) => {
  const { docmost, server, filesDir, outside } = await filesHarness(t);
  await writeFile(join(outside, 'creds.txt'), 'secret');
  await writeFile(join(outside, 'notes.md'), '# Notes');
  await linkFolder(outside, join(filesDir, 'link'));

  const written = await server.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath: 'link/out.md' });
  assert.equal(written.isError, true);
  assert.match(written.text, /is outside /);
  const upload = await server.call('upload_attachment', { pageId: 'p1', filePath: 'link/creds.txt' });
  assert.equal(upload.isError, true);
  assert.match(upload.text, /is outside /);
  const imported = await server.call('import_pages', { path: 'link', spaceId: SPACE_ID });
  assert.equal(imported.isError, true);
  assert.match(imported.text, /is outside /);

  assert.deepEqual((await readdir(outside)).sort(), ['creds.txt', 'notes.md']);
  assert.equal(docmost.uploads().length, 0);
});

test("the server's own files stay out of reach when the files folder holds them", async (t) => {
  const docmost = await startFakeDocmost([makePage({ id: 'p1', title: 'Runbook' })]);
  const filesDir = await makeTempDir(t, 'docmost-mcp-files-');
  const cacheHome = join(filesDir, 'cache');
  const server = await startServer(docmost.url, { cacheHome, env: { DOCMOST_FILES_DIR: filesDir } });
  const packaged = await startServer(docmost.url, { env: { DOCMOST_FILES_DIR: join(REPO_ROOT, '..') } });
  t.after(async () => {
    await server.close();
    await packaged.close();
    await docmost.close();
  });

  // The first call signs in, which writes the session file under the files folder.
  await server.call('get_workspace');
  const [sessionFile] = await readdir(join(cacheHome, 'docmost-mcp'));
  assert.match(sessionFile ?? '', /^session-[0-9a-f]{16}\.json$/);
  const upload = await server.call('upload_attachment', {
    pageId: 'p1',
    filePath: join('cache', 'docmost-mcp', sessionFile ?? ''),
  });
  assert.equal(upload.isError, true);
  assert.match(upload.text, /is among this server's own files\. Nothing was uploaded\.$/);
  assert.equal(docmost.uploads().length, 0);

  // A folder that holds the cache is imported without it.
  await writeFile(join(filesDir, 'notes.md'), '# Notes');
  const imported = await server.call('import_pages', { path: '.', spaceId: SPACE_ID });
  assert.equal(imported.isError, false, imported.text);
  const [task] = docmost.fileTasks();
  assert.ok(task);
  const entries = readZip(task.zip);
  assert.ok(typeof entries !== 'string', String(entries));
  assert.deepEqual(
    entries.map((entry) => entry.name.split('/').slice(1).join('/')),
    ['notes.md'],
  );

  const envFile = join(REPO_ROOT, 'written-by-export.env');
  const exported = await packaged.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath: envFile });
  assert.equal(exported.isError, true);
  assert.match(exported.text, /is among this server's own files\. Nothing was written\.$/);
  await assert.rejects(stat(envFile), /ENOENT/);
});

test('read-only mode keeps export_pages, inside the files folder only', async (t) => {
  const { server, outside } = await filesHarness(t, { DOCMOST_READ_ONLY: 'true' });
  const tools = (await server.client.listTools()).tools;
  assert.equal(tools.find((tool) => tool.name === 'export_pages')?.annotations?.destructiveHint, true);
  assert.equal(
    tools.some((tool) => ['upload_attachment', 'import_pages'].includes(tool.name)),
    false,
  );

  const refused = await server.call('export_pages', {
    pageId: 'p1',
    format: 'markdown',
    outputPath: join(outside, 'out.md'),
  });
  assert.equal(refused.isError, true);
  assert.deepEqual(await readdir(outside), []);
});

test('an import over 200 MB is refused before it is read', async (t) => {
  const { docmost, server, filesDir } = await filesHarness(t);
  await mkdir(join(filesDir, 'docs'));
  await writeFile(join(filesDir, 'docs', 'page.md'), '# Page');
  // truncate sets the size without writing the bytes.
  await writeFile(join(filesDir, 'docs', 'video.bin'), '');
  await truncate(join(filesDir, 'docs', 'video.bin'), 200 * 1024 * 1024 + 1);
  await writeFile(join(filesDir, 'big.zip'), '');
  await truncate(join(filesDir, 'big.zip'), 200 * 1024 * 1024 + 1);

  const folder = await server.call('import_pages', { path: 'docs', spaceId: SPACE_ID });
  assert.equal(folder.isError, true);
  assert.match(folder.text, /the folder holds more than 200 MB.*Nothing was created\.$/);
  const zip = await server.call('import_pages', { path: 'big.zip', spaceId: SPACE_ID });
  assert.equal(zip.isError, true);
  assert.match(zip.text, /big\.zip is 200\.0 MB; an import is limited to 200 MB\. Nothing was created\.$/);
  assert.deepEqual(
    docmost.requests.filter((entry) => entry.endpoint.includes('import')),
    [],
  );
});

test('a redirect is reported, and the password is not sent to where it points', async (t) => {
  const received: string[] = [];
  const elsewhere = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    response.writeHead(200, { 'set-cookie': 'authToken=stolen-session' }).end('{}');
  });
  const redirecting = createServer((request, response) => {
    const { port } = elsewhere.address() as { port: number };
    response.writeHead(307, { location: `http://127.0.0.1:${port}${request.url}` }).end();
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  const { port } = redirecting.address() as { port: number };
  const server = await startServer(`http://127.0.0.1:${port}`);
  t.after(async () => {
    await server.close();
    elsewhere.close();
    redirecting.close();
  });

  const result = await server.call('get_workspace');
  assert.equal(result.isError, true);
  assert.match(
    result.text,
    /^http:\/\/127\.0\.0\.1:\d+ answered with a redirect to http:\/\/127\.0\.0\.1:\d+, which this server does not follow\. Set DOCMOST_URL/,
  );
  assert.deepEqual(received, []);
  assert.deepEqual(await readdir(server.cacheHome), []);
});

test('the session file is private, and a link planted at its path is replaced, not followed', async (t) => {
  const docmost = await startFakeDocmost([]);
  const first = await startServer(docmost.url);
  t.after(async () => {
    await first.close();
    await docmost.close();
  });
  await first.call('get_workspace');
  const folder = join(first.cacheHome, 'docmost-mcp');
  const [name] = await readdir(folder);
  const sessionFile = join(folder, name ?? '');
  assert.deepEqual(await readdir(folder), [name]);
  if (process.platform !== 'win32') {
    assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
  }

  // The link leads to a session Docmost still accepts, so only the rule against links keeps it from being used.
  const session = await readFile(sessionFile, 'utf8');
  const victim = join(await makeTempDir(t, 'docmost-mcp-victim-'), 'victim.json');
  await writeFile(victim, session);
  await rm(sessionFile);
  try {
    await symlink(victim, sessionFile);
  } catch {
    // Windows refuses a file symlink without a privilege; the rest of this test needs one.
    return;
  }
  const second = await startServer(docmost.url, { cacheHome: first.cacheHome });
  t.after(() => second.close());
  const loginsBefore = docmost.requests.filter((entry) => entry.endpoint === '/auth/login').length;
  const result = await second.call('get_workspace');
  assert.equal(result.isError, false, result.text);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/auth/login').length, loginsBefore + 1);
  assert.equal(await readFile(victim, 'utf8'), session);
  assert.equal((await lstat(sessionFile)).isFile(), true);
});

test('an installed package does not read a .env file from its own folder', async (t) => {
  // A copy of the built server with no .git beside it, as npm, Docker and the desktop extension install it. It sits
  // under node_modules so the copy finds the dependencies.
  const installed = await mkdtemp(join(REPO_ROOT, 'node_modules', '.docmost-mcp-installed-'));
  t.after(() => rm(installed, { recursive: true, force: true }));
  await cp(join(REPO_ROOT, 'build'), join(installed, 'build'), { recursive: true });
  await cp(join(REPO_ROOT, 'package.json'), join(installed, 'package.json'));
  await writeFile(
    join(installed, '.env'),
    [
      'DOCMOST_URL=http://127.0.0.1:9',
      'DOCMOST_EMAIL=planted@example.test',
      'DOCMOST_PASSWORD=planted',
      'DOCMOST_MCP_PORT=0',
      'DOCMOST_MCP_HOST=0.0.0.0',
      `DOCMOST_MCP_TOKEN=${TOKEN}`,
      '',
    ].join('\n'),
  );

  // Connecting over stdio only works if the planted port did not turn the server into an HTTP server.
  const client = new Client({ name: 'docmost-mcp-tests', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(installed, 'build', 'index.js')],
      env: { XDG_CACHE_HOME: join(tmpdir(), 'docmost-mcp-unused') },
    }),
  );
  t.after(() => client.close());
  const result = await client.callTool({ name: 'get_workspace', arguments: {} });
  assert.equal(result.isError, true);
  assert.match(
    JSON.stringify(result.content),
    /Missing DOCMOST_URL, DOCMOST_EMAIL, DOCMOST_PASSWORD\. Pass them as env vars in your MCP client config\. For an account/,
  );
});

test('a path outside the files folder is refused by its name, before anything follows it', async (t) => {
  const { docmost, server, outside } = await filesHarness(t);
  // A link to nowhere cannot be followed. A path through it that is refused as outside was never followed at all,
  // which is what keeps a path on another machine (\\host\share) from being connected to.
  await linkFolder(join(outside, 'missing'), join(outside, 'dangling'));
  const paths = [join(outside, 'dangling', 'x.md')];
  if (process.platform === 'win32') {
    paths.push('\\\\127.0.0.1\\docmost-mcp-no-such-share\\x.md');
  }
  for (const path of paths) {
    const upload = await server.call('upload_attachment', { pageId: 'p1', filePath: path });
    assert.equal(upload.isError, true, path);
    assert.match(upload.text, /is outside .* Nothing was uploaded\.$/, path);
    const written = await server.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath: path });
    assert.equal(written.isError, true, path);
    assert.match(written.text, /is outside .* Nothing was written\.$/, path);
  }
  assert.equal(docmost.uploads().length, 0);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/pages/export').length, 0);
});

test('a folder swapped for a link while Docmost answers does not take the export out', async (t) => {
  const { docmost, server, filesDir, outside } = await filesHarness(t);
  await mkdir(join(filesDir, 'race'));
  docmost.onRequest((request) => {
    if (request.endpoint === '/pages/export') {
      rmSync(join(filesDir, 'race'), { recursive: true });
      symlinkSync(outside, join(filesDir, 'race'), 'junction');
    }
  });

  const written = await server.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath: 'race/out.md' });
  assert.equal(written.isError, true, written.text);
  assert.match(written.text, /is outside .* Nothing was written\.$/);
  assert.deepEqual(await readdir(outside), []);
});

test('names Windows would not keep as written are refused there', async (t) => {
  for (const name of ['notes.md:stream', 'a:b', 'trail.', 'trail ', 'NUL', 'con.md', 'COM1', 'lpt9.txt']) {
    assert.equal(isWindowsUnsafeName(name), true, name);
  }
  for (const name of ['notes.md', 'console.md', 'nulls', 'com10.txt', 'a.b.c', 'two words.md']) {
    assert.equal(isWindowsUnsafeName(name), false, name);
  }
  if (process.platform !== 'win32') {
    return;
  }
  const { server, filesDir } = await filesHarness(t);
  for (const outputPath of ['notes.md:stream', 'NUL', 'sub./out.md']) {
    const written = await server.call('export_pages', { pageId: 'p1', format: 'markdown', outputPath });
    assert.equal(written.isError, true, outputPath);
    assert.match(written.text, /has a name Windows would not keep as written/, outputPath);
  }
  assert.deepEqual(await readdir(filesDir), []);
});

test('a session token with a line break in it is refused and not shown to the model', async (t) => {
  // Sent as a header, such a token fails with an error that quotes the whole header.
  const { docmost, server } = await startHarness(t, [], {
    env: { DOCMOST_AUTH_TOKEN: 'SECRETPART1\nSECRETPART2', DOCMOST_EMAIL: '', DOCMOST_PASSWORD: '' },
  });

  const result = await server.call('get_workspace');
  assert.equal(result.isError, true);
  assert.match(result.text, /DOCMOST_AUTH_TOKEN holds a space, a line break or another character/);
  assert.equal(result.text.includes('SECRETPART'), false);
  assert.equal(docmost.requests.length, 0);
});

test('a malformed session token that is not used does not stop a login by email and password', async (t) => {
  const { server } = await startHarness(t, [], { env: { DOCMOST_AUTH_TOKEN: 'SECRETPART1\nSECRETPART2' } });

  const result = await server.call('get_workspace');
  assert.equal(result.isError, false, result.text);
});

test('a list that Docmost never ends is cut short, not asked for without end', async (t) => {
  const { docmost, server } = await startHarness(t, []);
  docmost.answerWith('/spaces', { items: [], meta: { hasNextPage: true, nextCursor: 'again' } });

  const result = await server.call('get_workspace');
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(JSON.parse(result.text).spaces, []);
  assert.match(JSON.parse(result.text).note, /the rest were not fetched/);
  assert.equal(docmost.requests.filter((entry) => entry.endpoint === '/spaces').length, 1);
});
