import assert from 'node:assert/strict';
import { mkdir, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { makePage } from './fake-docmost.ts';
import { makeTempDir, startHarness } from './helpers.ts';

const uploadResultSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number(),
  url: z.string(),
  markdown: z.string(),
});

const writeTempFile = async (t: TestContext, name: string, contents: Uint8Array | string) => {
  const directory = await makeTempDir(t, 'docmost-mcp-upload-');
  const filePath = join(directory, name);
  await writeFile(filePath, contents);
  return filePath;
};

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('uploads an image to the page and returns a Markdown image', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const filePath = await writeTempFile(t, 'diagram.png', PNG_BYTES);

  const result = await server.call('upload_attachment', { pageId: 'Sp1', filePath });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(uploadResultSchema.parse(JSON.parse(result.text)), {
    id: 'attachment-1',
    fileName: 'diagram.png',
    mimeType: 'image/png',
    size: PNG_BYTES.byteLength,
    url: `${docmost.url}/api/files/attachment-1/diagram.png`,
    markdown: '![diagram](/api/files/attachment-1/diagram.png)',
  });

  const [upload] = docmost.uploads();
  assert.deepEqual(upload?.fields, ['pageId', 'file']);
  assert.equal(upload?.pageId, 'p1');
  assert.equal(upload?.type, 'image/png');
  assert.deepEqual(upload?.bytes, PNG_BYTES);
});

test('other files come back as a Markdown link with the given text', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const pdfPath = await writeTempFile(t, 'report.pdf', '%PDF-1.4');
  const otherPath = await writeTempFile(t, 'notes.xyz', 'data');

  const pdf = uploadResultSchema.parse(
    JSON.parse(
      (await server.call('upload_attachment', { pageId: 'p1', filePath: pdfPath, altText: 'Q3 [final]' })).text,
    ),
  );
  assert.equal(pdf.mimeType, 'application/pdf');
  assert.equal(pdf.markdown, '[Q3 \\[final\\]](/api/files/attachment-1/report.pdf)');

  const other = uploadResultSchema.parse(
    JSON.parse((await server.call('upload_attachment', { pageId: 'p1', filePath: otherPath })).text),
  );
  assert.equal(other.markdown, '[notes.xyz](/api/files/attachment-2/notes.xyz)');
  assert.equal(docmost.uploads()[1]?.type, 'application/octet-stream');
});

test('refuses a missing path, a directory and a file over 50 MB without uploading', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const directory = await makeTempDir(t, 'docmost-mcp-upload-');
  const folder = join(directory, 'folder');
  await mkdir(folder);
  const largePath = join(directory, 'large.bin');
  await writeFile(largePath, '');
  await truncate(largePath, 50 * 1024 * 1024 + 1);

  const missing = await server.call('upload_attachment', { pageId: 'p1', filePath: join(directory, 'nope.png') });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /^No file at .*nope\.png\.$/);

  const notFile = await server.call('upload_attachment', { pageId: 'p1', filePath: folder });
  assert.equal(notFile.isError, true);
  assert.match(notFile.text, /is not a file\.$/);

  const large = await server.call('upload_attachment', { pageId: 'p1', filePath: largePath });
  assert.equal(large.isError, true);
  assert.match(large.text, /uploads are limited to 50 MB\.$/);

  assert.equal(docmost.uploads().length, 0);
});

test('uploads base64 content under the given file name', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const pdf = new TextEncoder().encode('%PDF-1.4 scanned letter');

  const result = await server.call('upload_attachment', {
    pageId: 'p1',
    fileName: 'uploads/../letter.pdf',
    content: Buffer.from(pdf).toString('base64'),
    altText: 'Original letter',
  });
  assert.equal(result.isError, false, result.text);
  const uploaded = uploadResultSchema.parse(JSON.parse(result.text));
  assert.equal(uploaded.fileName, 'letter.pdf');
  assert.equal(uploaded.mimeType, 'application/pdf');
  assert.equal(uploaded.size, pdf.byteLength);
  assert.equal(uploaded.markdown, '[Original letter](/api/files/attachment-1/letter.pdf)');
  assert.deepEqual(docmost.uploads()[0]?.bytes, pdf);
});

