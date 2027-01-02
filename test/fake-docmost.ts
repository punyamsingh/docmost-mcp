import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { basename, extname } from 'node:path';
import { crc32 } from 'node:zlib';
import { Server } from '@hocuspocus/server';
import * as Y from 'yjs';

const editorToMarkdown = createRequire(import.meta.url)('../build/docmost.js').editorToMarkdown as (
  document: EditorNode,
) => string;

export type EditorMark = { type: string; attrs?: Record<string, unknown> };

export type EditorNode = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: EditorMark[];
  content?: EditorNode[];
};

export type FakePage = {
  id: string;
  slugId: string;
  title: string;
  spaceId: string;
  parentPageId: string | null;
  updatedAt: string;
  markdown: string;
  json: EditorNode | null;
  textPieces?: 'run' | 'node';
  position?: string;
  deletedAt?: string | null;
  history?: FakeRevision[];
  labels?: string[];
  links?: string[];
};

export type FakeRevision = { id: string; title: string; content: EditorNode; createdAt: string; authorId: string };

export type FakeMember = { id: string; name: string; email?: string; role?: string };

export type FakeHomePage = { id: string; slugId: string; title?: string | null; icon?: string | null };

export type FakeSpace = {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  visibility?: string;
  memberCount?: number;
  role?: string;
  homePage?: FakeHomePage | null;
};

export type FakeComment = {
  id: string;
  pageId: string;
  parentCommentId: string | null;
  content: unknown;
  selection: string | null;
  type: string;
  creatorId: string;
  resolvedAt: string | null;
  createdAt: string;
  editedAt: string | null;
};

export type FakeNotification = {
  id: string;
  type: string;
  createdAt: string;
  readAt?: string | null;
  pageId?: string | null;
  spaceId?: string | null;
  actorId?: string | null;
};

export type FakeFavorite = {
  id: string;
  type: 'page' | 'space' | 'template';
  pageId?: string | null;
  spaceId?: string | null;
  templateId?: string | null;
  template?: { id: string; title?: string | null; spaceId?: string | null } | null;
};

export type FakeRequest = { endpoint: string; body: Record<string, unknown> };

export type FakeUpload = {
  id: string;
  fields: string[];
  pageId: string;
  fileName: string;
  type: string;
  bytes: Uint8Array;
  createdAt: string;
  deleted?: boolean;
};

export type FakeZipEntry = { name: string; contents: Uint8Array };

export type FakeFileTask = { id: string; status: string; errorMessage: string | null; spaceId: string; zip: Buffer };

export type ImportMode = 'succeed' | 'fail' | 'hang';

// staleLoad: a connection opened after a REST write gets a document that does not hold that write yet.
export type CollabMode =
  | 'normal'
  | 'notFound'
  | 'neverSync'
  | 'rejectToken'
  | 'readOnly'
  | 'neverConfirm'
  | 'staleLoad';

export const EMAIL = 'tester@example.test';
export const PASSWORD = 'correct-password';
export const SPACE_ID = 'space-1';
export const START_TIME = '2026-11-25T10:00:00.000Z';
export const ACCOUNT: FakeMember = { id: 'user-1', name: 'Test Account' };
export const WORKSPACE = { id: 'workspace-1', name: 'Test Workspace' };

// With `emphasis`, *text* becomes its own italic text node, as a Markdown parser splits it.
const paragraphsFrom = (markdown: string, emphasis = false): EditorNode[] =>
  markdown
    .split(/\n{2,}/)
    .filter((block) => block !== '')
    .map((block) => ({
      type: 'paragraph',
      content: emphasis
        ? block
            .split(/(\*[^*\s][^*]*\*)/)
            .filter((piece) => piece !== '')
            .map((piece) =>
              /^\*[^*]+\*$/.test(piece)
                ? { type: 'text', text: piece.slice(1, -1), marks: [{ type: 'italic' }] }
                : { type: 'text', text: piece },
            )
        : [{ type: 'text', text: block }],
    }));

export const text = (value: string, marks?: EditorMark[]): EditorNode => ({
  type: 'text',
  text: value,
  ...(marks ? { marks } : {}),
});
export const paragraph = (...content: EditorNode[]): EditorNode => ({ type: 'paragraph', content });
export const doc = (...content: EditorNode[]): EditorNode => ({ type: 'doc', content });

export const makePage = (fields: Partial<FakePage> & { id: string }): FakePage => ({
  slugId: `S${fields.id}`,
  title: `Page ${fields.id}`,
  spaceId: SPACE_ID,
  parentPageId: null,
  updatedAt: START_TIME,
  markdown: '',
  json: { type: 'doc', content: paragraphsFrom(fields.markdown ?? '') },
  ...fields,
});

export const commentBody = (...paragraphs: string[]) => ({
  type: 'doc',
  content: paragraphs.map((value) => ({ type: 'paragraph', content: [{ type: 'text', text: value }] })),
});

export const makeComment = (fields: Partial<FakeComment> & { id: string; pageId: string }): FakeComment => ({
  parentCommentId: null,
  content: commentBody(`Comment ${fields.id}`),
  selection: null,
  type: 'page',
  creatorId: ACCOUNT.id,
  resolvedAt: null,
  createdAt: START_TIME,
  editedAt: null,
  ...fields,
});

export const commentMark = (commentId: string, resolved = false): EditorMark => ({
  type: 'comment',
  attrs: { commentId, resolved },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isYjsId = (value: unknown): boolean =>
  isRecord(value) && Number.isInteger(value.client) && Number.isInteger(value.clock);

// Docmost's yjsSelectionSchema: all four fields are required, so a short position leaves the comment unanchored.
const isYjsPosition = (value: unknown): boolean =>
  isRecord(value) &&
  isYjsId(value.type) &&
  'tname' in value &&
  (value.tname === null || typeof value.tname === 'string') &&
  'item' in value &&
  (value.item === null || isYjsId(value.item)) &&
  Number.isInteger(value.assoc);

const allTexts = (parent: Y.XmlFragment | Y.XmlElement): Y.XmlText[] =>
  parent
    .toArray()
    .flatMap((child) => (child instanceof Y.XmlText ? [child] : child instanceof Y.XmlElement ? allTexts(child) : []));

const updateCommentMarks = (fragment: Y.XmlFragment, commentId: string, resolved: boolean) => {
  for (const run of allTexts(fragment)) {
    const delta: unknown = run.toDelta();
    let position = 0;
    for (const operation of Array.isArray(delta) ? delta : []) {
      const length = isRecord(operation) && typeof operation.insert === 'string' ? operation.insert.length : 1;
      const mark = isRecord(operation) && isRecord(operation.attributes) ? operation.attributes.comment : undefined;
      if (isRecord(mark) && mark.commentId === commentId) {
        run.format(position, length, { comment: { ...mark, resolved } });
      }
      position += length;
    }
  }
};

const isEditorNode = (value: unknown): value is EditorNode => isRecord(value) && typeof value.type === 'string';

const fillYjs = (parent: Y.XmlFragment | Y.XmlElement, nodes: EditorNode[], pieces: 'run' | 'node') => {
  let run: Y.XmlText | undefined;
  for (const node of nodes) {
    if (node.type === 'text') {
      if (run === undefined || pieces === 'node') {
        run = new Y.XmlText();
        parent.insert(parent.length, [run]);
      }
      const attributes = Object.fromEntries((node.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}]));
      run.insert(run.length, node.text ?? '', attributes);
      continue;
    }
    run = undefined;
    const element = new Y.XmlElement(node.type);
    parent.insert(parent.length, [element]);
    for (const [name, value] of Object.entries(node.attrs ?? {})) {
      Reflect.apply(element.setAttribute, element, [name, value]);
    }
    fillYjs(element, node.content ?? [], pieces);
  }
};

