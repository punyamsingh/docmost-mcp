import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePage, startFakeDocmost } from './fake-docmost.ts';
import { startHarness, startServer } from './helpers.ts';

const callFiveTimes = (call: () => Promise<{ isError: boolean }>) => Promise.all(Array.from({ length: 5 }, call));

test('parallel calls share one login, and one re-login after the token is revoked', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1', markdown: 'hello' })]);

  const firstCalls = await callFiveTimes(() => server.call('get_page', { pageId: 'p1' }));
  assert.ok(firstCalls.every((result) => !result.isError));
  assert.equal(docmost.loginCount(), 1);

  docmost.revokeTokens();
  const secondCalls = await callFiveTimes(() => server.call('get_page', { pageId: 'p1' }));
  assert.ok(secondCalls.every((result) => !result.isError));
  assert.equal(docmost.loginCount(), 2);
});

test('a failed login is not cached, and the right password then logs in', async (t) => {
  const docmost = await startFakeDocmost([]);
  const wrongServer = await startServer(docmost.url, { password: 'wrong-password' });
  const rightServer = await startServer(docmost.url, { cacheHome: wrongServer.cacheHome });
  t.after(async () => {
    await wrongServer.close();
    await rightServer.close();
    await docmost.close();
  });

  for (const attempt of [1, 2]) {
    const result = await wrongServer.call('get_workspace');
    assert.equal(result.isError, true);
    assert.match(result.text, /Docmost login failed \(401\): Email or password does not match/);
    assert.equal(docmost.loginCount(), attempt);
  }

  const result = await rightServer.call('get_workspace');
  assert.equal(result.isError, false);
  assert.match(result.text, /General/);
  assert.equal(docmost.loginCount(), 3);
});

test('DOCMOST_AUTH_TOKEN signs in without a login, and an expired one says to copy a fresh cookie', async (t) => {
  const docmost = await startFakeDocmost([makePage({ id: 'p1', markdown: 'hello' })]);
  const server = await startServer(docmost.url, {
    env: { DOCMOST_EMAIL: '', DOCMOST_PASSWORD: '', DOCMOST_AUTH_TOKEN: `authToken=${docmost.issueToken()}` },
  });
  t.after(async () => {
    await server.close();
    await docmost.close();
  });

  const page = await server.call('get_page', { pageId: 'p1' });
  assert.equal(page.isError, false, page.text);
  assert.equal(docmost.loginCount(), 0);

  docmost.revokeTokens();
  const expired = await server.call('get_page', { pageId: 'p1' });
  assert.equal(expired.isError, true);
  assert.match(expired.text, /^Docmost rejected DOCMOST_AUTH_TOKEN \(401\): the session has expired or was signed out/);
  assert.equal(docmost.loginCount(), 0);
});

test('an email and password win over a stray token, and neither is refused with what to set', async (t) => {
  const docmost = await startFakeDocmost([]);
  const both = await startServer(docmost.url, { env: { DOCMOST_AUTH_TOKEN: 'not-a-valid-token' } });
  const neither = await startServer(docmost.url, { env: { DOCMOST_EMAIL: '', DOCMOST_PASSWORD: '' } });
  t.after(async () => {
    await both.close();
    await neither.close();
    await docmost.close();
  });

  const spaces = await both.call('get_workspace');
  assert.equal(spaces.isError, false, spaces.text);
  assert.equal(docmost.loginCount(), 1);
  assert.match(
    (await neither.call('get_workspace')).text,
    /^Missing DOCMOST_EMAIL, DOCMOST_PASSWORD\. .* For an account with MFA, set DOCMOST_AUTH_TOKEN instead of the email and password\.$/,
  );
});