test('refuses content that is not base64 and mixed or missing inputs without uploading', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const filePath = await writeTempFile(t, 'photo.png', PNG_BYTES);
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ fileName: 'a.png', content: 'not base64!' }, /^content is not base64\.$/],
    [{ fileName: 'a.png', content: '====' }, /^content is not base64\.$/],
    [{ fileName: '..', content: 'AAAA' }, /has no file name\.$/],
    [{ filePath, fileName: 'a.png', content: 'AAAA' }, /not both/],
    [{ content: 'AAAA' }, /^Pass filePath, or fileName with content\./],
    [{}, /^Pass filePath, or fileName with content\./],
  ];
  for (const [args, message] of cases) {
    const result = await server.call('upload_attachment', { pageId: 'p1', ...args });
    assert.equal(result.isError, true, JSON.stringify(Object.keys(args)));
    assert.match(result.text, message);
  }
  assert.equal(docmost.uploads().length, 0);
});

test('logs in again and resends the upload when the session expired', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const filePath = await writeTempFile(t, 'photo.jpg', 'jpeg');

  await server.call('get_page', { pageId: 'p1' });
  docmost.revokeTokens();
  const result = await server.call('upload_attachment', { pageId: 'p1', filePath });
  assert.equal(result.isError, false, result.text);
  assert.equal(docmost.loginCount(), 2);
  assert.equal(docmost.uploads()[0]?.type, 'image/jpeg');
});

test('reports Docmost refusing the upload', async (t) => {
  const { server } = await startHarness(t, [makePage({ id: 'p1' })]);
  const filePath = await writeTempFile(t, 'photo.png', PNG_BYTES);

  const result = await server.call('upload_attachment', {
    pageId: '00000000-0000-4000-8000-000000000000',
    filePath,
  });
  assert.equal(result.isError, true);
  assert.equal(result.text, 'Docmost /files/upload failed (404): Page not found');
});

test('lists the files on a page newest first, then deletes one as a space admin', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' }), makePage({ id: 'p2' })]);
  for (const [pageId, name] of [
    ['p1', 'diagram.png'],
    ['p2', 'other.txt'],
    ['p1', 'report.pdf'],
  ] as const) {
    const upload = await server.call('upload_attachment', { pageId, filePath: await writeTempFile(t, name, 'data') });
    assert.equal(upload.isError, false, upload.text);
  }

  const listed = await server.call('list_attachments', { pageId: `${docmost.url}/p/Sp1` });
  assert.equal(listed.isError, false, listed.text);
  assert.deepEqual(JSON.parse(listed.text), {
    attachments: [
      {
        id: 'attachment-3',
        fileName: 'report.pdf',
        mimeType: 'application/pdf',
        size: 4,
        createdAt: '2026-11-25T10:00:03.000Z',
        creator: 'Test Account',
        url: `${docmost.url}/api/files/attachment-3/report.pdf`,
      },
      {
        id: 'attachment-1',
        fileName: 'diagram.png',
        mimeType: 'image/png',
        size: 4,
        createdAt: '2026-11-25T10:00:01.000Z',
        creator: 'Test Account',
        url: `${docmost.url}/api/files/attachment-1/diagram.png`,
      },
    ],
    nextCursor: null,
  });

  const refused = await server.call('delete_attachment', { attachmentId: 'attachment-1' });
  assert.equal(refused.isError, true);
  assert.equal(refused.text, 'Docmost /attachments/delete failed (403): Only space admins can delete files');

  docmost.makeSpaceAdmin();
  const deleted = await server.call('delete_attachment', { attachmentId: 'attachment-1' });
  assert.equal(deleted.isError, false, deleted.text);
  assert.deepEqual(JSON.parse(deleted.text), { id: 'attachment-1', deleted: true });
  const remaining = JSON.parse((await server.call('list_attachments', { pageId: 'p1' })).text);
  assert.deepEqual(
    remaining.attachments.map((attachment: { id: string }) => attachment.id),
    ['attachment-3'],
  );

  const again = await server.call('delete_attachment', { attachmentId: 'attachment-1' });
  assert.equal(again.text, 'Docmost /attachments/delete failed (404): File not found');
});

test('a Docmost without the attachment endpoints gets a needs-version error', async (t) => {
  const { docmost, server } = await startHarness(t, [makePage({ id: 'p1' })]);
  docmost.removeEndpoints('/pages/attachments', '/attachments/delete');

  const listed = await server.call('list_attachments', { pageId: 'p1' });
  assert.equal(listed.isError, true);
  assert.match(listed.text, /^This needs Docmost 0\.96 or newer /);
  const deleted = await server.call('delete_attachment', { attachmentId: 'attachment-1' });
  assert.equal(deleted.isError, true);
  assert.match(deleted.text, /^This needs Docmost 0\.97 or newer /);
});