const fromYjs = (parent: Y.XmlFragment | Y.XmlElement): EditorNode[] =>
  parent.toArray().flatMap((child): EditorNode[] => {
    if (child instanceof Y.XmlText) {
      const delta: unknown = child.toDelta();
      return (Array.isArray(delta) ? delta : []).flatMap((operation: unknown) => {
        if (!isRecord(operation) || typeof operation.insert !== 'string') {
          return [];
        }
        const attributes = isRecord(operation.attributes) ? operation.attributes : {};
        const marks = Object.entries(attributes).map(([type, attrs]) =>
          isRecord(attrs) && Object.keys(attrs).length > 0 ? { type, attrs } : { type },
        );
        return [text(operation.insert, marks.length > 0 ? marks : undefined)];
      });
    }
    if (!(child instanceof Y.XmlElement)) {
      return [];
    }
    const attrs = child.getAttributes();
    const content = fromYjs(child);
    return [
      {
        type: child.nodeName,
        ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
        ...(content.length > 0 ? { content } : {}),
      },
    ];
  });

const readVarUint = (bytes: Uint8Array, start: number): [number, number] => {
  let value = 0;
  let shift = 0;
  let position = start;
  for (;;) {
    const byte = bytes[position] ?? 0;
    position += 1;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) {
      return [value, position];
    }
  }
};

const isDocumentUpdate = (message: Uint8Array): boolean => {
  const [nameLength, afterLength] = readVarUint(message, 0);
  const [messageType, afterType] = readVarUint(message, afterLength + nameLength);
  const [syncType] = readVarUint(message, afterType);
  return messageType === 0 && syncType === 2;
};

export const makeZip = (entries: FakeZipEntry[]): Buffer => {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt32LE(crc32(entry.contents), 14);
    header.writeUInt32LE(entry.contents.byteLength, 18);
    header.writeUInt32LE(entry.contents.byteLength, 22);
    header.writeUInt16LE(name.byteLength, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt32LE(crc32(entry.contents), 16);
    record.writeUInt32LE(entry.contents.byteLength, 20);
    record.writeUInt32LE(entry.contents.byteLength, 24);
    record.writeUInt16LE(name.byteLength, 28);
    record.writeUInt32LE(offset, 42);
    parts.push(header, name, Buffer.from(entry.contents));
    central.push(record, name);
    offset += header.byteLength + name.byteLength + entry.contents.byteLength;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    central.reduce((total, part) => total + part.byteLength, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
};

// Reads only uncompressed entries and checks each CRC, so a malformed archive fails the import as yauzl would.
export const readZip = (bytes: Buffer): FakeZipEntry[] | string => {
  const entries: FakeZipEntry[] = [];
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const start = offset + 30 + nameLength + bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const contents = bytes.subarray(start, start + size);
    if (bytes.readUInt16LE(offset + 8) !== 0 || crc32(contents) !== bytes.readUInt32LE(offset + 14)) {
      return `invalid entry ${name}`;
    }
    entries.push({ name, contents });
    offset = start + size;
  }
  return bytes.readUInt32LE(offset) === 0x02014b50 || entries.length === 0 ? entries : 'invalid zip file';
};

const readBody = (request: IncomingMessage) =>
  new Promise<Record<string, unknown>>((resolve) => {
    let rawBody = '';
    request.on('data', (chunk) => {
      rawBody += chunk;
    });
    request.on('end', () => {
      const parsedBody: unknown = rawBody === '' ? {} : JSON.parse(rawBody);
      resolve(isRecord(parsedBody) ? parsedBody : {});
    });
  });

export const startFakeDocmost = async (
  initialPages: FakePage[],
  options: {
    comments?: FakeComment[];
    members?: FakeMember[];
    spaces?: FakeSpace[];
    notifications?: FakeNotification[];
    favorites?: FakeFavorite[];
    watchedSpaceIds?: string[];
    watchedPageIds?: string[];
    sidebarPageSize?: number;
    sidebarWithoutUpdatedAt?: boolean;
    markdownEmphasis?: boolean;
  } = {},
) => {
  const pages = initialPages.map((page) => structuredClone(page));
  const spaces = options.spaces ?? [{ id: SPACE_ID, name: 'General', slug: 'general' }];
  const comments = (options.comments ?? []).map((comment) => structuredClone(comment));
  const notifications = (options.notifications ?? []).map((notification) => structuredClone(notification));
  const favorites = (options.favorites ?? []).map((favorite) => structuredClone(favorite));
  const watchedSpaces = new Set(options.watchedSpaceIds ?? []);
  const watchedPages = new Set(options.watchedPageIds ?? []);
  const members = [{ ...ACCOUNT, email: EMAIL, role: 'owner' }, ...(options.members ?? [])];
  const missingEndpoints = new Set<string>();
  const failingEndpoints = new Map<string, { status: number; message: string }>();
  const cannedAnswers = new Map<string, unknown>();
  let commentMarks: 'apply' | 'drop' = 'apply';
  let spaceAdmin = false;
  const createdSpaceIds = new Set<string>();
  let spaceViewer = false;
  let resolveMode: 'updatesHighlight' | 'leavesHighlight' | 'unlicensed' = 'updatesHighlight';
  const requests: FakeRequest[] = [];
  const uploads: FakeUpload[] = [];
  const validTokens = new Set<string>();
  const collabTokens = new Set<string>();
  const unsavedStates = new Map<string, Uint8Array>();
  const upgradePaths: string[] = [];
  const hanging: (() => void)[] = [];
  let loginCount = 0;
  let collabTokenCount = 0;
  let clock = Date.parse(START_TIME);
  let updateRejection: { status: number; message: string } | undefined;
  let contentUpdates: 'apply' | 'drop' = 'apply';
  let collabMode: CollabMode = 'normal';
  const requestHooks: ((request: FakeRequest) => void)[] = [];
  const fileTasks: FakeFileTask[] = [];
  const importedAttachments: string[] = [];
  let importMode: ImportMode = 'succeed';
  let moveRejection: { status: number; message: string } | undefined;

  const hang = () => new Promise<void>((resolve) => hanging.push(resolve));
  const findPage = (reference: unknown) => pages.find((page) => page.id === reference || page.slugId === reference);

  const pageInfo = (
    { markdown, json, textPieces: _pieces, history: _history, labels: _labels, links: _links, ...fields }: FakePage,
    format: unknown,
  ) => ({
    ...fields,
    content: format === 'markdown' ? markdown : json,
  });

  const subtree = (root: FakePage): FakePage[] => [
    root,
    ...pages.filter((page) => page.parentPageId === root.id).flatMap(subtree),
  ];

  const withoutCommentMarks = (node: EditorNode): EditorNode => {
    const marks = node.marks?.filter((mark) => mark.type !== 'comment');
    const { marks: _marks, content, ...rest } = node;
    return {
      ...rest,
      ...(marks !== undefined && marks.length > 0 ? { marks } : {}),
      ...(content !== undefined ? { content: content.map(withoutCommentMarks) } : {}),
    };
  };

  const duplicate = (root: FakePage, targetSpaceId: string) => {
    const sameSpace = targetSpaceId === root.spaceId;
    const originals = subtree(root).filter((page) => !page.deletedAt);
    const newIds = new Map(originals.map((page) => [page.id, `${page.id}-copy${pages.length + 1}`]));
    const copies = originals.map((page) => ({
      ...structuredClone(page),
      id: newIds.get(page.id) ?? page.id,
      slugId: `S${newIds.get(page.id) ?? page.id}`,
      title: sameSpace && page === root ? `Copy of ${page.title}` : page.title,
      spaceId: targetSpaceId,
      parentPageId:
        page === root ? (sameSpace ? root.parentPageId : null) : (newIds.get(page.parentPageId ?? '') ?? null),
      json: page.json === null ? null : withoutCommentMarks(page.json),
      history: [],
    }));
    pages.splice(sameSpace ? pages.indexOf(root) + 1 : pages.length, 0, ...copies);
    return copies;
  };

  const cursorPage = <Item>(items: Item[], body: Record<string, unknown>, fixedLimit?: number) => {
    const limit = fixedLimit ?? (typeof body.limit === 'number' ? body.limit : 20);
    const start = typeof body.cursor === 'string' ? Number(body.cursor) : 0;
    const hasNextPage = start + limit < items.length;
    return {
      items: items.slice(start, start + limit),
      meta: { hasNextPage, nextCursor: hasNextPage ? String(start + limit) : null },
    };
  };

  const sidebarView = (page: FakePage) => ({
    id: page.id,
    slugId: page.slugId,
    title: page.title,
    spaceId: page.spaceId,
    parentPageId: page.parentPageId,
    hasChildren: pages.some((child) => !child.deletedAt && child.parentPageId === page.id),
    position: page.position,
    ...(options.sidebarWithoutUpdatedAt ? {} : { updatedAt: page.updatedAt }),
  });

  const memberView = (id: string) => members.find((member) => member.id === id) ?? null;

  const workspaceMemberView = (member: FakeMember) => ({
    id: member.id,
    name: member.name,
    email: member.email ?? `${member.id}@example.test`,
    avatarUrl: null,
    role: member.role ?? 'member',
    workspaceId: WORKSPACE.id,
  });

  const normalizeLabel = (name: string) => name.trim().replace(/\s+/g, '-').toLowerCase();

  const labelView = (name: string) => ({
    id: `label-${name}`,
    name,
    type: 'page',
    createdAt: START_TIME,
    updatedAt: START_TIME,
    workspaceId: WORKSPACE.id,
  });

  const linkedPageView = (page: FakePage) => ({
    id: page.id,
    slugId: page.slugId,
    title: page.title,
    icon: null,
    spaceId: page.spaceId,
    updatedAt: page.updatedAt,
    space: spaces.find((space) => space.id === page.spaceId) ?? null,
  });

  const revisionView = (page: FakePage, { content, authorId, ...revision }: FakeRevision) => ({
    ...revision,
    pageId: page.id,
    slugId: page.slugId,
    lastUpdatedBy: memberView(authorId),
    contributors: [memberView(authorId)],
  });

  const byNewest = (first: string, second: string) => Date.parse(second) - Date.parse(first);

  const touch = (page: FakePage) => {
    clock += 1000;
    page.updatedAt = new Date(clock).toISOString();
  };

  const server = new Server({
    port: 0,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    async onRequest({ request, response }) {
      await handleRest(request, response);
      throw null;
    },
    async onUpgrade({ request, socket }) {
      upgradePaths.push(request.url ?? '');
      if (collabMode === 'notFound') {
        socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        throw null;
      }
    },
    async onAuthenticate({ token, connectionConfig }) {
      if (collabMode === 'rejectToken' || !collabTokens.has(token)) {
        throw new Error('Invalid collab token');
      }
      if (collabMode === 'readOnly') {
        connectionConfig.readOnly = true;
      }
    },
    async onLoadDocument({ document, documentName }) {
      if (collabMode === 'neverSync') {
        await hang();
      }
      if (collabMode === 'staleLoad') {
        return;
      }
      const page = findPage(documentName.replace(/^page\./, ''));
      const unsaved = page ? unsavedStates.get(page.id) : undefined;
      if (unsaved !== undefined) {
        Y.applyUpdate(document, unsaved);
      } else if (page?.json) {
        fillYjs(document.getXmlFragment('default'), page.json.content ?? [], page.textPieces ?? 'run');
      }
    },
    async onStoreDocument({ document, documentName }) {
      unsavedStates.set(documentName.replace(/^page\./, ''), Y.encodeStateAsUpdate(document));
    },
    async beforeHandleMessage({ update }) {
      if (collabMode === 'neverConfirm' && isDocumentUpdate(update)) {
        await hang();
      }
    },
  });

  const withLiveDocument = (page: FakePage, change: (fragment: Y.XmlFragment) => void) => {
    const loaded = server.hocuspocus.documents.get(`page.${page.id}`);
    if (loaded !== undefined) {
      loaded.transact(() => change(loaded.getXmlFragment('default')));
      return;
    }
    const unsaved = unsavedStates.get(page.id);
    if (unsaved === undefined) {
      return;
    }
    const detached = new Y.Doc();
    Y.applyUpdate(detached, unsaved);
    change(detached.getXmlFragment('default'));
    unsavedStates.set(page.id, Y.encodeStateAsUpdate(detached));
  };

  const liveJson = (page: FakePage): EditorNode | undefined => {
    let json: EditorNode | undefined;
    withLiveDocument(page, (fragment) => {
      json = doc(...fromYjs(fragment));
    });
    return json;
  };

  const saveLive = (page: FakePage) => {
    const json = liveJson(page);
    if (json !== undefined) {
      page.json = json;
      page.markdown = editorToMarkdown(json);
      touch(page);
    }
  };

  const applyUpdate = (page: FakePage, body: Record<string, unknown>) => {
    if (typeof body.title === 'string') {
      page.title = body.title;
    }
    if (body.content === undefined) {
      return;
    }
    saveLive(page);
    if (body.format === 'json' && isEditorNode(body.content)) {
      const added = body.content.type === 'doc' ? (body.content.content ?? []) : [body.content];
      const existing = page.json?.content ?? [];
      if (body.operation === 'append' || body.operation === 'prepend') {
        const isAppend = body.operation === 'append';
        page.json = doc(...(isAppend ? [...existing, ...added] : [...added, ...existing]));
      } else {
        page.json = body.content.type === 'doc' ? body.content : doc(...added);
      }
      page.markdown = editorToMarkdown(page.json);
    } else if (typeof body.content === 'string') {
      const added = paragraphsFrom(body.content, options.markdownEmphasis);
      const existing = page.json?.content ?? [];
      if (body.operation === 'append' || body.operation === 'prepend') {
        const isAppend = body.operation === 'append';
        page.markdown = isAppend ? `${page.markdown}\n\n${body.content}` : `${body.content}\n\n${page.markdown}`;
        page.json = doc(...(isAppend ? [...existing, ...added] : [...added, ...existing]));
        withLiveDocument(page, (fragment) => {
          const before = fragment.length;
          fillYjs(fragment, added, page.textPieces ?? 'run');
          if (!isAppend) {
            const inserted = fragment
              .toArray()
              .slice(before)
              .flatMap((node) => (node instanceof Y.XmlElement || node instanceof Y.XmlText ? [node.clone()] : []));
            fragment.delete(before, fragment.length - before);
            fragment.insert(0, inserted);
          }
        });
        return;
      }
      page.markdown = body.content;
      page.json = doc(...added);
    }
    const json = page.json;
    withLiveDocument(page, (fragment) => {
      fragment.delete(0, fragment.length);
      fillYjs(fragment, json?.content ?? [], page.textPieces ?? 'run');
    });
  };

  const send = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
  };

  const commentView = (comment: FakeComment) => ({
    ...comment,
    creator: members.find((member) => member.id === comment.creatorId) ?? null,
  });

  const setCommentMark = (page: FakePage, selection: unknown, commentId: string) => {
    if (!isRecord(selection) || !isYjsPosition(selection.anchor) || !isYjsPosition(selection.head)) {
      return;
    }
    withLiveDocument(page, (fragment) => {
      const ydoc = fragment.doc;
      if (ydoc === null) {
        return;
      }
      const [anchor, head] = [selection.anchor, selection.head].map((position) =>
        Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(position), ydoc),
      );
      if (anchor && head && anchor.type === head.type && anchor.type instanceof Y.XmlText) {
        const from = Math.min(anchor.index, head.index);
        anchor.type.format(from, Math.abs(head.index - anchor.index), { comment: { commentId, resolved: false } });
      }
    });
  };

  const handleComment = (endpoint: string, body: Record<string, unknown>, response: ServerResponse) => {
    const comment = comments.find((candidate) => candidate.id === body.commentId);
    if (comment === undefined) {
      send(response, 404, { message: 'Comment not found' });
      return;
    }
    if (endpoint === '/comments/info') {
      send(response, 200, { data: commentView(comment) });
      return;
    }
    if (endpoint === '/comments/update') {
      if (comment.creatorId !== ACCOUNT.id) {
        send(response, 403, { message: 'You can only edit your own comments' });
        return;
      }
      comment.content = typeof body.content === 'string' ? JSON.parse(body.content) : body.content;
      comment.editedAt = new Date(clock).toISOString();
      send(response, 200, { data: commentView(comment) });
      return;
    }
    if (endpoint === '/comments/delete') {
      if (comment.creatorId !== ACCOUNT.id && !spaceAdmin) {
        send(response, 403, { message: 'You can only delete your own comments' });
        return;
      }
      const removed = new Set([
        comment.id,
        ...comments.filter((reply) => reply.parentCommentId === comment.id).map((reply) => reply.id),
      ]);
      comments.splice(0, comments.length, ...comments.filter((candidate) => !removed.has(candidate.id)));
      send(response, 200, {});
      return;
    }
    if (endpoint === '/comments/resolve') {
      if (resolveMode === 'unlicensed') {
        send(response, 403, { message: 'This feature requires a valid license.' });
        return;
      }
      if (comment.parentCommentId !== null) {
        send(response, 400, { message: 'Cannot resolve reply comments' });
        return;
      }
      const resolved = body.resolved === true;
      comment.resolvedAt = resolved ? new Date(clock).toISOString() : null;
      const page = findPage(comment.pageId);
      if (page && resolveMode === 'updatesHighlight') {
        withLiveDocument(page, (fragment) => updateCommentMarks(fragment, comment.id, resolved));
      }
      send(response, 200, { data: commentView(comment) });
      return;
    }
    send(response, 404, { message: `No fake for ${endpoint}` });
  };

  const createComment = (page: FakePage, body: Record<string, unknown>, response: ServerResponse) => {
    if (typeof body.parentCommentId === 'string') {
      const parent = comments.find((candidate) => candidate.id === body.parentCommentId);
      if (parent === undefined || parent.pageId !== page.id) {
        send(response, 400, { message: 'Parent comment not found' });
        return;
      }
      if (parent.parentCommentId !== null) {
        send(response, 400, { message: 'You cannot reply to a reply' });
        return;
      }
    }
    if (typeof body.content !== 'string') {
      send(response, 400, { message: ['content must be a JSON string'] });
      return;
    }
    clock += 1000;
    const comment = makeComment({
      id: `comment-${comments.length + 1}`,
      pageId: page.id,
      parentCommentId: typeof body.parentCommentId === 'string' ? body.parentCommentId : null,
      content: JSON.parse(body.content),
      selection: typeof body.selection === 'string' ? body.selection : null,
      type: typeof body.type === 'string' ? body.type : 'page',
      createdAt: new Date(clock).toISOString(),
    });
    comments.push(comment);
    if (body.yjsSelection !== undefined && commentMarks === 'apply') {
      setCommentMark(page, body.yjsSelection, comment.id);
    }
    send(response, 200, { data: commentView(comment) });
  };

  const handleSpaceWrite = (endpoint: string, body: Record<string, unknown>, response: ServerResponse) => {
    const space = spaces.find((candidate) => candidate.id === body.spaceId);
    if (endpoint === '/spaces/update' && space === undefined) {
      send(response, 404, { message: 'Space not found' });
      return;
    }
    if (endpoint === '/spaces/update' && !spaceAdmin && !createdSpaceIds.has(space?.id ?? '')) {
      send(response, 403, { message: 'Forbidden' });
      return;
    }
    const slug = typeof body.slug === 'string' ? body.slug.toLowerCase() : undefined;
    if (slug !== undefined && spaces.some((other) => other.slug.toLowerCase() === slug)) {
      send(response, 400, { message: 'Space slug exists. Please use a unique space slug' });
      return;
    }
    const fields = {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
    };
    if (space !== undefined) {
      Object.assign(space, fields);
      send(response, 200, { data: { ...space, homePage: null } });
      return;
    }
    const created: FakeSpace = {
      id: `space-${spaces.length + 1}`,
      name: '',
      slug: '',
      description: null,
      ...fields,
    };
    spaces.push(created);
    createdSpaceIds.add(created.id);
    send(response, 200, { data: { ...created, workspaceId: WORKSPACE.id, creatorId: ACCOUNT.id } });
  };

  const notificationView = (notification: FakeNotification) => {
    const page = findPage(notification.pageId);
    const space = spaces.find((candidate) => candidate.id === (notification.spaceId ?? page?.spaceId));
    const actor =
      notification.actorId === undefined || notification.actorId === null ? null : memberView(notification.actorId);
    return {
      id: notification.id,
      type: notification.type,
      createdAt: notification.createdAt,
      readAt: notification.readAt ?? null,
      pageId: notification.pageId ?? null,
      spaceId: notification.spaceId ?? page?.spaceId ?? null,
      actor: actor === null ? null : { id: actor.id, name: actor.name },
      page: page === undefined ? null : { id: page.id, title: page.title, slugId: page.slugId, icon: null },
      space: space === undefined ? null : { id: space.id, name: space.name, slug: space.slug },
    };
  };

  const handleNotifications = (endpoint: string, body: Record<string, unknown>, response: ServerResponse) => {
    if (endpoint === '/notifications/unread-count') {
      send(response, 200, { data: { count: notifications.filter((notification) => !notification.readAt).length } });
      return;
    }
    if (endpoint === '/notifications/mark-all-read' || endpoint === '/notifications/mark-read') {
      const ids = Array.isArray(body.notificationIds) ? body.notificationIds : undefined;
      for (const notification of notifications) {
        if (!notification.readAt && (ids === undefined || ids.includes(notification.id))) {
          notification.readAt = '2026-11-26T12:00:00.000Z';
        }
      }
      send(response, 200, { data: null });
      return;
    }
    const type = typeof body.type === 'string' ? body.type : 'all';
    const visible = notifications
      .filter((notification) =>
        type === 'updates'
          ? notification.type === 'page.updated'
          : type === 'direct'
            ? notification.type !== 'page.updated'
            : true,
      )
      .sort((first, second) => byNewest(first.createdAt, second.createdAt) || second.id.localeCompare(first.id));
    send(response, 200, { data: cursorPage(visible.map(notificationView), body) });
  };

  const memberSpace = (spaceId: string | null | undefined) =>
    spaceId !== undefined && spaceId !== null && spaces.some((space) => space.id === spaceId);

  const visibleFavorite = (favorite: FakeFavorite) => {
    if (favorite.type === 'page') {
      const page = findPage(favorite.pageId);
      return page !== undefined && !page.deletedAt && memberSpace(page.spaceId);
    }
    if (favorite.type === 'space') {
      return memberSpace(favorite.spaceId);
    }
    const templateSpaceId = favorite.template?.spaceId ?? favorite.spaceId;
    return templateSpaceId === undefined || templateSpaceId === null || memberSpace(templateSpaceId);
  };

  const favoriteView = (favorite: FakeFavorite) => {
    const page = favorite.type === 'page' ? findPage(favorite.pageId) : undefined;
    const spaceId =
      favorite.type === 'space'
        ? favorite.spaceId
        : favorite.type === 'page'
          ? page?.spaceId
          : favorite.template?.spaceId;
    const space =
      favorite.type === 'template' ? undefined : spaces.find((candidate) => candidate.id === (spaceId ?? undefined));
    return {
      id: favorite.id,
      type: favorite.type,
      pageId: page?.id ?? favorite.pageId ?? null,
      spaceId: favorite.type === 'space' ? (favorite.spaceId ?? null) : (page?.spaceId ?? null),
      templateId: favorite.templateId ?? favorite.template?.id ?? null,
      userId: ACCOUNT.id,
      workspaceId: WORKSPACE.id,
      createdAt: START_TIME,
      page:
        page === undefined
          ? null
          : { id: page.id, slugId: page.slugId, title: page.title, icon: null, isBase: false, spaceId: page.spaceId },
      space: space === undefined ? null : { id: space.id, name: space.name, slug: space.slug, logo: null },
      template: favorite.type === 'template' ? (favorite.template ?? null) : null,
    };
  };

  const handleFavorites = (endpoint: string, body: Record<string, unknown>, response: ServerResponse) => {
    if (endpoint === '/favorites/add' || endpoint === '/favorites/remove') {
      if (body.type === 'page') {
        if (typeof body.pageId !== 'string') {
          send(response, 400, { message: 'pageId is required' });
          return;
        }
        const page = findPage(body.pageId);
        if (page === undefined || page.deletedAt) {
          send(response, 404, { message: 'Page not found' });
          return;
        }
        if (!memberSpace(page.spaceId)) {
          send(response, 403, { message: 'Forbidden' });
          return;
        }
        const already = favorites.findIndex((favorite) => favorite.type === 'page' && favorite.pageId === page.id);
        if (endpoint === '/favorites/add' && already === -1) {
          favorites.push({ id: `fav-added-${favorites.length + 1}`, type: 'page', pageId: page.id });
        }
        if (endpoint === '/favorites/remove' && already !== -1) {
          favorites.splice(already, 1);
        }
        send(response, 200, { data: null });
        return;
      }
      if (body.type === 'space') {
        if (typeof body.spaceId !== 'string') {
          send(response, 400, { message: 'spaceId is required' });
          return;
        }
        if (!memberSpace(body.spaceId)) {
          send(response, 404, { message: 'Space not found' });
          return;
        }
        const already = favorites.findIndex(
          (favorite) => favorite.type === 'space' && favorite.spaceId === body.spaceId,
        );
        if (endpoint === '/favorites/add' && already === -1) {
          favorites.push({ id: `fav-added-${favorites.length + 1}`, type: 'space', spaceId: body.spaceId });
        }
        if (endpoint === '/favorites/remove' && already !== -1) {
          favorites.splice(already, 1);
        }
        send(response, 200, { data: null });
        return;
      }
      send(response, 400, { message: 'Invalid favorite type' });
      return;
    }
    const type = typeof body.type === 'string' ? body.type : undefined;
    let visible = favorites.filter(visibleFavorite);
    if (type !== undefined) {
      visible = visible.filter((favorite) => favorite.type === type);
    }
    // Docmost's space filter runs only when type is set; a bare spaceId leaves the list unchanged.
    if (type !== undefined && typeof body.spaceId === 'string') {
      const spaceId = body.spaceId;
      visible = visible.filter((favorite) => {
        if (favorite.type === 'page') {
          return findPage(favorite.pageId)?.spaceId === spaceId;
        }
        if (favorite.type === 'space') {
          return favorite.spaceId === spaceId;
        }
        return (favorite.template?.spaceId ?? favorite.spaceId) === spaceId;
      });
    }
    visible.sort((first, second) => second.id.localeCompare(first.id));
    send(response, 200, { data: cursorPage(visible.map(favoriteView), body) });
  };

  const handle = (
    endpoint: string,
    body: Record<string, unknown>,
    token: string | undefined,
    response: ServerResponse,
  ) => {
    if (endpoint === '/auth/login') {
      loginCount += 1;
      if (body.email !== EMAIL || body.password !== PASSWORD) {
        send(response, 401, { message: 'Email or password does not match' });
        return;
      }
      const newToken = `token-${loginCount}`;
      validTokens.add(newToken);
      send(response, 200, { data: {} }, { 'set-cookie': `authToken=${newToken}; Path=/; HttpOnly` });
      return;
    }
    if (token === undefined || !validTokens.has(token)) {
      send(response, 401, { message: 'Unauthorized' });
      return;
    }
    if (endpoint === '/auth/collab-token') {
      collabTokenCount += 1;
      const collabToken = `collab-${collabTokenCount}`;
      collabTokens.add(collabToken);
      send(response, 200, { data: { token: collabToken } });
      return;
    }
    if (endpoint === '/spaces') {
      send(response, 200, { data: cursorPage(spaces, body) });
      return;
    }
    if (endpoint === '/search') {
      const query = typeof body.query === 'string' ? body.query.toLowerCase() : '';
      const limit = typeof body.limit === 'number' ? body.limit : 25;
      const offset = typeof body.offset === 'number' ? body.offset : 0;
      const matches = pages.filter(
        (page) =>
          (body.spaceId === undefined || page.spaceId === body.spaceId) &&
          `${page.title}\n${page.markdown}`.toLowerCase().includes(query),
      );
      send(response, 200, {
        data: {
          items: matches.slice(offset, offset + limit).map((page) => ({
            id: page.id,
            slugId: page.slugId,
            title: page.title,
            parentPageId: page.parentPageId,
            updatedAt: page.updatedAt,
            highlight: `<b>${query}</b>`,
            space: spaces.find((space) => space.id === page.spaceId) ?? null,
          })),
        },
      });
      return;
    }
    if (endpoint === '/pages/sidebar-pages' && body.pageId === undefined) {
      send(response, 200, {
        data: cursorPage(
          pages
            .filter((page) => !page.deletedAt && page.spaceId === body.spaceId && page.parentPageId === null)
            .map(sidebarView),
          body,
          options.sidebarPageSize,
        ),
      });
      return;
    }
    if (endpoint === '/pages/create') {
      const page = makePage({
        id: `created${pages.length + 1}`,
        title: typeof body.title === 'string' ? body.title : '',
        spaceId: typeof body.spaceId === 'string' ? body.spaceId : SPACE_ID,
        parentPageId: typeof body.parentPageId === 'string' ? body.parentPageId : null,
        markdown: typeof body.content === 'string' ? body.content : '',
      });
      if (body.format === 'json' && isEditorNode(body.content)) {
        page.json = body.content.type === 'doc' ? body.content : doc(body.content);
        page.markdown = editorToMarkdown(page.json);
      } else if (typeof body.content === 'string' && options.markdownEmphasis) {
        page.json = doc(...paragraphsFrom(body.content, true));
      }
      touch(page);
      pages.push(page);
      send(response, 200, { data: pageInfo(page, body.format) });
      return;
    }
    if (endpoint === '/search/suggest') {
      const query = typeof body.query === 'string' ? body.query.toLowerCase() : '';
      const users =
        body.includeUsers === true ? members.filter((member) => member.name.toLowerCase().includes(query)) : [];
      send(response, 200, {
        data: { users: users.slice(0, typeof body.limit === 'number' ? body.limit : 10), pages: [] },
      });
      return;
    }
    if (endpoint === '/pages/history/info') {
      const owner = pages.find((candidate) => candidate.history?.some((revision) => revision.id === body.historyId));
      const revision = owner?.history?.find((candidate) => candidate.id === body.historyId);
      if (owner === undefined || revision === undefined) {
        send(response, 404, { message: 'Page history not found' });
        return;
      }
      send(response, 200, { data: { ...revisionView(owner, revision), content: revision.content } });
      return;
    }
    if (endpoint === '/pages/trash') {
      if (spaceViewer) {
        send(response, 403, { message: 'Forbidden' });
        return;
      }
      const trashed = pages
        .filter((page) => page.deletedAt && page.spaceId === body.spaceId && !findPage(page.parentPageId)?.deletedAt)
        .sort((first, second) => byNewest(first.deletedAt ?? '', second.deletedAt ?? ''))
        .map(({ markdown: _markdown, json, textPieces: _pieces, history: _history, ...fields }) => ({
          ...fields,
          content: json,
          deletedBy: ACCOUNT,
          space: spaces.find((space) => space.id === fields.spaceId) ?? null,
        }));
      send(response, 200, { data: cursorPage(trashed, body) });
      return;
    }
    if (endpoint === '/pages/recent') {
      const recent = pages
        .filter((page) => !page.deletedAt && (body.spaceId === undefined || page.spaceId === body.spaceId))
        .sort((first, second) => byNewest(first.updatedAt, second.updatedAt))
        .map(
          ({
            markdown: _markdown,
            json: _json,
            textPieces: _pieces,
            history: _history,
            labels: _labels,
            links: _links,
            ...fields
          }) => ({
            ...fields,
            space: spaces.find((space) => space.id === fields.spaceId) ?? null,
            lastUpdatedBy: ACCOUNT,
          }),
        );
      send(response, 200, { data: cursorPage(recent, body) });
      return;
    }
    if (endpoint === '/users/me') {
      send(response, 200, {
        data: {
          user: { ...workspaceMemberView(members[0] ?? ACCOUNT), locale: 'en-US', settings: null },
          workspace: { ...WORKSPACE, hostname: null, memberCount: members.length },
        },
      });
      return;
    }
    if (endpoint === '/workspace/members') {
      const query = typeof body.query === 'string' ? body.query.toLowerCase() : '';
      const matches = members
        .map(workspaceMemberView)
        .filter((member) => `${member.name}\n${member.email}`.toLowerCase().includes(query))
        .sort((first, second) => first.name.localeCompare(second.name));
      send(response, 200, { data: cursorPage(matches, body) });
      return;
    }
    if (endpoint === '/labels/pages') {
      const name = typeof body.name === 'string' ? normalizeLabel(body.name) : '';
      const labelled = pages
        .filter(
          (page) =>
            !page.deletedAt &&
            (page.labels ?? []).includes(name) &&
            (body.spaceId === undefined || page.spaceId === body.spaceId),
        )
        .sort((first, second) => byNewest(first.updatedAt, second.updatedAt))
        .map((page) => ({ ...linkedPageView(page), labels: (page.labels ?? []).map(labelView) }));
      send(response, 200, { data: cursorPage(labelled, body) });
      return;
    }
    if (endpoint === '/spaces/info') {
      const space = spaces.find((candidate) => candidate.id === body.spaceId);
      send(
        response,
        space === undefined ? 404 : 200,
        space === undefined
          ? { message: 'Space not found' }
          : {
              data: {
                ...space,
                description: space.description ?? null,
                visibility: space.visibility ?? 'open',
                memberCount: space.memberCount ?? members.length,
                membership: { userId: ACCOUNT.id, role: space.role ?? 'admin' },
                homePage: space.homePage ?? null,
              },
            },
      );
      return;
    }
    if (endpoint === '/spaces/create' || endpoint === '/spaces/update') {
      handleSpaceWrite(endpoint, body, response);
      return;
    }
    if (endpoint === '/attachments/delete') {
      const upload = uploads.find((candidate) => candidate.id === body.attachmentId && !candidate.deleted);
      if (upload === undefined) {
        send(response, 404, { message: 'File not found' });
        return;
      }
      if (!spaceAdmin) {
        send(response, 403, { message: 'Only space admins can delete files' });
        return;
      }
      upload.deleted = true;
      send(response, 200, { data: null });
      return;
    }
    if (endpoint === '/spaces/export') {
      const space = spaces.find((candidate) => candidate.id === body.spaceId);
      if (!spaceAdmin) {
        send(response, 403, { message: 'Forbidden' });
        return;
      }
      if (space === undefined) {
        send(response, 404, { message: 'Space not found' });
        return;
      }
      const roots = pages.filter((page) => !page.deletedAt && page.spaceId === space.id && page.parentPageId === null);
      sendFile(response, `${space.name}.zip`, makeZip(roots.flatMap((root) => exportEntries(root, '', body.format))));
      return;
    }
    if (endpoint === '/file-tasks/info') {
      const task = fileTasks.find((candidate) => candidate.id === body.fileTaskId);
      if (task === undefined) {
        send(response, 404, { message: 'File task not found' });
        return;
      }
      if (task.status === 'processing' && importMode !== 'hang') {
        runImport(task);
      }
      send(response, 200, { data: fileTaskView(task) });
      return;
    }
    if (endpoint.startsWith('/comments/') && endpoint !== '/comments/create') {
      handleComment(endpoint, body, response);
      return;
    }
    if (endpoint === '/notifications' || endpoint.startsWith('/notifications/')) {
      handleNotifications(endpoint, body, response);
      return;
    }
    if (endpoint === '/favorites' || endpoint.startsWith('/favorites/')) {
      handleFavorites(endpoint, body, response);
      return;
    }
    if (endpoint === '/spaces/watched-ids') {
      send(response, 200, {
        data: { items: [...watchedSpaces], meta: { hasNextPage: false, nextCursor: null } },
      });
      return;
    }
    if (endpoint === '/spaces/watch' || endpoint === '/spaces/unwatch' || endpoint === '/spaces/watch-status') {
      const space = spaces.find((candidate) => candidate.id === body.spaceId);
      if (space === undefined) {
        send(response, 404, { message: 'Space not found' });
        return;
      }
      if (endpoint === '/spaces/watch') {
        watchedSpaces.add(space.id);
      }
      if (endpoint === '/spaces/unwatch') {
        watchedSpaces.delete(space.id);
      }
      send(response, 200, { data: { watching: watchedSpaces.has(space.id) } });
      return;
    }
    if (endpoint === '/pages/watch' || endpoint === '/pages/unwatch' || endpoint === '/pages/watch-status') {
      const watchedPage = findPage(body.pageId);
      if (watchedPage === undefined) {
        send(response, 404, { message: 'Page not found' });
        return;
      }
      if (endpoint === '/pages/watch') {
        watchedPages.add(watchedPage.id);
      }
      if (endpoint === '/pages/unwatch') {
        watchedPages.delete(watchedPage.id);
      }
      send(response, 200, { data: { watching: watchedPages.has(watchedPage.id) } });
      return;
    }
    const page = findPage(body.pageId);
    if (page === undefined) {
      send(response, 404, { message: 'Page not found' });
      return;
    }
    if (endpoint === '/comments') {
      send(response, 200, {
        data: cursorPage(comments.filter((comment) => comment.pageId === page.id).map(commentView), body),
      });
      return;
    }
    if (endpoint === '/comments/create') {
      createComment(page, body, response);
      return;
    }
    if (endpoint === '/pages/sidebar-pages') {
      send(response, 200, {
        data: cursorPage(
          pages.filter((child) => !child.deletedAt && child.parentPageId === page.id).map(sidebarView),
          body,
          options.sidebarPageSize,
        ),
      });
      return;
    }
    if (endpoint === '/pages/history') {
      const revisions = [...(page.history ?? [])].sort((first, second) => byNewest(first.createdAt, second.createdAt));
      send(response, 200, {
        data: cursorPage(
          revisions.map((revision) => revisionView(page, revision)),
          body,
        ),
      });
      return;
    }
    if (endpoint === '/pages/breadcrumbs') {
      const path: FakePage[] = [];
      for (
        let current = findPage(page.id);
        current !== undefined && !current.deletedAt;
        current = findPage(current.parentPageId)
      ) {
        path.unshift(current);
      }
      send(response, 200, {
        data: path.map(({ id, slugId, title, parentPageId, spaceId }) => ({
          id,
          slugId,
          title,
          parentPageId,
          spaceId,
          hasChildren: pages.some((candidate) => !candidate.deletedAt && candidate.parentPageId === id),
        })),
      });
      return;
    }
    if (endpoint === '/pages/info') {
      send(response, 200, { data: pageInfo(page, body.format) });
      return;
    }
    if (endpoint === '/pages/backlinks') {
      const related = pages.filter((candidate) =>
        body.direction === 'incoming'
          ? (candidate.links ?? []).includes(page.id)
          : (page.links ?? []).includes(candidate.id),
      );
      send(response, 200, {
        data: cursorPage(
          related
            .filter((candidate) => !candidate.deletedAt)
            .sort((first, second) => byNewest(first.updatedAt, second.updatedAt))
            .map(linkedPageView),
          body,
        ),
      });
      return;
    }
    if (endpoint === '/pages/attachments') {
      const attachments = uploads
        .filter((upload) => upload.pageId === page.id && !upload.deleted)
        .sort((first, second) => byNewest(first.createdAt, second.createdAt))
        .map((upload) => ({
          id: upload.id,
          fileName: upload.fileName,
          fileSize: String(upload.bytes.byteLength),
          mimeType: upload.type,
          type: 'file',
          pageId: page.id,
          createdAt: upload.createdAt,
          creator: { id: ACCOUNT.id, name: ACCOUNT.name, avatarUrl: null },
          url: `/api/files/${upload.id}/${encodeURIComponent(upload.fileName)}`,
        }));
      send(response, 200, { data: cursorPage(attachments, body) });
      return;
    }
    if (endpoint === '/pages/labels') {
      send(response, 200, { data: cursorPage((page.labels ?? []).map(labelView), body) });
      return;
    }
    if ((endpoint === '/pages/labels/add' || endpoint === '/pages/labels/remove') && page.deletedAt) {
      send(response, 404, { message: 'Page not found' });
      return;
    }
    if (endpoint === '/pages/labels/add') {
      const names = Array.isArray(body.names) ? body.names.map((name) => normalizeLabel(String(name))) : [];
      if (names.length === 0 || names.length > 25 || names.some((name) => !/^[a-z0-9_-][a-z0-9_~-]*$/.test(name))) {
        send(response, 400, {
          message: ['Label names can only contain letters, numbers, hyphens, underscores, and tildes'],
        });
        return;
      }
      page.labels = [...new Set([...(page.labels ?? []), ...names])];
      send(response, 200, { data: names.map(labelView) });
      return;
    }
    if (endpoint === '/pages/labels/remove') {
      const exists = pages.some((candidate) =>
        (candidate.labels ?? []).some((name) => `label-${name}` === body.labelId),
      );
      if (!exists) {
        send(response, 404, { message: 'Label not found' });
        return;
      }
      page.labels = (page.labels ?? []).filter((name) => `label-${name}` !== body.labelId);
      send(response, 200, {});
      return;
    }
    if (endpoint === '/pages/export') {
      if (page.deletedAt) {
        send(response, 404, { message: 'Page not found' });
        return;
      }
      const entries = exportEntries(page, '', body.format, body.includeChildren === true);
      const [entry] = entries;
      if (body.includeChildren === true || body.includeAttachments === true || entry === undefined) {
        sendFile(response, `${page.title}.zip`, makeZip(entries));
        return;
      }
      sendFile(response, entry.name, Buffer.from(entry.contents));
      return;
    }
    if (endpoint === '/pages/move') {
      if (moveRejection !== undefined) {
        send(response, moveRejection.status, { message: moveRejection.message });
        return;
      }
      const position = typeof body.position === 'string' ? body.position : '';
      if (position.length < 5 || position.length > 12) {
        send(response, 400, { message: ['position must be between 5 and 12 characters'] });
        return;
      }
      const parent = body.parentPageId === null ? undefined : findPage(body.parentPageId);
      if (body.parentPageId !== null && (parent === undefined || parent.deletedAt || parent.spaceId !== page.spaceId)) {
        send(response, 404, { message: 'Parent page not found' });
        return;
      }
      if (parent !== undefined && subtree(page).includes(parent)) {
        send(response, 400, { message: 'A page cannot be moved under its descendant' });
        return;
      }
      page.parentPageId = parent?.id ?? null;
      page.position = position;
      send(response, 200, { success: true, status: 200 });
      return;
    }
    if (endpoint === '/pages/duplicate') {
      if (spaceViewer) {
        send(response, 403, { message: 'Forbidden' });
        return;
      }
      const [copy, ...subpages] = duplicate(page, typeof body.spaceId === 'string' ? body.spaceId : page.spaceId);
      if (copy === undefined) {
        send(response, 404, { message: 'Page to copy not found' });
        return;
      }
      const { content: _content, ...copyInfo } = pageInfo(copy, undefined);
      send(response, 200, {
        data: { ...copyInfo, hasChildren: subpages.length > 0, childPageIds: subpages.map((subpage) => subpage.id) },
      });
      return;
    }
    if (endpoint === '/pages/move-to-space') {
      if (typeof body.spaceId !== 'string' || body.spaceId === page.spaceId) {
        send(response, 400, { message: 'Page is already in this space' });
        return;
      }
      for (const movedPage of subtree(page)) {
        movedPage.spaceId = body.spaceId;
      }
      page.parentPageId = null;
      send(response, 200, { success: true, status: 200 });
      return;
    }
    if (endpoint === '/pages/delete') {
      if (body.permanentlyDelete === true) {
        send(response, 403, { message: 'Only space admins can permanently delete pages' });
        return;
      }
      clock += 1000;
      for (const trashedPage of subtree(page).filter((candidate) => !candidate.deletedAt)) {
        trashedPage.deletedAt = new Date(clock).toISOString();
      }
      send(response, 200, { success: true, status: 200 });
      return;
    }
    if (endpoint === '/pages/restore') {
      const parent = findPage(page.parentPageId);
      if (parent?.deletedAt) {
        page.parentPageId = null;
      }
      for (const restoredPage of subtree(page)) {
        restoredPage.deletedAt = null;
      }
      send(response, 200, { data: pageInfo(page, undefined) });
      return;
    }
    if (endpoint === '/pages/update') {
      if (updateRejection !== undefined) {
        send(response, updateRejection.status, { message: updateRejection.message });
        return;
      }
      applyUpdate(page, contentUpdates === 'drop' ? { ...body, content: undefined } : body);
      touch(page);
      send(response, 200, { data: pageInfo(page, body.format) });
      return;
    }
    send(response, 404, { message: `No fake for ${endpoint}` });
  };

  const sendFile = (response: ServerResponse, fileName: string, contents: Buffer) => {
    response.writeHead(200, {
      'content-type': fileName.endsWith('.zip') ? 'application/zip' : 'text/plain',
      'content-disposition': `attachment; filename="${encodeURIComponent(fileName)}"`,
    });
    response.end(contents);
  };

  const exportEntries = (page: FakePage, folder: string, format: unknown, withChildren = true): FakeZipEntry[] => {
    const extension = format === 'html' ? '.html' : '.md';
    const body =
      format === 'html' ? `<h1>${page.title}</h1>\n<p>${page.markdown}</p>` : `# ${page.title}\n\n${page.markdown}`;
    const children = withChildren ? pages.filter((child) => !child.deletedAt && child.parentPageId === page.id) : [];
    return [
      { name: `${folder}${page.title}${extension}`, contents: Buffer.from(body) },
      ...children.flatMap((child) => exportEntries(child, `${folder}${page.title}/`, format)),
    ];
  };

  const fileTaskView = ({ zip: _zip, ...task }: FakeFileTask) => ({
    ...task,
    type: 'import',
    source: 'generic',
    pageId: null,
  });

  const importPage = (name: string, markdown: string, spaceId: string, parentPageId: string | null) => {
    const heading = /^# (.+)\n*/.exec(markdown);
    const page = makePage({
      id: `imported${pages.length + 1}`,
      title: heading?.[1] ?? name,
      spaceId,
      parentPageId,
      markdown: heading ? markdown.slice(heading[0].length) : markdown,
    });
    touch(page);
    pages.push(page);
    return page;
  };

  // Docmost's generic zip import: one top folder is dropped, folders become pages, and other files are attachments.
  const runImport = (task: FakeFileTask) => {
    const entries = readZip(task.zip);
    if (importMode === 'fail' || typeof entries === 'string') {
      task.status = 'failed';
      task.errorMessage = typeof entries === 'string' ? entries : 'File import failed: Unexpected end of archive';
      return;
    }
    const files = entries.filter((entry) => !entry.name.endsWith('/') && !entry.name.startsWith('__MACOSX/'));
    const isPageFile = (name: string) => ['.md', '.html'].includes(extname(name).toLowerCase());
    const pageFiles = new Map(
      files.filter((file) => isPageFile(file.name)).map((file) => [file.name, Buffer.from(file.contents).toString()]),
    );
    const topFolders = new Set([...pageFiles.keys()].map((name) => name.split('/')[0]));
    const skippedFolder =
      [...pageFiles.keys()].every((name) => name.includes('/')) && topFolders.size === 1
        ? [...topFolders][0]
        : undefined;
    for (const name of [...pageFiles.keys()]) {
      const segments = name.split('/').slice(0, -1);
      segments.forEach((_, index) => {
        const folder = segments.slice(0, index + 1).join('/');
        if (folder !== skippedFolder && !pageFiles.has(`${folder}.md`) && !pageFiles.has(`${folder}.html`)) {
          pageFiles.set(`${folder}.md`, '');
        }
      });
    }
    const idByFile = new Map<string, string>();
    const byDepth = [...pageFiles.keys()].sort((first, second) => first.split('/').length - second.split('/').length);
    for (const name of byDepth) {
      const segments = name.split('/').slice(0, -1);
      let parentPageId: string | null = null;
      for (; segments.length > 0 && parentPageId === null; segments.pop()) {
        parentPageId = idByFile.get(`${segments.join('/')}.md`) ?? idByFile.get(`${segments.join('/')}.html`) ?? null;
      }
      const page = importPage(basename(name, extname(name)), pageFiles.get(name) ?? '', task.spaceId, parentPageId);
      idByFile.set(name, page.id);
    }
    importedAttachments.push(...files.filter((file) => !isPageFile(file.name)).map((file) => file.name));
    task.status = 'success';
  };

  const readForm = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    return new Response(Buffer.concat(chunks), {
      headers: { 'content-type': request.headers['content-type'] ?? '' },
    }).formData();
  };

  const handleImport = async (endpoint: string, form: FormData, response: ServerResponse) => {
    const file = form.get('file');
    const spaceId = form.get('spaceId');
    if (!(file instanceof File)) {
      send(response, 400, { message: 'Failed to upload file' });
      return;
    }
    const extension = extname(file.name).toLowerCase();
    if (endpoint === '/pages/import-zip') {
      if (extension !== '.zip') {
        send(response, 400, { message: 'Invalid import file extension.' });
        return;
      }
      if (form.get('source') !== 'generic') {
        send(response, 400, { message: 'Invalid import source.' });
        return;
      }
    } else if (!['.md', '.html', '.docx', '.pdf'].includes(extension)) {
      send(response, 400, { message: 'Invalid import file type.' });
      return;
    }
    if (typeof spaceId !== 'string' || !spaces.some((space) => space.id === spaceId)) {
      send(response, 400, { message: 'spaceId is required' });
      return;
    }
    const contents = Buffer.from(await file.arrayBuffer());
    if (endpoint === '/pages/import') {
      const page = importPage(basename(file.name, extension), contents.toString(), spaceId, null);
      send(response, 200, { data: pageInfo(page, undefined) });
      return;
    }
    const task: FakeFileTask = {
      id: `file-task-${fileTasks.length + 1}`,
      status: 'processing',
      errorMessage: null,
      spaceId,
      zip: contents,
    };
    fileTasks.push(task);
    send(response, 200, { data: fileTaskView(task) });
  };

  const handleUpload = async (request: IncomingMessage, token: string | undefined, response: ServerResponse) => {
    const form = await readForm(request);
    if (token === undefined || !validTokens.has(token)) {
      send(response, 401, { message: 'Unauthorized' });
      return;
    }
    const file = form.get('file');
    const page = findPage(form.get('pageId'));
    if (!(file instanceof File)) {
      send(response, 400, { message: 'Failed to upload file' });
      return;
    }
    if (page === undefined) {
      send(response, 404, { message: 'Page not found' });
      return;
    }
    const id = `attachment-${uploads.length + 1}`;
    clock += 1000;
    uploads.push({
      id,
      createdAt: new Date(clock).toISOString(),
      fields: [...form.keys()],
      pageId: page.id,
      fileName: file.name,
      type: file.type,
      bytes: new Uint8Array(await file.arrayBuffer()),
    });
    send(response, 200, {
      id,
      fileName: file.name,
      mimeType: file.type,
      fileSize: String(file.size),
      pageId: page.id,
      url: `${url}/api/files/${id}/${encodeURIComponent(file.name)}`,
    });
  };

  const handleRest = async (request: IncomingMessage, response: ServerResponse) => {
    const endpoint = (request.url ?? '').replace(/^\/api/, '');
    const token = request.headers.authorization?.replace(/^Bearer /, '');
    if (endpoint === '/files/upload') {
      requests.push({ endpoint, body: {} });
      await handleUpload(request, token, response);
      return;
    }
    if (endpoint === '/pages/import' || endpoint === '/pages/import-zip') {
      const form = await readForm(request);
      requests.push({
        endpoint,
        body: Object.fromEntries(
          [...form.entries()].map(([name, value]) => [name, typeof value === 'string' ? value : value.name]),
        ),
      });
      if (token === undefined || !validTokens.has(token)) {
        send(response, 401, { message: 'Unauthorized' });
        return;
      }
      await handleImport(endpoint, form, response);
      return;
    }
    const body = await readBody(request);
    requests.push({ endpoint, body });
    requestHooks.forEach((hook) => hook({ endpoint, body }));
    if (missingEndpoints.has(endpoint)) {
      send(response, 404, { message: `Cannot POST /api${endpoint}`, error: 'Not Found', statusCode: 404 });
      return;
    }
    const failure = failingEndpoints.get(endpoint);
    if (failure !== undefined) {
      send(response, failure.status, { message: failure.message });
      return;
    }
    const canned = cannedAnswers.get(endpoint);
    if (canned !== undefined) {
      send(response, 200, { data: canned });
      return;
    }
    handle(endpoint, body, token, response);
  };

  await server.listen();
  const url = `http://127.0.0.1:${server.address.port}`;

  return {
    url,
    requests,
    upgradePaths,
    writes: () => requests.filter((entry) => entry.endpoint === '/pages/update'),
    uploads: () => uploads,
    loginCount: () => loginCount,
    revokeTokens: () => validTokens.clear(),
    issueToken: () => {
      const token = `browser-token-${validTokens.size + 1}`;
      validTokens.add(token);
      return token;
    },
    rejectUpdates: (status: number, message: string) => {
      updateRejection = { status, message };
    },
    // Docmost without Redis answers a content update with success and writes nothing.
    dropContentUpdates: () => {
      contentUpdates = 'drop';
    },
    setCollabMode: (mode: CollabMode) => {
      collabMode = mode;
    },
    issueCollabToken: () => {
      collabTokenCount += 1;
      const collabToken = `collab-${collabTokenCount}`;
      collabTokens.add(collabToken);
      return collabToken;
    },
    liveJson: (reference: string) => {
      const page = findPage(reference);
      return page ? liveJson(page) : undefined;
    },
    saveLive: (reference: string) => {
      const page = findPage(reference);
      if (page) {
        saveLive(page);
      }
    },
    connectionCount: () => server.hocuspocus.getConnectionsCount(),
    onRequest: (hook: (request: FakeRequest) => void) => {
      requestHooks.push(hook);
    },
    page: (reference: string) => findPage(reference),
    comments: () => comments.map((comment) => structuredClone(comment)),
    commentWrites: () =>
      requests.filter((entry) =>
        ['/comments/create', '/comments/update', '/comments/delete', '/comments/resolve'].includes(entry.endpoint),
      ),
    dropCommentMarks: () => {
      commentMarks = 'drop';
    },
    makeSpaceAdmin: () => {
      spaceAdmin = true;
    },
    makeSpaceViewer: () => {
      spaceViewer = true;
    },
    removeEndpoints: (...endpoints: string[]) => {
      endpoints.forEach((endpoint) => missingEndpoints.add(endpoint));
    },
    failEndpoint: (endpoint: string, status: number, message: string) => {
      failingEndpoints.set(endpoint, { status, message });
    },
    restoreEndpoint: (endpoint: string) => {
      failingEndpoints.delete(endpoint);
    },
    // Every request to the endpoint gets this as its data, whatever it asks for.
    answerWith: (endpoint: string, data: unknown) => {
      cannedAnswers.set(endpoint, data);
    },
    setImportMode: (mode: ImportMode) => {
      importMode = mode;
    },
    rejectMoves: (status: number, message: string) => {
      moveRejection = { status, message };
    },
    fileTasks: () => fileTasks,
    importedAttachments: () => importedAttachments,
    pages: () => pages,
    setResolveMode: (mode: 'updatesHighlight' | 'leavesHighlight' | 'unlicensed') => {
      resolveMode = mode;
    },
    close: async () => {
      hanging.forEach((release) => release());
      server.hocuspocus.closeConnections();
      server.httpServer.closeAllConnections();
      await server.destroy();
    },
  };
};

export type FakeDocmost = Awaited<ReturnType<typeof startFakeDocmost>>;
