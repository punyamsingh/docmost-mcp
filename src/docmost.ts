import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';
import { z } from 'zod';
import {
  LiveRefusedError,
  LiveUnavailableError,
  LiveUnconfirmedError,
  openLiveDocument,
  type LiveDocument,
} from './collab.js';
import { packageRoot, type DocmostConfig } from './config.js';
import { unifiedDiff } from './diff.js';
import { positionBetween } from './position.js';

export const MAX_LIST_ITEMS = 1000;
// Placing a page needs every sibling: a list cut at MAX_LIST_ITEMS can miss the anchor or the page next to it.
export const MAX_PLACEMENT_SIBLINGS = 10_000;
const PAGE_SIZE = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const errorBodySchema = z.object({
  message: z.union([z.string(), z.array(z.string())]),
});

const loginBodySchema = z.object({
  data: z
    .object({
      userHasMfa: z.boolean().optional(),
      requiresMfaSetup: z.boolean().optional(),
    })
    .nullish(),
});

const sessionFileSchema = z.object({
  baseUrl: z.string(),
  email: z.string(),
  token: z.string(),
});

const paginatedSchema = <ItemSchema extends z.ZodType>(itemSchema: ItemSchema) =>
  z.object({
    items: z.array(itemSchema),
    meta: z.object({
      hasNextPage: z.boolean(),
      nextCursor: z.string().nullish(),
    }),
  });

export const spaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullish(),
});

const spaceInfoSchema = spaceSchema.extend({
  visibility: z.string().nullish(),
  memberCount: z.number().nullish(),
  membership: z.object({ role: z.string().nullish() }).nullish(),
  homePage: z
    .object({
      id: z.string(),
      slugId: z.string(),
      title: z.string().nullish(),
      icon: z.string().nullish(),
    })
    .nullish(),
});

const treePageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  icon: z.string().nullish(),
  spaceId: z.string().nullish(),
  parentPageId: z.string().nullish(),
  hasChildren: z.boolean().nullish(),
  position: z.string().nullish(),
  updatedAt: z.string().nullish(),
});

const searchResultSchema = z.object({
  id: z.string(),
  slugId: z.string().nullish(),
  title: z.string().nullish(),
  highlight: z.string().nullish(),
  parentPageId: z.string().nullish(),
  updatedAt: z.string().nullish(),
  space: z
    .object({
      id: z.string().nullish(),
      name: z.string().nullish(),
      slug: z.string().nullish(),
    })
    .nullish(),
});

const pageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  icon: z.string().nullish(),
  spaceId: z.string(),
  parentPageId: z.string().nullish(),
  content: z.unknown().optional(),
  updatedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
  space: z
    .object({
      name: z.string().nullish(),
      slug: z.string().nullish(),
    })
    .nullish(),
});

export type EditorNode = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; [field: string]: unknown }[];
  content?: EditorNode[];
  [field: string]: unknown;
};

const editorNodeSchema: z.ZodType<EditorNode> = z.lazy(() =>
  z.looseObject({
    type: z.string(),
    text: z.string().optional(),
    attrs: z.record(z.string(), z.unknown()).optional(),
    marks: z.array(z.looseObject({ type: z.string() })).optional(),
    content: z.array(editorNodeSchema).optional(),
  }),
);

const editorPageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  icon: z.string().nullish(),
  spaceId: z.string(),
  parentPageId: z.string().nullish(),
  updatedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
  content: editorNodeSchema.nullish(),
});

type EditorPage = z.infer<typeof editorPageSchema>;

const memberSchema = z.object({ id: z.string(), name: z.string().nullish() });

const revisionSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  slugId: z.string().nullish(),
  title: z.string().nullish(),
  createdAt: z.string(),
  lastUpdatedBy: memberSchema.nullish(),
  contributors: z.array(memberSchema).nullish(),
});

const revisionContentSchema = revisionSchema.extend({ content: editorNodeSchema.nullish() });

const trashPageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  parentPageId: z.string().nullish(),
  deletedAt: z.string().nullish(),
  deletedBy: memberSchema.nullish(),
});

const duplicatedPageSchema = pageSchema.extend({ childPageIds: z.array(z.string()).nullish() });

const recentPageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  spaceId: z.string(),
  parentPageId: z.string().nullish(),
  updatedAt: z.string().nullish(),
  space: z.object({ name: z.string().nullish() }).nullish(),
  lastUpdatedBy: memberSchema.nullish(),
});

const commentSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  parentCommentId: z.string().nullish(),
  content: z.unknown(),
  selection: z.string().nullish(),
  type: z.string().nullish(),
  creator: memberSchema.nullish(),
  resolvedAt: z.string().nullish(),
  createdAt: z.string(),
});

type DocmostComment = z.infer<typeof commentSchema>;

const workspaceMemberSchema = memberSchema.extend({ email: z.string().nullish(), role: z.string().nullish() });

const currentUserSchema = z.object({
  user: workspaceMemberSchema,
  workspace: z.object({ id: z.string(), name: z.string().nullish(), memberCount: z.number().nullish() }),
});

const linkedPageSchema = z.object({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  spaceId: z.string().nullish(),
  updatedAt: z.string().nullish(),
  space: z.object({ name: z.string().nullish() }).nullish(),
});

const labelSchema = z.object({ id: z.string(), name: z.string() });

const notificationSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  createdAt: z.string(),
  readAt: z.string().nullish(),
  actor: memberSchema.nullish(),
  page: z
    .object({
      id: z.string(),
      title: z.string().nullish(),
      slugId: z.string().nullish(),
    })
    .nullish(),
  space: z
    .object({
      id: z.string(),
      name: z.string().nullish(),
      slug: z.string().nullish(),
    })
    .nullish(),
});

const favoriteSchema = z.object({
  id: z.string(),
  type: z.string(),
  pageId: z.string().nullish(),
  spaceId: z.string().nullish(),
  templateId: z.string().nullish(),
  page: z
    .object({
      id: z.string(),
      slugId: z.string().nullish(),
      title: z.string().nullish(),
      spaceId: z.string().nullish(),
    })
    .nullish(),
  space: z
    .object({
      id: z.string(),
      name: z.string().nullish(),
      slug: z.string().nullish(),
    })
    .nullish(),
  template: z
    .object({
      id: z.string(),
      title: z.string().nullish(),
      spaceId: z.string().nullish(),
    })
    .nullish(),
});

const watchedSpaceIdsSchema = z.object({
  items: z.array(z.string()),
  meta: z
    .object({
      hasNextPage: z.boolean(),
      nextCursor: z.string().nullish(),
    })
    .nullish(),
});

const suggestSchema = z.looseObject({ users: z.array(memberSchema).optional() });

const attachmentSchema = z.object({ id: z.string(), fileName: z.string(), mimeType: z.string().nullish() });

const pageAttachmentSchema = attachmentSchema.extend({
  fileSize: z.union([z.string(), z.number()]).nullish(),
  createdAt: z.string().nullish(),
  creator: memberSchema.nullish(),
});

const uploadResponseSchema = z.union([
  attachmentSchema,
  z.object({ data: attachmentSchema }).transform(({ data }) => data),
]);

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const contentTypeFor = (fileName: string): string =>
  CONTENT_TYPES[extname(fileName).toLowerCase()] ?? 'application/octet-stream';

type ZipEntry = { name: string; contents: Buffer };

const DOS_DATE_1980_01_01 = 0x21;
const UTF8_NAMES_FLAG = 0x0800;

const zipStored = (entries: ZipEntry[]) => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const checksum = crc32(entry.contents);
    const size = entry.contents.byteLength;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES_FLAG, 6);
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_NAMES_FLAG, 8);
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    localParts.push(local, name, entry.contents);
    centralParts.push(central, name);
    offset += local.byteLength + name.byteLength + size;
  }
  const centralSize = centralParts.reduce((total, part) => total + part.byteLength, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
};

const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** The real location of a path that may not exist yet, with links followed in the part that exists. */
const realPathOf = async (target: string): Promise<string | undefined> => {
  const missing: string[] = [];
  let existing = target;
  for (;;) {
    try {
      return join(await realpath(existing), ...missing);
    } catch (error) {
      const parent = dirname(existing);
      // A link that points nowhere reads as missing but would be written through, so it does not count as missing.
      const isLink = await lstat(existing).then(
        () => true,
        () => false,
      );
      if (!isMissing(error) || isLink || parent === existing) {
        return undefined;
      }
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
};

const isOutside = (fromFolder: string) =>
  fromFolder === '..' || fromFolder.startsWith(`..${sep}`) || isAbsolute(fromFolder);

// Names Windows does not keep as written: "name:stream" is a stream of another file, a trailing dot or space is
// dropped, and CON, NUL, COM1 and the like are devices whatever extension follows.
export const isWindowsUnsafeName = (name: string): boolean =>
  name.includes(':') || /[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name);

// POSIX only: Windows has no user ids, and there the profile folder's access list does this job.
const ownedByThisUser = (stats: Stats) => typeof process.getuid !== 'function' || stats.uid === process.getuid();

// A folder or .zip is read into memory whole, so its size is capped.
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;

const readFolderEntries = async (
  folder: string,
  zipFolder: string,
  budget: { bytes: number },
  ownFolders: string[],
): Promise<ZipEntry[]> => {
  const entries: ZipEntry[] = [];
  for (const item of await readdir(folder, { withFileTypes: true })) {
    const itemPath = join(folder, item.name);
    const name = `${zipFolder}/${item.name}`;
    if (item.name.startsWith('.')) {
      continue;
    }
    if (item.isDirectory()) {
      // The server's own folders stay out of a folder that holds them, as they do when named directly.
      const real = (await realPathOf(itemPath)) ?? itemPath;
      if (ownFolders.some((own) => !isOutside(relative(own, real)))) {
        continue;
      }
      entries.push(...(await readFolderEntries(itemPath, name, budget, ownFolders)));
    } else if (item.isFile()) {
      budget.bytes -= (await stat(itemPath)).size;
      if (budget.bytes < 0) {
        throw new DocmostError(
          'Refused: the folder holds more than 200 MB, too much to import in one call. Nothing was created.',
        );
      }
      entries.push({ name, contents: await readFile(itemPath) });
    }
  }
  return entries;
};

const dispositionFileName = (header: string | null): string | undefined => {
  const encodedName = header?.match(/filename="([^"]+)"/)?.[1];
  if (encodedName === undefined) {
    return undefined;
  }
  try {
    return basename(decodeURIComponent(encodedName));
  } catch {
    return basename(encodedName);
  }
};

const MAX_PAGE_IMPORT_BYTES = 30 * 1024 * 1024;
const PAGE_IMPORT_TYPES = new Set(['.md', '.html']);
const ENTERPRISE_IMPORT_TYPES = new Set(['.docx', '.pdf']);
const IMPORT_POLL_MS = 2_000;

const fileTaskSchema = z.object({ id: z.string(), status: z.string(), errorMessage: z.string().nullish() });

const importedPageSchema = z.object({ id: z.string(), slugId: z.string(), title: z.string().nullish() });

const escapeLinkText = (value: string): string => value.replace(/[[\]\\]/g, '\\$&');

const LIVE_SYNC_TIMEOUT_MS = 10_000;
const LIVE_CONFIRM_TIMEOUT_MS = 5_000;

const MARKDOWN_SAFE_NODES = new Set([
  'doc',
  'paragraph',
  'text',
  'hardBreak',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'blockquote',
  'horizontalRule',
  'codeBlock',
  'mathBlock',
  'callout',
  'details',
  'detailsSummary',
  'detailsContent',
  'image',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
]);

const MARKDOWN_SAFE_MARKS = new Set(['bold', 'italic', 'strike', 'code', 'link']);

const mentionLabel = (node: EditorNode): string => (typeof node.attrs?.label === 'string' ? node.attrs.label : '');

const bracketSafeLabel = (label: string): boolean =>
  label !== '' && !label.includes('[') && !label.includes(']') && !label.includes('\n') && !label.includes('\r');

// A user mention with an id and a label that fits @[Full Name] survives a Markdown rewrite.
const isCarriedUserMention = (node: EditorNode): boolean =>
  node.type === 'mention' &&
  node.attrs?.entityType === 'user' &&
  typeof node.attrs.entityId === 'string' &&
  node.attrs.entityId !== '' &&
  bracketSafeLabel(mentionLabel(node));

const renderedUserMention = (node: EditorNode): string | undefined => {
  if (node.type !== 'mention' || node.attrs?.entityType !== 'user') {
    return undefined;
  }
  const label = mentionLabel(node);
  return bracketSafeLabel(label) ? `@[${label}]` : undefined;
};

const carriedMentionLabels = (node: EditorNode): string[] => {
  if (node.type === 'codeBlock') {
    return [];
  }
  const rendered = renderedUserMention(node);
  return rendered !== undefined && isCarriedUserMention(node)
    ? [mentionLabel(node)]
    : (node.content ?? []).flatMap(carriedMentionLabels);
};

const isMergedCell = (node: EditorNode): boolean =>
  [node.attrs?.colspan, node.attrs?.rowspan].some((span) => typeof span === 'number' && span > 1);

export const findMarkdownLossyContent = (root: EditorNode): string[] => {
  const lossyContent = new Set<string>();
  const visit = (node: EditorNode) => {
    if (node.type === 'mention') {
      if (!isCarriedUserMention(node)) {
        lossyContent.add('mention');
      }
    } else if (!MARKDOWN_SAFE_NODES.has(node.type)) {
      lossyContent.add(node.type);
    }
    if (isMergedCell(node)) {
      lossyContent.add('merged table cell');
    }
    for (const mark of node.marks ?? []) {
      if (!MARKDOWN_SAFE_MARKS.has(mark.type)) {
        lossyContent.add(mark.type);
      }
    }
    node.content?.forEach(visit);
  };
  visit(root);
  return [...lossyContent];
};

const TEXT_BLOCK_TYPES = new Set(['paragraph', 'heading', 'codeBlock', 'detailsSummary']);
const INLINE_NODE_PLACEHOLDER = '￼';
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;

const isWordCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

const toPlainText = (markdown: string): string | undefined => {
  let plainText = '';
  for (let index = 0; index < markdown.length; index++) {
    const character = markdown.charAt(index);
    const nextCharacter = markdown[index + 1];
    if (character === '\\' && nextCharacter !== undefined && ASCII_PUNCTUATION.test(nextCharacter)) {
      plainText += nextCharacter;
      index++;
      continue;
    }
    const isFormatting =
      '*`[]$<\n'.includes(character) ||
      ((character === '~' || character === '=') && nextCharacter === character) ||
      (character === '_' && (!isWordCharacter(markdown[index - 1]) || !isWordCharacter(nextCharacter)));
    if (isFormatting) {
      return undefined;
    }
    plainText += character;
  }
  return plainText;
};

const inlineText = (node: EditorNode, showMentions: boolean): string => {
  if (node.type === 'text') {
    return node.text ?? '';
  }
  if (showMentions && node.type === 'mention') {
    const label = typeof node.attrs?.label === 'string' ? node.attrs.label : '';
    return node.attrs?.entityType === 'user' ? `@${label}` : label;
  }
  return INLINE_NODE_PLACEHOLDER;
};

const findAll = (text: string, searchText: string): number[] => {
  const starts: number[] = [];
  for (let at = text.indexOf(searchText); at >= 0; at = text.indexOf(searchText, at + searchText.length)) {
    starts.push(at);
  }
  return starts;
};

const mergeTextNodes = (nodes: EditorNode[]): EditorNode[] =>
  nodes.reduce<EditorNode[]>((merged, node) => {
    const previous = merged.at(-1);
    if (
      previous?.type === 'text' &&
      node.type === 'text' &&
      isDeepStrictEqual({ ...previous, text: '' }, { ...node, text: '' })
    ) {
      merged[merged.length - 1] = { ...previous, text: `${previous.text ?? ''}${node.text ?? ''}` };
    } else {
      merged.push(node);
    }
    return merged;
  }, []);

const replaceRange = (children: EditorNode[], start: number, end: number, newText: string): EditorNode[] => {
  const result: EditorNode[] = [];
  let offset = 0;
  let inserted = false;
  for (const child of children) {
    const childStart = offset;
    offset += inlineText(child, false).length;
    if (offset <= start || childStart >= end) {
      result.push(child);
      continue;
    }
    const text = child.text ?? '';
    if (childStart < start) {
      result.push({ ...child, text: text.slice(0, start - childStart) });
    }
    if (!inserted && newText !== '') {
      result.push({ ...child, text: newText });
    }
    inserted = true;
    if (offset > end) {
      result.push({ ...child, text: text.slice(end - childStart) });
    }
  }
  return mergeTextNodes(result);
};

const BLOCK_SYNTAX_START = /^(?:#{1,6}(?:\s|$)|[-+]\s|-{3,}\s*$|>|\d{1,9}[.)]\s|```|~~~|\|)/;

export type InPlaceMatch = { block: EditorNode; starts: number[]; length: number; replacement: string };

type NotInPlace = { ambiguousMatches: number } | { reason: string };

export type InPlacePlan = { matches: InPlaceMatch[]; replacements: number } | NotInPlace;

export type InPlaceEdit = { content: EditorNode; replacements: number } | NotInPlace;

export const visibleText = (document: EditorNode): string => {
  const blocks: string[] = [];
  const visit = (node: EditorNode) => {
    if (TEXT_BLOCK_TYPES.has(node.type)) {
      blocks.push((node.content ?? []).map((child) => inlineText(child, true)).join(''));
      return;
    }
    node.content?.forEach(visit);
  };
  visit(document);
  return blocks.join('\n');
};

export const planInPlaceEdit = (
  document: EditorNode,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): InPlacePlan => {
  const plainOldText = toPlainText(oldText);
  const plainNewText = toPlainText(newText);
  const matches: { block: EditorNode; starts: number[]; length: number; replacement: string | undefined }[] = [];
  let crossesMention = false;
  let crossesInlineNode = false;

  const visit = (node: EditorNode) => {
    if (!TEXT_BLOCK_TYPES.has(node.type)) {
      node.content?.forEach(visit);
      return;
    }
    const isCode = node.type === 'codeBlock';
    const searchText = isCode ? oldText : plainOldText;
    if (!searchText) {
      return;
    }
    const children = node.content ?? [];
    const inlineNodeOffsets: number[] = [];
    let offset = 0;
    for (const child of children) {
      if (child.type !== 'text') {
        inlineNodeOffsets.push(offset);
      }
      offset += inlineText(child, false).length;
    }
    const allStarts = findAll(children.map((child) => inlineText(child, false)).join(''), searchText);
    const starts = allStarts.filter(
      (start) => !inlineNodeOffsets.some((at) => at >= start && at < start + searchText.length),
    );
    if (starts.length < allStarts.length) {
      crossesInlineNode = true;
    }
    if (
      !isCode &&
      findAll(children.map((child) => inlineText(child, true)).join(''), searchText).length > starts.length
    ) {
      crossesMention = true;
    }
    if (starts.length > 0) {
      const startsBlockWithSyntax = starts.includes(0) && BLOCK_SYNTAX_START.test(newText);
      const replacement = isCode ? newText : startsBlockWithSyntax ? undefined : plainNewText;
      matches.push({ block: node, starts, length: searchText.length, replacement });
    }
  };
  visit(document);

  const replacements = matches.reduce((total, match) => total + match.starts.length, 0);
  if (crossesInlineNode) {
    return { reason: 'oldText crosses an inline element such as a mention' };
  }
  if (crossesMention) {
    return { reason: 'oldText crosses a mention' };
  }
  if (replacements === 0) {
    return {
      reason:
        plainOldText === undefined
          ? 'oldText has Markdown formatting or spans more than one line'
          : 'oldText was not found within a single paragraph, heading or code block',
    };
  }
  if (replacements > 1 && !replaceAll) {
    return { ambiguousMatches: replacements };
  }
  const plannedMatches: InPlaceMatch[] = [];
  for (const { replacement, ...match } of matches) {
    if (replacement === undefined) {
      return { reason: 'newText has Markdown formatting or a line break' };
    }
    plannedMatches.push({ ...match, replacement });
  }
  return { matches: plannedMatches, replacements };
};

export const editInPlace = (
  document: EditorNode,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): InPlaceEdit => {
  const editedDocument = structuredClone(document);
  const plan = planInPlaceEdit(editedDocument, oldText, newText, replaceAll);
  if (!('matches' in plan)) {
    return plan;
  }
  for (const match of plan.matches) {
    const children = [...match.starts]
      .reverse()
      .reduce(
        (current, start) => replaceRange(current, start, start + match.length, match.replacement),
        match.block.content ?? [],
      );
    if (children.length > 0) {
      match.block.content = children;
    } else {
      delete match.block.content;
    }
  }
  return { content: editedDocument, replacements: plan.replacements };
};

type WrittenMention = { index: number; raw: string; name?: string };

const LABEL_END = /[\]\n]/g;

// Every "@[" of `text` that starts a mention, in order. "@[Full Name]" has a name. An "@[" that nothing closes is
// taken up to the end of its line, with no name. "@[text](address)" and "@[text][reference]" are an "@" before a
// link, as on a page that thanks someone by their handle, so a "]" with "(" or "[" right after it does not end a
// name, and that "@[" is left out, as "@[]" is.
// The "]" or line break that ends a label is looked for once for all the "@[" before it. Looking for it again from
// each of them takes seconds on a line that holds thousands.
const scanMentions = (text: string): WrittenMention[] => {
  const found: WrittenMention[] = [];
  let end = -1;
  let start = text.indexOf('@[');
  while (start !== -1) {
    const from = start + 2;
    if (end < from) {
      LABEL_END.lastIndex = from;
      end = LABEL_END.exec(text)?.index ?? text.length;
    }
    if (text[end] !== ']') {
      found.push({ index: start, raw: text.slice(start, end) });
      start = text.indexOf('@[', end);
    } else if (end > from && !'(['.includes(text[end + 1] ?? ' ')) {
      found.push({ index: start, raw: text.slice(start, end + 1), name: text.slice(from, end) });
      start = text.indexOf('@[', end + 1);
    } else {
      start = text.indexOf('@[', start + 1);
    }
  }
  return found;
};

// Every @[Full Name] written in `text`: where it starts, its source and the name.
const mentionsWritten = (text: string): { index: number; raw: string; name: string }[] =>
  scanMentions(text).flatMap((mention) =>
    mention.name === undefined ? [] : [{ index: mention.index, raw: mention.raw, name: mention.name }],
  );
const MENTION_SEARCH_LIMIT = 100;
// After an append or prepend the live document is asked this many times, this far apart, for the text just written.
const MENTION_LIVE_TRIES = 3;
const MENTION_LIVE_RETRY_MS = 400;
const MENTION_SENTINEL_START = '\uE000';
const MENTION_SENTINEL_END = '\uE001';

type Member = { id: string; name: string };

type MentionContext = { members: Map<string, Member>; creatorId?: string };

// NFC, so a name typed with combining accents matches the same name stored with composed letters.
const normalizeName = (name: string): string => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

const mentionNode = (member: Member, creatorId?: string): EditorNode => ({
  type: 'mention',
  attrs: {
    id: randomUUID(),
    label: member.name,
    entityType: 'user',
    entityId: member.id,
    ...(creatorId === undefined ? {} : { creatorId }),
  },
});

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const spliceMentionText = (
  node: EditorNode,
  members: Map<string, Member>,
  creatorId: string | undefined,
): EditorNode[] => {
  const value = node.text ?? '';
  if (!value.includes(MENTION_SENTINEL_START)) {
    return [node];
  }
  const nodes: EditorNode[] = [];
  let consumed = 0;
  let start = value.indexOf(MENTION_SENTINEL_START);
  while (start !== -1) {
    const end = value.indexOf(MENTION_SENTINEL_END, start + 1);
    if (end === -1) {
      break;
    }
    const member = members.get(value.slice(start + 1, end));
    if (member !== undefined) {
      if (start > consumed) {
        nodes.push({ ...node, text: value.slice(consumed, start) });
      }
      nodes.push(mentionNode(member, creatorId));
      consumed = end + 1;
    }
    start = value.indexOf(MENTION_SENTINEL_START, end + 1);
  }
  if (consumed === 0) {
    return [node];
  }
  if (consumed < value.length) {
    nodes.push({ ...node, text: value.slice(consumed) });
  }
  return nodes.filter((child) => child.type !== 'text' || (child.text ?? '') !== '');
};

const MENTION_TOKEN = new RegExp(
  `${MENTION_SENTINEL_START}([^${MENTION_SENTINEL_START}${MENTION_SENTINEL_END}]*)${MENTION_SENTINEL_END}`,
  'g',
);

// Code holds no mentions: a token that Docmost's parser read as code goes back to the text that was written.
const restoreTokenText = (node: EditorNode, members: Map<string, Member>): EditorNode => ({
  ...node,
  ...(node.text === undefined
    ? {}
    : {
        text: node.text.replace(MENTION_TOKEN, (raw, key: string) => {
          const member = members.get(key);
          return member === undefined ? raw : `@[${member.name}]`;
        }),
      }),
  ...(node.content === undefined ? {} : { content: node.content.map((child) => restoreTokenText(child, members)) }),
});

const hasMentionToken = (node: EditorNode, members: Map<string, Member>): boolean =>
  [...(node.text ?? '').matchAll(MENTION_TOKEN)].some((match) => members.has(match[1] ?? '')) ||
  (node.content ?? []).some((child) => hasMentionToken(child, members));

const spliceMentions = (node: EditorNode, members: Map<string, Member>, creatorId: string | undefined): EditorNode => {
  if (node.type === 'codeBlock') {
    return restoreTokenText(node, members);
  }
  if (node.content === undefined) {
    return node;
  }
  const content = node.content.flatMap((child) => {
    if (child.type !== 'text') {
      return [spliceMentions(child, members, creatorId)];
    }
    const coded = (child.marks ?? []).some((mark) => mark.type === 'code');
    return coded ? [restoreTokenText(child, members)] : spliceMentionText(child, members, creatorId);
  });
  const { content: _content, ...rest } = node;
  return { ...rest, ...(content.length > 0 ? { content } : {}) };
};

const parseCommentContent = (content: unknown): EditorNode | undefined => {
  let value = content;
  if (typeof content === 'string') {
    try {
      value = JSON.parse(content);
    } catch {
      return undefined;
    }
  }
  const parsed = editorNodeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const inlineCommentText = (node: EditorNode): string => {
  if (node.type === 'text' || node.type === 'mention') {
    return inlineText(node, true);
  }
  return node.type === 'hardBreak' ? '\n' : (node.content ?? []).map(inlineCommentText).join('');
};

export const commentText = (content: unknown): string =>
  (parseCommentContent(content)?.content ?? []).map(inlineCommentText).join('\n\n');

const MARKDOWN_ESCAPES: [RegExp, string][] = [
  [/\\/g, '\\\\'],
  [/\*/g, '\\*'],
  [/^-/g, '\\-'],
  [/^\+ /g, '\\+ '],
  [/^(=+)/g, '\\$1'],
  [/^(#{1,6}) /g, '\\$1 '],
  [/`/g, '\\`'],
  [/^~~~/g, '\\~~~'],
  [/\[/g, '\\['],
  [/\]/g, '\\]'],
  [/^>/g, '\\>'],
  [/_/g, '\\_'],
  [/^(\d+)\. /g, '$1\\. '],
];

const MARK_DELIMITERS = new Map([
  ['bold', '**'],
  ['italic', '_'],
  ['strike', '~~'],
  ['code', '`'],
]);

const linkMarkSchema = z.looseObject({ href: z.string() });

const stringAttr = (node: EditorNode, name: string): string => {
  const value = node.attrs?.[name];
  return typeof value === 'string' ? value : '';
};

type RenderContext = { footnoteNumbers: Map<string, string> };

const footnoteNumbersIn = (root: EditorNode): Map<string, string> => {
  const numbers = new Map<string, string>();
  let next = 1;
  const visit = (node: EditorNode) => {
    if (node.type === 'footnoteReference') {
      const id = stringAttr(node, 'data-id');
      const explicit = stringAttr(node, 'referenceNumber');
      const number = explicit === '' ? String(next) : explicit;
      if (id !== '' && !numbers.has(id)) {
        numbers.set(id, number);
      }
      const parsed = Number(number);
      if (Number.isInteger(parsed) && parsed >= next) {
        next = parsed + 1;
      } else if (explicit === '') {
        next += 1;
      }
    }
    node.content?.forEach(visit);
  };
  visit(root);
  return numbers;
};

const footnoteLabel = (node: EditorNode, context: RenderContext): string => {
  const linked = context.footnoteNumbers.get(stringAttr(node, 'data-id'));
  if (linked !== undefined) {
    return linked;
  }
  const id = stringAttr(node, 'id').replace(/^fn:/, '');
  return id === '' ? '?' : id;
};

const linkPreviewMarkdown = (node: EditorNode): string => {
  const url = stringAttr(node, 'url');
  const title = stringAttr(node, 'title');
  const label = escapeLinkText(title === '' ? url : title);
  if (url === '' && label === '') {
    return '';
  }
  return url === '' ? label : `[${label}](${url})`;
};

const pageMentionMarkdown = (node: EditorNode): string => {
  const rawLabel = mentionLabel(node);
  const label = bracketSafeLabel(rawLabel) ? rawLabel : rawLabel.replace(/[[\]\\]/g, '') || 'page';
  const slugId = stringAttr(node, 'slugId');
  if (slugId === '') {
    return label;
  }
  const anchorId = stringAttr(node, 'anchorId');
  return `[${escapeLinkText(label)}](/p/${slugId}${anchorId === '' ? '' : `#${anchorId}`})`;
};

const inlineMarkdown = (nodes: EditorNode[], context: RenderContext): string =>
  nodes
    .map((node) => {
      if (node.type === 'hardBreak') {
        return '  \n';
      }
      if (node.type === 'footnoteReference') {
        const number =
          context.footnoteNumbers.get(stringAttr(node, 'data-id')) || stringAttr(node, 'referenceNumber') || '?';
        return `[^${number}]`;
      }
      if (node.type === 'linkMention') {
        return linkPreviewMarkdown(node);
      }
      const mention = renderedUserMention(node);
      if (mention !== undefined) {
        return mention;
      }
      if (node.type === 'mention' && node.attrs?.entityType === 'page') {
        return pageMentionMarkdown(node);
      }
      if (node.type === 'mention') {
        return inlineText(node, true);
      }
      if (node.type === 'mathInline') {
        return `$${stringAttr(node, 'text')}$`;
      }
      if (node.type === 'date') {
        return `<time data-type="date" datetime="${stringAttr(node, 'date')}"></time>`;
      }
      if (node.type !== 'text') {
        return inlineMarkdown(node.content ?? [], context);
      }
      const isCode = node.marks?.some((mark) => mark.type === 'code') ?? false;
      let value = isCode
        ? (node.text ?? '')
        : MARKDOWN_ESCAPES.reduce(
            (escaped, [pattern, replacement]) => escaped.replace(pattern, replacement),
            node.text ?? '',
          );
      for (const mark of node.marks ?? []) {
        const delimiter = MARK_DELIMITERS.get(mark.type);
        const href = mark.type === 'link' ? linkMarkSchema.safeParse(mark.attrs).data?.href : undefined;
        if (delimiter !== undefined) {
          value = `${delimiter}${value}${delimiter}`;
        } else if (href !== undefined) {
          value = `[${value}](${href})`;
        }
      }
      return value;
    })
    .join('');

const indentLines = (text: string, indent: string, firstIndent = indent): string =>
  text
    .split('\n')
    .map((line, index) => (line === '' ? line : `${index === 0 ? firstIndent : indent}${line}`))
    .join('\n');

const listMarkdown = (list: EditorNode, context: RenderContext): string => {
  const start = typeof list.attrs?.start === 'number' ? list.attrs.start : 1;
  return (list.content ?? [])
    .map((item, index) => {
      const checkbox = item.type === 'taskItem' ? (item.attrs?.checked === true ? '[x] ' : '[ ] ') : '';
      const marker = list.type === 'orderedList' ? `${start + index}. ` : `- ${checkbox}`;
      const body = (item.content ?? [])
        .map((block) => blockMarkdown(block, context))
        .filter((block) => block !== '')
        .join('\n');
      return indentLines(body, '  ', marker);
    })
    .join('\n');
};

const tableMarkdown = (table: EditorNode, context: RenderContext): string => {
  const rows = (table.content ?? []).map(
    (row) =>
      `| ${(row.content ?? [])
        .map((cell) =>
          (cell.content ?? [])
            .map((block) => inlineMarkdown(block.content ?? [], context))
            .join(' ')
            .replaceAll('|', '\\|'),
        )
        .join(' | ')} |`,
  );
  const columns = table.content?.[0]?.content?.length ?? 0;
  return [rows[0] ?? '', `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`, ...rows.slice(1)].join(
    '\n',
  );
};

const footnoteDefinition = (node: EditorNode, context: RenderContext): string => {
  const body = blocksToMarkdown(node.content ?? [], context).trim();
  const [first, ...rest] = body.split('\n');
  const indented = [first ?? '', ...rest.map((line) => (line.trim() === '' ? line : `    ${line}`))].join('\n');
  return `[^${footnoteLabel(node, context)}]: ${indented}`;
};

const tabMarkdown = (node: EditorNode, context: RenderContext): string => {
  if (node.type !== 'tab') {
    return blockMarkdown(node, context);
  }
  const label = node.content?.find((child) => child.type === 'tabLabel');
  const panel = node.content?.find((child) => child.type === 'tabPanel');
  const heading = `#### ${inlineMarkdown(label?.content ?? [], context)
    .replace(/\s+/g, ' ')
    .trim()}`;
  const body = blocksToMarkdown(panel?.content ?? [], context);
  return body === '' ? heading : `${heading}\n\n${body}`;
};

const blockMarkdown = (node: EditorNode, context: RenderContext): string => {
  const children = node.content ?? [];
  if (node.type === 'paragraph') {
    return inlineMarkdown(children, context);
  }
  if (node.type === 'heading') {
    const level = typeof node.attrs?.level === 'number' ? node.attrs.level : 1;
    return `${'#'.repeat(level)} ${inlineMarkdown(children, context)}`;
  }
  if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
    return listMarkdown(node, context);
  }
  if (node.type === 'blockquote') {
    return blocksToMarkdown(children, context)
      .split('\n')
      .map((line) => (line === '' ? '>' : `> ${line}`))
      .join('\n');
  }
  if (node.type === 'codeBlock') {
    return `\`\`\`${stringAttr(node, 'language')}\n${children.map((child) => child.text ?? '').join('')}\n\`\`\``;
  }
  if (node.type === 'horizontalRule') {
    return '---';
  }
  if (node.type === 'image') {
    const src = stringAttr(node, 'src');
    return src === '' ? '' : `![${stringAttr(node, 'alt')}](${src})`;
  }
  if (node.type === 'table') {
    return tableMarkdown(node, context);
  }
  if (node.type === 'callout') {
    return `:::${stringAttr(node, 'type') || 'info'}\n${blocksToMarkdown(children, context)}\n:::`;
  }
  if (node.type === 'mathBlock') {
    return `$$\n${stringAttr(node, 'text')}\n$$`;
  }
  if (node.type === 'details') {
    const summary = children.find((child) => child.type === 'detailsSummary');
    const body = children.filter((child) => child.type !== 'detailsSummary');
    return `<details markdown="1">\n<summary>${inlineMarkdown(summary?.content ?? [], context)}</summary>\n\n${blocksToMarkdown(body, context)}\n\n</details>`;
  }
  if (node.type === 'footnotes') {
    return children
      .map((child) => (child.type === 'footnote' ? footnoteDefinition(child, context) : blockMarkdown(child, context)))
      .filter((block) => block !== '')
      .join('\n');
  }
  if (node.type === 'tabs') {
    return children
      .map((child) => tabMarkdown(child, context))
      .filter((block) => block !== '')
      .join('\n\n');
  }
  if (node.type === 'transclusionSource') {
    const id = stringAttr(node, 'id');
    const body = blocksToMarkdown(children, context);
    const marker = `<!-- synced-block${id === '' ? '' : ` ${id}`} -->`;
    return body === '' ? marker : `${marker}\n\n${body}`;
  }
  if (node.type === 'transclusionReference') {
    const sourcePageId = stringAttr(node, 'sourcePageId');
    return sourcePageId === '' ? '[synced block]' : `[synced block from page ${sourcePageId}]`;
  }
  if (node.type === 'linkCard') {
    return linkPreviewMarkdown(node);
  }
  if (node.type === 'itemsByLabel') {
    const heading = stringAttr(node, 'heading').trim();
    return heading === '' ? 'Pages by label' : heading;
  }
  if (node.type === 'recentlyUpdated') {
    return '[recently updated pages]';
  }
  if (children.length === 0) {
    const src = stringAttr(node, 'src');
    return src === '' ? '' : `[${src}](${src})`;
  }
  return children.some((child) => child.type === 'text')
    ? inlineMarkdown(children, context)
    : blocksToMarkdown(children, context);
};

const blocksToMarkdown = (nodes: EditorNode[], context: RenderContext): string =>
  nodes
    .map((node) => blockMarkdown(node, context))
    .filter((block) => block !== '')
    .join('\n\n');

export const editorToMarkdown = (document: EditorNode): string =>
  blocksToMarkdown(document.content ?? [], { footnoteNumbers: footnoteNumbersIn(document) });

class UnsupportedMarkdownError extends Error {}

const unsupportedMarkdown = (construct: string) =>
  new UnsupportedMarkdownError(
    `Refused: a section edit can't write ${construct}; use replace_page_text, or update_page without heading, for that content. Nothing changed.`,
  );

// The line patterns below are written so that a line which does not match is given up on in one pass. Page text is
// not trusted, and a pattern that retries from every position takes seconds on one long crafted line.
const FENCE_OPENING = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)/;
const HEADING_OPENING = /^ {0,3}(#{1,6})(?=[ \t]|$)[ \t]*/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const RULE_LINE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_LINE = /^ {0,3}> ?(.*)$/;
const LIST_MARKER = /^( *)([-*+]|\d{1,9}[.)])(?=[ \t]|$)[ \t]*/;
const TASK_TEXT = /^\[([ xX])\](?:[ \t]+(.*))?$/;
const TABLE_DIVIDER = /^ *(?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?$/;

const isBlank = (character: string | undefined): boolean => character === ' ' || character === '\t';

// The fence a line opens and the language named after it. A line with a backtick after the fence is not one.
const fenceLine = (line: string): { marker: string; language: string } | undefined => {
  const opening = FENCE_OPENING.exec(line);
  return opening?.[1] === undefined || line.includes('`', opening[0].length)
    ? undefined
    : { marker: opening[1], language: opening[2] ?? '' };
};

/** An ATX heading line: its level and its text, without the closing run of `#`. */
export const headingLine = (line: string): { level: number; text: string } | undefined => {
  const opening = HEADING_OPENING.exec(line);
  if (opening?.[1] === undefined) {
    return undefined;
  }
  const start = opening[0].length;
  let end = line.length;
  while (end > start && isBlank(line[end - 1])) {
    end -= 1;
  }
  let closing = end;
  while (closing > start && line[closing - 1] === '#') {
    closing -= 1;
  }
  let textEnd = closing;
  while (textEnd > start && isBlank(line[textEnd - 1])) {
    textEnd -= 1;
  }
  // The closing run counts only when it has space before it; otherwise the `#` are part of the text.
  const text = line.slice(start, closing < end && textEnd < closing ? textEnd : end);
  return LINE_TERMINATOR.test(text) ? undefined : { level: opening[1].length, text };
};

// A list item's first line: its indentation, its marker and the text after the marker.
const listLine = (line: string): { indent: string; marker: string; text: string | undefined } | undefined => {
  const opening = LIST_MARKER.exec(line);
  if (opening?.[1] === undefined || opening[2] === undefined) {
    return undefined;
  }
  const markerEnd = opening[1].length + opening[2].length;
  if (markerEnd === line.length) {
    return { indent: opening[1], marker: opening[2], text: undefined };
  }
  const text = line.slice(opening[0].length);
  return LINE_TERMINATOR.test(text) ? undefined : { indent: opening[1], marker: opening[2], text };
};

const leadingSpaces = (line: string): number => line.length - line.trimStart().length;

const sameMarks = (first: EditorNode, second: EditorNode): boolean => isDeepStrictEqual(first.marks, second.marks);

type EditorMark = NonNullable<EditorNode['marks']>[number];

const pushText = (nodes: EditorNode[], text: string, marks: EditorMark[]) => {
  if (text === '') {
    return;
  }
  const node: EditorNode = { type: 'text', text, ...(marks.length > 0 ? { marks } : {}) };
  const previous = nodes.at(-1);
  if (previous?.type === 'text' && sameMarks(previous, node)) {
    previous.text = `${previous.text ?? ''}${text}`;
    return;
  }
  nodes.push(node);
};

const isWordCharacterAt = (text: string, index: number): boolean => /[\p{L}\p{N}]/u.test(text[index] ?? '');

const closingDelimiter = (text: string, delimiter: string, from: number): number => {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
      continue;
    }
    if (
      text.startsWith(delimiter, index) &&
      text[index + delimiter.length] !== delimiter[0] &&
      text[index - 1] !== delimiter[0] &&
      !/\s/.test(text[index - 1] ?? ' ') &&
      (delimiter[0] !== '_' || !isWordCharacterAt(text, index + delimiter.length))
    ) {
      return index;
    }
  }
  return -1;
};

// Where the `]` that closes each `[` of `text` is; a `[` that nothing closes is left out. All of them are paired in
// one pass, because looking for the closer from each `[` in turn takes seconds on a long run of them.
const closingBrackets = (text: string): Map<number, number> => {
  const closers = new Map<number, number>();
  const open: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\\') {
      index += 1;
    } else if (character === '[') {
      open.push(index);
    } else if (character === ']') {
      const opener = open.pop();
      if (opener !== undefined) {
        closers.set(opener, index);
      }
    }
  }
  return closers;
};

// The brackets of the text parseInline was first given, and where in it the part being parsed starts.
type BracketScan = { closers: Map<number, number>; offset: number };

// What parseInline hands to the call for a link label or an emphasised span inside its text: how deep that call is,
// the brackets already paired, and the delimiters already found to have no closer from there on.
type InlineScan = { depth: number; brackets: BracketScan | undefined; unclosed: ReadonlySet<string> };

// How deep links and emphasis may sit inside one another. Every level reads its text again, so thousands of nested
// links take seconds and then overflow the stack. Past this depth their markers are text.
const MAX_INLINE_NESTING = 100;

const SAFE_LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

// The scheme a browser reads from `href`, in lower case, or undefined for a path or an anchor. A browser drops
// control characters and spaces before it reads the scheme, so they are passed over here.
const linkScheme = (href: string): string | undefined => {
  let scheme = '';
  for (const character of href) {
    if (character === ':' && scheme !== '') {
      return scheme.toLowerCase();
    }
    if (character > ' ') {
      if (!(scheme === '' ? /[a-z]/i : /[a-z0-9+.-]/i).test(character)) {
        return undefined;
      }
      scheme += character;
    }
  }
  return undefined;
};

// A link may go to a web address, a mail address, a phone number, or a path or anchor with no scheme. Any other
// scheme, such as javascript: or data:, can run script or open a local file on a click.
const isSafeLinkTarget = (href: string): boolean => {
  const scheme = linkScheme(href);
  return scheme === undefined || SAFE_LINK_SCHEMES.has(scheme);
};

const EMPHASIS: [string, string][] = [
  ['**', 'bold'],
  ['__', 'bold'],
  ['~~', 'strike'],
  ['*', 'italic'],
  ['_', 'italic'],
];

// Docmost's date element, written in Markdown as <time data-type="date" datetime="YYYY-MM-DD"></time>.
const DATE_ELEMENT = /^<time\s+data-type="date"\s+datetime="(\d{4}-\d{2}-\d{2})"\s*>\s*<\/time>/;

const isCalendarDate = (value: string): boolean => {
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

const leadingDate = (text: string): { date: string; length: number } | undefined => {
  const match = DATE_ELEMENT.exec(text);
  return match?.[1] !== undefined && isCalendarDate(match[1]) ? { date: match[1], length: match[0].length } : undefined;
};

// A run of backticks, and the next run after it that is longer.
type BacktickRun = { start: number; length: number; nextLonger?: BacktickRun };

const backtickRuns = (text: string): BacktickRun[] => {
  const runs = [...text.matchAll(/`+/g)].map((match): BacktickRun => ({ start: match.index, length: match[0].length }));
  const longer: BacktickRun[] = [];
  for (const run of [...runs].reverse()) {
    while ((longer.at(-1)?.length ?? Infinity) <= run.length) {
      longer.pop();
    }
    run.nextLonger = longer.at(-1);
    longer.push(run);
  }
  return runs;
};

type CodeSpanAt = (index: number) => { run: string; close: number };

// Finds the code spans of one text, for a reader that asks about its backticks from left to right. The answer for
// the backtick at `index` is the run of backticks from there on, and where the run that closes its code span starts,
// or -1 when the backticks are plain text. A span closes at the next run that is at least as long, and only when that
// run is exactly as long, so a span can hold shorter runs and line breaks. The runs are listed once, and a run too
// short to close the span is stepped over to the next longer one: searching the text again from every run takes
// seconds on a text made of them.
const codeSpanFinder = (text: string): CodeSpanAt => {
  let runs: BacktickRun[] | undefined;
  let current = 0;
  return (index) => {
    runs ??= backtickRuns(text);
    let opening = runs[current];
    while (opening !== undefined && opening.start + opening.length <= index) {
      current += 1;
      opening = runs[current];
    }
    if (opening === undefined || opening.start > index) {
      return { run: '`', close: -1 };
    }
    const length = opening.start + opening.length - index;
    let closing = runs[current + 1];
    while (closing !== undefined && closing.length < length) {
      closing = closing.nextLonger;
    }
    return { run: '`'.repeat(length), close: closing?.length === length ? closing.start : -1 };
  };
};

const parseInline = (
  text: string,
  marks: EditorMark[] = [],
  mentions?: MentionContext,
  outer?: InlineScan,
): EditorNode[] => {
  const nodes: EditorNode[] = [];
  // Text waiting to become a node: `held` is what stood before the last soft line break, each piece without its
  // trailing space, and `buffer` is what came after. A paragraph of many lines is then not copied once per line.
  let held: string[] = [];
  let buffer = '';
  const flush = () => {
    pushText(nodes, `${held.join('')}${buffer}`, marks);
    held = [];
    buffer = '';
  };
  const depth = outer?.depth ?? 0;
  const nests = depth < MAX_INLINE_NESTING;
  // A search that found no closer is not repeated: nothing further on in the text can close that delimiter either,
  // and nothing in a span inside the text can.
  const unclosed = new Set(outer?.unclosed);
  const codeSpanAt = codeSpanFinder(text);
  let brackets = outer?.brackets;
  const closingBracket = (opener: number): number => {
    brackets ??= { closers: closingBrackets(text), offset: 0 };
    const close = (brackets.closers.get(brackets.offset + opener) ?? -1) - brackets.offset;
    return close >= 0 && close < text.length ? close : -1;
  };
  // The first "]" at or after `from`, or the end of the text. It is asked for from left to right, so it is searched
  // for once and kept until the reader has passed it.
  let nextCloser = -1;
  const firstCloserFrom = (from: number): number => {
    if (nextCloser < from) {
      const found = text.indexOf(']', from);
      nextCloser = found === -1 ? text.length : found;
    }
    return nextCloser;
  };
  const inside = (start: number): InlineScan => ({
    depth: depth + 1,
    brackets: brackets === undefined ? undefined : { closers: brackets.closers, offset: brackets.offset + start },
    unclosed,
  });
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? '';
    const next = text[index + 1] ?? '';
    if (character === '\\' && next === '\n') {
      flush();
      nodes.push({ type: 'hardBreak' });
      index += 2;
      continue;
    }
    if (character === '\\' && next !== '' && ASCII_PUNCTUATION.test(next)) {
      buffer += next;
      index += 2;
      continue;
    }
    if (character === '\n') {
      const line = buffer.trimEnd();
      if (buffer.endsWith('  ')) {
        buffer = line;
        flush();
        nodes.push({ type: 'hardBreak' });
      } else {
        if (line !== '') {
          held.push(line);
        }
        buffer = ' ';
      }
      index += 1;
      continue;
    }
    if (character === '`') {
      const { run, close } = codeSpanAt(index);
      if (close !== -1) {
        flush();
        const code = text.slice(index + run.length, close).replaceAll('\n', ' ');
        pushText(nodes, /^ .* $/.test(code) && code.trim() !== '' ? code.slice(1, -1) : code, [{ type: 'code' }]);
        index = close + run.length;
        continue;
      }
      buffer += run;
      index += run.length;
      continue;
    }
    if (character === '@' && next === '[' && mentions !== undefined) {
      const labelEnd = closingBracket(index + 1);
      // A name is read as what stands between "@[" and the first "]", so a label with a "]" inside is no member's
      // name and is not looked up. Looking each one up reads a run of nested "@[" again from every one of them.
      // "(" or "[" after the "]" makes it a link with an "@" before it, as scanMentions reads it.
      const member =
        labelEnd !== -1 && firstCloserFrom(index + 2) === labelEnd && !'(['.includes(text[labelEnd + 1] ?? ' ')
          ? mentions.members.get(normalizeName(text.slice(index + 2, labelEnd)))
          : undefined;
      if (member !== undefined) {
        flush();
        nodes.push(mentionNode(member, mentions.creatorId));
        index = labelEnd + 1;
        continue;
      }
    }
    if (character === '!' && next === '[') {
      throw unsupportedMarkdown('images');
    }
    if (nests && character === '[') {
      const labelEnd = closingBracket(index);
      const target = labelEnd === -1 ? null : /^\(([^()\s]+)\)/.exec(text.slice(labelEnd + 1));
      if (target?.[1] !== undefined) {
        const end = labelEnd + 1 + target[0].length;
        if (!isSafeLinkTarget(target[1])) {
          // Kept as the text that was written, label included, so the page shows what was asked for and no link.
          buffer += text.slice(index, end);
          index = end;
          continue;
        }
        flush();
        nodes.push(
          ...parseInline(
            text.slice(index + 1, labelEnd),
            [...marks, { type: 'link', attrs: { href: target[1] } }],
            mentions,
            inside(index + 1),
          ),
        );
        index = end;
        continue;
      }
    }
    if (character === '<') {
      const dateElement = leadingDate(text.slice(index));
      if (dateElement !== undefined) {
        flush();
        nodes.push({ type: 'date', attrs: { date: dateElement.date } });
        index += dateElement.length;
        continue;
      }
      const autolink = /^<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/.exec(text.slice(index));
      if (autolink?.[1] !== undefined) {
        flush();
        pushText(nodes, autolink[1], [...marks, { type: 'link', attrs: { href: autolink[1] } }]);
        index += autolink[0].length;
        continue;
      }
    }
    const emphasis = EMPHASIS.find(
      ([delimiter]) =>
        text.startsWith(delimiter, index) &&
        !/\s/.test(text[index + delimiter.length] ?? ' ') &&
        (delimiter[0] !== '_' || !isWordCharacterAt(text, index - 1)),
    );
    if (nests && emphasis !== undefined) {
      const [delimiter, markType] = emphasis;
      const start = index + delimiter.length;
      const close = unclosed.has(delimiter) ? -1 : closingDelimiter(text, delimiter, start);
      if (close !== -1) {
        flush();
        nodes.push(...parseInline(text.slice(start, close), [...marks, { type: markType }], mentions, inside(start)));
        index = close + delimiter.length;
        continue;
      }
      unclosed.add(delimiter);
    }
    buffer += character;
    index += 1;
  }
  flush();
  return nodes.reduce<EditorNode[]>((merged, node) => {
    const previous = merged.at(-1);
    if (node.type === 'text' && previous?.type === 'text' && sameMarks(previous, node)) {
      previous.text = `${previous.text ?? ''}${node.text ?? ''}`;
    } else {
      merged.push(node);
    }
    return merged;
  }, []);
};

const textBlock = (
  type: string,
  text: string,
  attrs?: Record<string, unknown>,
  mentions?: MentionContext,
): EditorNode => {
  const content = parseInline(text.trim(), [], mentions);
  return { type, ...(attrs ? { attrs } : {}), ...(content.length > 0 ? { content } : {}) };
};

const startsBlock = (line: string): boolean =>
  fenceLine(line) !== undefined ||
  headingLine(line) !== undefined ||
  RULE_LINE.test(line) ||
  QUOTE_LINE.test(line) ||
  listLine(line) !== undefined;

const startsTable = (line: string, nextLine: string | undefined): boolean =>
  line.includes('|') && nextLine !== undefined && nextLine.includes('-') && TABLE_DIVIDER.test(nextLine);

const refuseUnsupportedLine = (line: string, nextLine: string | undefined) => {
  const trimmed = line.trim();
  if (startsTable(line, nextLine)) {
    throw unsupportedMarkdown('tables');
  }
  if (trimmed.startsWith(':::')) {
    throw unsupportedMarkdown('callouts');
  }
  if (trimmed.startsWith('$$')) {
    throw unsupportedMarkdown('math blocks');
  }
  let rest = trimmed;
  for (let date = leadingDate(rest); date !== undefined; date = leadingDate(rest)) {
    rest = rest.slice(date.length).trimStart();
  }
  if (/^<[a-zA-Z/!]/.test(rest)) {
    throw unsupportedMarkdown('HTML');
  }
};

// How deep quotes and lists may sit inside one another. Every level reads its lines again, so a line of thousands of
// markers takes seconds and then overflows the stack. Past this depth a quote or list marker is text of a paragraph.
const MAX_BLOCK_NESTING = 100;

type ListItemLines = { start: number; cuts: number[]; checked: boolean };

// Reads the list that starts at `start` without parsing its content: where each item starts, and how much of each of
// its lines is indentation, marker or task box (`cuts`) rather than content.
const readList = (lines: string[], start: number) => {
  const first = listLine(lines[start] ?? '');
  const indent = first?.indent.length ?? 0;
  const ordered = /\d/.test(first?.marker ?? '');
  const isTaskList = !ordered && TASK_TEXT.test(first?.text ?? '');
  const items: ListItemLines[] = [];
  // The first line with text after the blank line being read. It is looked for once for a run of blank lines: looking
  // again from each of them takes seconds on a long run.
  let nextFilled = start;
  let index = start;
  while (index < lines.length) {
    const match = listLine(lines[index] ?? '');
    if (match === undefined || match.indent.length !== indent || /\d/.test(match.marker) !== ordered) {
      break;
    }
    const contentIndent = indent + match.marker.length + 1;
    const task = isTaskList ? TASK_TEXT.exec(match.text ?? '') : null;
    const firstText = task === null ? (match.text ?? '') : (task[2] ?? '');
    const item: ListItemLines = {
      start: index,
      cuts: [(lines[index] ?? '').length - firstText.length],
      checked: task?.[1] === 'x' || task?.[1] === 'X',
    };
    index += 1;
    while (index < lines.length) {
      const line = lines[index] ?? '';
      if (line.trim() === '') {
        if (nextFilled <= index) {
          nextFilled = index + 1;
          while (nextFilled < lines.length && (lines[nextFilled] ?? '').trim() === '') {
            nextFilled += 1;
          }
        }
        const filledLine = lines[nextFilled];
        if (filledLine === undefined || leadingSpaces(filledLine) <= indent) {
          break;
        }
        item.cuts.push(line.length);
        index += 1;
        continue;
      }
      if (leadingSpaces(line) <= indent) {
        break;
      }
      item.cuts.push(Math.min(leadingSpaces(line), contentIndent));
      index += 1;
    }
    items.push(item);
  }
  return { ordered, isTaskList, startNumber: Number.parseInt(first?.marker ?? '1', 10), items, end: index };
};

const parseList = (
  lines: string[],
  start: number,
  mentions: MentionContext | undefined,
  depth: number,
): [EditorNode, number] => {
  const { ordered, isTaskList, startNumber, items, end } = readList(lines, start);
  return [
    {
      type: ordered ? 'orderedList' : isTaskList ? 'taskList' : 'bulletList',
      ...(ordered ? { attrs: { start: startNumber } } : {}),
      content: items.map((item): EditorNode => {
        const itemLines = item.cuts.map((cut, offset) => (lines[item.start + offset] ?? '').slice(cut));
        const body = parseBlocks(itemLines, mentions, depth + 1);
        return {
          type: isTaskList ? 'taskItem' : 'listItem',
          ...(isTaskList ? { attrs: { checked: item.checked } } : {}),
          content: body[0]?.type === 'paragraph' ? body : [{ type: 'paragraph' }, ...body],
        };
      }),
    },
    end,
  ];
};

// The line that closes the fence opened with `marker`, searching from `from`; lines.length when nothing closes it.
const closingFenceLine = (lines: string[], from: number, marker: string): number => {
  for (let index = from; index < lines.length; index += 1) {
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[index] ?? '')?.[1];
    if (closing !== undefined && closing[0] === marker[0] && closing.length >= marker.length) {
      return index;
    }
  }
  return lines.length;
};

const parseBlocks = (lines: string[], mentions?: MentionContext, depth = 0): EditorNode[] => {
  const blocks: EditorNode[] = [];
  const nests = depth < MAX_BLOCK_NESTING;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    refuseUnsupportedLine(line, lines[index + 1]);
    const fence = fenceLine(line);
    if (fence !== undefined) {
      const close = closingFenceLine(lines, index + 1, fence.marker);
      const code = lines.slice(index + 1, close).join('\n');
      index = close + 1;
      blocks.push({
        type: 'codeBlock',
        attrs: { language: fence.language === '' ? null : fence.language },
        ...(code === '' ? {} : { content: [{ type: 'text', text: code }] }),
      });
      continue;
    }
    const heading = headingLine(line);
    if (heading !== undefined) {
      blocks.push(textBlock('heading', heading.text, { level: heading.level }, mentions));
      index += 1;
      continue;
    }
    if (RULE_LINE.test(line)) {
      blocks.push({ type: 'horizontalRule' });
      index += 1;
      continue;
    }
    if (nests && QUOTE_LINE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE_LINE.test(lines[index] ?? '')) {
        quoted.push(QUOTE_LINE.exec(lines[index] ?? '')?.[1] ?? '');
        index += 1;
      }
      blocks.push({ type: 'blockquote', content: parseBlocks(quoted, mentions, depth + 1) });
      continue;
    }
    if (nests && listLine(line) !== undefined) {
      const [list, nextIndex] = parseList(lines, index, mentions, depth);
      blocks.push(list);
      index = nextIndex;
      continue;
    }
    const paragraph = [line.trimStart()];
    index += 1;
    while (index < lines.length && (lines[index] ?? '').trim() !== '' && !startsBlock(lines[index] ?? '')) {
      refuseUnsupportedLine(lines[index] ?? '', lines[index + 1]);
      paragraph.push((lines[index] ?? '').trimStart());
      index += 1;
    }
    blocks.push(textBlock('paragraph', paragraph.join('\n'), undefined, mentions));
  }
  return blocks;
};

// The mention scan: it hands the text outside code to `rewrite`, a line at a time, and puts the result back in place.
// Looking names up, writing sentinels and rendering @[Full Name] all go through it, so they agree on what is code,
// and it reads escapes and code spans the way parseInline does.
const mapInlineProse = (text: string, rewrite: (prose: string) => string): string => {
  const rewriteLines = (prose: string): string => prose.split('\n').map(rewrite).join('\n');
  const codeSpanAt = codeSpanFinder(text);
  let mapped = '';
  let proseStart = 0;
  let index = 0;
  while (index < text.length) {
    const next = text[index + 1] ?? '';
    if (text[index] === '\\' && (next === '\n' || (next !== '' && ASCII_PUNCTUATION.test(next)))) {
      index += 2;
      continue;
    }
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    const { run, close } = codeSpanAt(index);
    if (close === -1) {
      index += run.length;
      continue;
    }
    mapped += `${rewriteLines(text.slice(proseStart, index))}${text.slice(index, close + run.length)}`;
    index = close + run.length;
    proseStart = index;
  }
  return `${mapped}${rewriteLines(text.slice(proseStart))}`;
};

// The same for whole Markdown, following the blocks parseBlocks makes: a fence is code wherever it stands, also in a
// quote or a list item, and a code span can run over the lines of one paragraph. Returns one line for each line given.
const mapProseLines = (lines: string[], rewrite: (prose: string) => string, depth = 0): string[] => {
  const mapped: string[] = [];
  const nests = depth < MAX_BLOCK_NESTING;
  // A quote or a list item: its lines are scanned without the part cut from the front of each, which is put back after.
  const pushContainer = (container: string[], cuts: number[]) => {
    const inner = mapProseLines(
      container.map((line, offset) => line.slice(cuts[offset])),
      rewrite,
      depth + 1,
    );
    mapped.push(...container.map((line, offset) => `${line.slice(0, cuts[offset])}${inner[offset] ?? ''}`));
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '' || RULE_LINE.test(line)) {
      mapped.push(line);
      index += 1;
      continue;
    }
    const fence = fenceLine(line)?.marker;
    if (fence !== undefined) {
      const end = Math.min(closingFenceLine(lines, index + 1, fence) + 1, lines.length);
      mapped.push(...lines.slice(index, end));
      index = end;
      continue;
    }
    if (headingLine(line) !== undefined) {
      mapped.push(mapInlineProse(line, rewrite));
      index += 1;
      continue;
    }
    if (nests && QUOTE_LINE.test(line)) {
      let end = index;
      while (end < lines.length && QUOTE_LINE.test(lines[end] ?? '')) {
        end += 1;
      }
      const quoted = lines.slice(index, end);
      pushContainer(
        quoted,
        quoted.map((quote) => quote.length - (QUOTE_LINE.exec(quote)?.[1] ?? '').length),
      );
      index = end;
      continue;
    }
    if (nests && listLine(line) !== undefined) {
      const list = readList(lines, index);
      for (const item of list.items) {
        pushContainer(lines.slice(item.start, item.start + item.cuts.length), item.cuts);
      }
      index = list.end;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && (lines[end] ?? '').trim() !== '' && !startsBlock(lines[end] ?? '')) {
      end += 1;
    }
    const paragraph = lines.slice(index, end);
    // parseBlocks refuses a table and Docmost reads it row by row, so a code span there stays within its line.
    const hasTable = paragraph.some((row, offset) => startsTable(row, lines[index + offset + 1]));
    mapped.push(
      ...(hasTable
        ? paragraph.map((row) => mapInlineProse(row, rewrite))
        : mapInlineProse(paragraph.join('\n'), rewrite).split('\n')),
    );
    index = end;
  }
  return mapped;
};

const mapProse = (markdown: string, rewrite: (prose: string) => string): string =>
  mapProseLines(markdown.replaceAll('\r\n', '\n').split('\n'), rewrite).join('\n');

// Whether the character at `index` is escaped: an odd number of backslashes stands right before it.
const isEscapedAt = (text: string, index: number): boolean => {
  let backslashes = 0;
  while (text[index - 1 - backslashes] === '\\') {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
};

// "\@[Name]" is the text "@[Name]", not a mention, so the escaped "@" is taken out of what is searched for names.
const withoutEscapedAt = (prose: string): string =>
  prose.replace(/\\([\s\S])/g, (pair: string, escaped: string) => (escaped === '@' ? '' : pair));

const collectProse = (scan: (keep: (prose: string) => string) => void): string => {
  const prose: string[] = [];
  scan((text) => {
    prose.push(withoutEscapedAt(text));
    return text;
  });
  return prose.join('\n');
};

// Code is not a mention, so a name written inside it is not looked up and is not turned into one.
const mentionableText = (markdown: string): string => collectProse((keep) => mapProse(markdown, keep));

// A table cell is inline Markdown on its own, as planTableRows parses it: nothing carries from one cell to the next.
const mentionableCellText = (cell: string): string =>
  collectProse((keep) => mapInlineProse(cell.replaceAll('\r\n', '\n'), keep));

// Puts a token where each mention goes, for Docmost's own Markdown parser to carry into the text. A token is letters
// and digits between two private-use characters: unlike a member's name it holds nothing the parser could read as
// Markdown and split, and its random part keeps it apart from anything the page already holds.
const sentinelMarkdown = (
  markdown: string,
  members: Map<string, Member>,
): { markdown: string; tokens: Map<string, Member> } => {
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const keys = new Map<string, string>();
  const tokens = new Map<string, Member>();
  const marked = mapProse(markdown, (prose) => {
    let written = '';
    let cursor = 0;
    for (const { index, raw, name } of scanMentions(prose)) {
      const member = name === undefined ? undefined : members.get(normalizeName(name));
      if (name === undefined || member === undefined || isEscapedAt(prose, index)) {
        continue;
      }
      const key = keys.get(normalizeName(name)) ?? `${nonce}x${keys.size}`;
      keys.set(normalizeName(name), key);
      tokens.set(key, member);
      written += `${prose.slice(cursor, index)}${MENTION_SENTINEL_START}${key}${MENTION_SENTINEL_END}`;
      cursor = index + raw.length;
    }
    return `${written}${prose.slice(cursor)}`;
  });
  return { markdown: marked, tokens };
};

// Inline Markdown that Docmost's parser reads and parseInline keeps as plain text: inline math, inline HTML,
// character references, footnotes, highlights, bare links, links with a title, and reference links. A body holding
// any of it goes to Docmost's parser, also when it mentions someone. A match that turns out to be plain text only
// costs the second step that turns the tokens into mentions.
const DOCMOST_ONLY_INLINE = [
  /\$/,
  /<(?!time data-type="date"|https?:\/\/|mailto:)[a-zA-Z/!]/,
  /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i,
  /\[\^/,
  /==/,
  /(?<![<(])(?:https?:\/\/|www\.)/i,
  /\]\((?![^()\s]+\))/,
  /\]\[|^ {0,3}\[[^\]\n]+\]:/m,
];

const needsDocmostParser = (prose: string): boolean => DOCMOST_ONLY_INLINE.some((pattern) => pattern.test(prose));

// One alternative per label, longest first, so a name that starts another is not matched in its place. `exported`
// also accepts the backslash a Markdown export puts before punctuation.
const labelAlternatives = (labels: string[], exported: boolean): string =>
  [...labels]
    .sort((left, right) => right.length - left.length)
    .map((label) =>
      [...label]
        .map((character) =>
          // An export writes a backslash as two. Taking one or two would let a run of them be split in many ways,
          // which takes exponential time on a near miss.
          exported && character === '\\'
            ? '\\\\\\\\'
            : `${exported && ASCII_PUNCTUATION.test(character) ? '\\\\?' : ''}${escapeRegExp(character)}`,
        )
        .join(''),
    )
    .join('|');

// An address in inline Markdown: what follows "](" up to a space or the ")" that ends it, with one pair of brackets
// of its own allowed inside; an address between "<" and ">", whatever kind it is; and a web or mail address
// written out.
const LINK_ADDRESS =
  /\]\((?:[^\s()]|\([^\s()]*\))*|<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|(?:https?:\/\/|www\.|mailto:)[^\s<>\]]*/gi;

// Tells whether a place in `text` is inside an address, where "@Name" is part of the address and not a mention or
// text that reads like one. It is asked about places in the order they stand in the text.
const addressFinder = (text: string): ((index: number) => boolean) => {
  const addresses = [...text.matchAll(LINK_ADDRESS)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  let current = 0;
  return (index) => {
    while ((addresses[current]?.end ?? Infinity) <= index) {
      current += 1;
    }
    return (addresses[current]?.start ?? Infinity) <= index;
  };
};

// Every place the page's text reads "@Label" for one of `labels`, in document order: the label where a mention node
// stands, undefined where it is typed text. Docmost's Markdown export prints the two the same way.
const mentionOccurrences = (root: EditorNode, labels: string[]): (string | undefined)[] => {
  const pattern = new RegExp(`@(?:${labelAlternatives(labels, false)})`, 'g');
  const occurrences: (string | undefined)[] = [];
  const visit = (node: EditorNode) => {
    const children = node.content ?? [];
    if (node.type === 'codeBlock') {
      return;
    }
    if (!children.some((child) => child.type === 'text' || child.type === 'mention')) {
      children.forEach(visit);
      return;
    }
    let run = '';
    let marks: string | undefined;
    const mentionAt = new Map<number, string>();
    for (const child of children) {
      const childMarks = JSON.stringify(child.marks ?? []);
      // A change of marks prints as delimiters in Markdown, which end a name that runs across it.
      if (marks !== undefined && childMarks !== marks) {
        run += '\n';
      }
      marks = childMarks;
      if (child.type === 'text') {
        run += (child.marks ?? []).some((mark) => mark.type === 'code') ? '\n' : (child.text ?? '');
      } else if (isCarriedUserMention(child)) {
        mentionAt.set(run.length, mentionLabel(child));
        run += `@${mentionLabel(child)}`;
      } else {
        run += '\n';
      }
    }
    const inAddress = addressFinder(run);
    for (const match of run.matchAll(pattern)) {
      if (!inAddress(match.index)) {
        occurrences.push(mentionAt.get(match.index));
      }
    }
  };
  visit(root);
  return occurrences;
};

// Writes each mention node of `root` as @[Label] in the page's exported Markdown. The export prints a mention and
// typed text that reads the same alike, so the two are told apart by their order in the editor document.
export const applyMentionSyntax = (markdown: string, root: EditorNode): string => {
  const carried = carriedMentionLabels(root);
  const labels = [...new Set(carried)];
  if (labels.length === 0) {
    return markdown;
  }
  const occurrences = mentionOccurrences(root, labels);
  const pattern = new RegExp(`@(?:${labelAlternatives(labels, true)})`, 'g');
  let seen = 0;
  let aligned = true;
  const marked = mapProse(markdown, (prose) => {
    const inAddress = addressFinder(prose);
    return prose.replace(pattern, (raw: string, index: number) => {
      // A link to ".../@Name" is not one of the places the editor document counts.
      if (inAddress(index)) {
        return raw;
      }
      const label = occurrences[seen];
      seen += 1;
      if (label === undefined) {
        return raw;
      }
      const own = new RegExp(`^@(?:${labelAlternatives([label], true)})`).exec(raw);
      if (own === null) {
        aligned = false;
        return raw;
      }
      return `@[${label}]${raw.slice(own[0].length)}`;
    });
  });
  // The export and the editor document do not line up when the export prints some text differently. Then the first
  // place that reads like each mention is taken, in order.
  return aligned && seen === occurrences.length ? marked : markMentionsInOrder(markdown, carried);
};

const markMentionsInOrder = (markdown: string, labels: string[]): string => {
  // The label to place next and the pattern that finds it, kept from one line to the next.
  let next = 0;
  let pattern: { label: string; find: RegExp } | undefined;
  return mapProse(markdown, (prose) => {
    // The line is put together from its pieces: writing the whole line again for every mention takes seconds on a
    // line that holds thousands of them.
    let marked = '';
    let cursor = 0;
    const inAddress = addressFinder(prose);
    for (; next < labels.length; next += 1) {
      const label = labels[next] ?? '';
      if (pattern?.label !== label) {
        pattern = { label, find: new RegExp(`(?<![\\w@.])@${escapeRegExp(label)}(?![\\w@])`, 'g') };
      }
      pattern.find.lastIndex = cursor;
      let match = pattern.find.exec(prose);
      // A name inside a link's address is passed over: marking it would break the link and leave the mention out.
      while (match !== null && inAddress(match.index)) {
        match = pattern.find.exec(prose);
      }
      if (match === null) {
        break;
      }
      marked += `${prose.slice(cursor, match.index)}@[${label}]`;
      cursor = match.index + match[0].length;
    }
    return `${marked}${prose.slice(cursor)}`;
  });
};

// The member each carried mention under `nodes` points to, by normalized label, one entry per mention.
const storedMentions = (nodes: EditorNode[]): Map<string, Member[]> => {
  const stored = new Map<string, Member[]>();
  const visit = (node: EditorNode) => {
    if (isCarriedUserMention(node)) {
      const key = normalizeName(mentionLabel(node));
      stored.set(key, [...(stored.get(key) ?? []), { id: stringAttr(node, 'entityId'), name: mentionLabel(node) }]);
    }
    node.content?.forEach(visit);
  };
  nodes.forEach(visit);
  return stored;
};

export const normalizeHeading = (heading: string): string =>
  heading
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

const headingLevel = (node: EditorNode): number => (typeof node.attrs?.level === 'number' ? node.attrs.level : 1);

export const findSectionBlocks = (document: EditorNode, heading: string) => {
  const blocks = document.content ?? [];
  const headings = blocks.flatMap((block) =>
    block.type === 'heading'
      ? [
          {
            block,
            level: headingLevel(block),
            text: (block.content ?? []).map((child) => renderedUserMention(child) ?? inlineText(child, true)).join(''),
          },
        ]
      : [],
  );
  const matches = headings.filter((candidate) => normalizeHeading(candidate.text) === normalizeHeading(heading));
  const [match] = matches;
  if (match === undefined) {
    const listed = headings.slice(0, 50).map((candidate) => `${'#'.repeat(candidate.level)} ${candidate.text}`);
    throw new Error(
      `No heading matches "${heading}". Nothing changed.${listed.length > 0 ? ` The page's headings: ${listed.join('; ')}.` : ' The page has no headings.'}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `"${heading}" matches ${matches.length} headings, so the section is ambiguous; give one of them different text with replace_page_text first. Nothing changed.`,
    );
  }
  const start = blocks.indexOf(match.block);
  const next = blocks.findIndex(
    (block, index) => index > start && block.type === 'heading' && headingLevel(block) <= match.level,
  );
  return { heading: match.block, text: match.text, body: blocks.slice(start + 1, next === -1 ? blocks.length : next) };
};

export type TableRowsPlan = {
  table: EditorNode;
  index: number;
  rows: EditorNode[];
  tableNumber: number;
  columns: number;
};

const tablesIn = (document: EditorNode, heading: string | undefined): EditorNode[] =>
  (heading === undefined ? (document.content ?? []) : findSectionBlocks(document, heading).body).filter(
    (block) => block.type === 'table',
  );

/** Finds the table that new rows go into and builds the rows from inline Markdown cells. */
export const planTableRows = (
  document: EditorNode,
  input: { rows: string[][]; table?: number; heading?: string; position?: 'start' | 'end' },
  mentions?: MentionContext,
): TableRowsPlan => {
  const where = input.heading === undefined ? '' : ` under "${input.heading}"`;
  const tables = tablesIn(document, input.heading);
  if (tables.length === 0) {
    throw new DocmostError(`The page has no table${where}. Nothing changed.`);
  }
  if (input.table === undefined && tables.length > 1) {
    throw new DocmostError(
      `The page has ${tables.length} tables${where}; pass table (1 to ${tables.length}) to choose one. Nothing changed.`,
    );
  }
  const tableNumber = input.table ?? 1;
  const table = tables[tableNumber - 1];
  if (table === undefined) {
    throw new DocmostError(`There is no table ${tableNumber}${where}; the page has ${tables.length}. Nothing changed.`);
  }
  const existingRows = table.content ?? [];
  if (existingRows.some((row) => (row.content ?? []).some(isMergedCell))) {
    throw new DocmostError(`Table ${tableNumber} has merged cells, so rows can't be added to it. Nothing changed.`);
  }
  const headerRow = existingRows[0];
  const columns = headerRow?.content?.length ?? 0;
  if (headerRow === undefined || columns === 0) {
    throw new DocmostError(`Table ${tableNumber} has no columns. Nothing changed.`);
  }
  const context: RenderContext = { footnoteNumbers: footnoteNumbersIn(document) };
  const columnNames = (headerRow.content ?? [])
    .map((cell) => (cell.content ?? []).map((block) => inlineMarkdown(block.content ?? [], context)).join(' '))
    .join(', ');
  input.rows.forEach((cells, rowIndex) => {
    if (cells.length !== columns) {
      throw new DocmostError(
        `Row ${rowIndex + 1} has ${cells.length} cells, but table ${tableNumber} has ${columns} columns (${columnNames}). Nothing changed.`,
      );
    }
  });
  const modelRow = existingRows.at(-1) ?? headerRow;
  const rows = input.rows.map(
    (cells): EditorNode => ({
      type: 'tableRow',
      content: cells.map((cell, columnIndex) => {
        const content = parseInline(cell.replaceAll('\r\n', '\n').trim(), [], mentions);
        const colwidth = modelRow.content?.[columnIndex]?.attrs?.colwidth;
        return {
          type: 'tableCell',
          attrs: { colspan: 1, rowspan: 1, ...(colwidth === undefined ? {} : { colwidth }) },
          content: [{ type: 'paragraph', ...(content.length > 0 ? { content } : {}) }],
        };
      }),
    }),
  );
  const hasHeaderRow = (headerRow.content ?? []).every((cell) => cell.type === 'tableHeader');
  const index = input.position === 'start' ? (hasHeaderRow ? 1 : 0) : existingRows.length;
  return { table, index, rows, tableNumber, columns };
};

export const markdownToBlocks = (markdown: string, mentions?: MentionContext): EditorNode[] =>
  parseBlocks(markdown.replaceAll('\r\n', '\n').split('\n'), mentions);

const commentLine = (line: string, members: Map<string, Member>): EditorNode[] => {
  const nodes: EditorNode[] = [];
  let consumed = 0;
  for (const mention of mentionsWritten(line)) {
    // "\@[Name]" is the text "@[Name]": the backslash is left out, and the name was not looked up.
    if (isEscapedAt(line, mention.index)) {
      pushText(nodes, line.slice(consumed, mention.index - 1), []);
      consumed = mention.index;
      continue;
    }
    const member = members.get(normalizeName(mention.name));
    if (member === undefined) {
      continue;
    }
    pushText(nodes, line.slice(consumed, mention.index), []);
    nodes.push(mentionNode(member));
    consumed = mention.index + mention.raw.length;
  }
  pushText(nodes, line.slice(consumed), []);
  return nodes;
};

export const commentContent = (text: string, members: Map<string, Member>): EditorNode => ({
  type: 'doc',
  content: text
    .replaceAll('\r\n', '\n')
    .split(/\n{2,}/)
    .filter((block) => block.trim() !== '')
    .map((block) => ({
      type: 'paragraph',
      content: block
        .split('\n')
        .flatMap((line, index) => [...(index > 0 ? [{ type: 'hardBreak' }] : []), ...commentLine(line, members)]),
    })),
});

const hasMarkInRange = (block: EditorNode, start: number, end: number, markType: string): boolean => {
  let offset = 0;
  return (block.content ?? []).some((child) => {
    const childStart = offset;
    offset += inlineText(child, false).length;
    return offset > start && childStart < end && (child.marks ?? []).some((mark) => mark.type === markType);
  });
};

const commentIdSchema = z.looseObject({ commentId: z.string() });

const hasCommentMark = (node: EditorNode, commentId: string): boolean =>
  (node.marks ?? []).some(
    (mark) => mark.type === 'comment' && commentIdSchema.safeParse(mark.attrs).data?.commentId === commentId,
  ) || (node.content ?? []).some((child) => hasCommentMark(child, commentId));

const commentIdsIn = (node: EditorNode): string[] => [
  ...(node.marks ?? []).flatMap((mark) => {
    const commentId = mark.type === 'comment' ? commentIdSchema.safeParse(mark.attrs).data?.commentId : undefined;
    return commentId === undefined ? [] : [commentId];
  }),
  ...(node.content ?? []).flatMap(commentIdsIn),
];

const hasStaleMark = (node: EditorNode, isStale: (attrs: Record<string, unknown>) => boolean): boolean =>
  (node.marks ?? []).some(
    (mark) => mark.type === 'comment' && isStale(z.record(z.string(), z.unknown()).catch({}).parse(mark.attrs)),
  ) || (node.content ?? []).some((child) => hasStaleMark(child, isStale));

const countOverlapping = (text: string, searchText: string): number => {
  let count = 0;
  for (let at = text.indexOf(searchText); at >= 0; at = text.indexOf(searchText, at + 1)) {
    count += 1;
  }
  return count;
};

export type QuoteMatch = { block: EditorNode; start: number; end: number; text: string };

export const findQuote = (document: EditorNode, quote: string): QuoteMatch => {
  const plan = planInPlaceEdit(document, quote.replaceAll('\r\n', '\n'), '', false);
  if ('ambiguousMatches' in plan) {
    throw new DocmostError(
      `Refused: the quote appears ${plan.ambiguousMatches} times; include more surrounding text. Nothing was posted.`,
    );
  }
  if ('reason' in plan) {
    throw new DocmostError(`Refused: ${plan.reason.replace('oldText', 'the quote')}. Nothing was posted.`);
  }
  const [match] = plan.matches;
  const start = match?.starts[0];
  if (match === undefined || start === undefined) {
    throw new DocmostError('Refused: the quote was not found. Nothing was posted.');
  }
  if (match.block.type === 'codeBlock') {
    throw new DocmostError(
      'Refused: the quote is inside a code block, which cannot hold comments. Nothing was posted.',
    );
  }
  const end = start + match.length;
  const blockText = (match.block.content ?? []).map((child) => inlineText(child, false)).join('');
  const occurrences = countOverlapping(blockText, blockText.slice(start, end));
  if (occurrences > 1) {
    throw new DocmostError(
      `Refused: the quote appears ${occurrences} times; include more surrounding text. Nothing was posted.`,
    );
  }
  if (hasMarkInRange(match.block, start, end, 'comment')) {
    throw new DocmostError(
      'Refused: the quoted text already has a comment, and Docmost keeps one comment per stretch of text; reply to that comment instead. Nothing was posted.',
    );
  }
  return { block: match.block, start, end, text: blockText.slice(start, end) };
};

export type DocmostSpace = z.infer<typeof spaceSchema>;
export type DocmostTreePage = z.infer<typeof treePageSchema>;
export type DocmostTreeNode = DocmostTreePage & { children?: DocmostTreeNode[] };
export type DocmostSearchResult = z.infer<typeof searchResultSchema>;
export type DocmostRevision = z.infer<typeof revisionSchema>;
export type DocmostRecentPage = z.infer<typeof recentPageSchema>;
export type DocmostLinkedPage = z.infer<typeof linkedPageSchema>;
export type DocmostPage = Omit<z.infer<typeof pageSchema>, 'content'> & { markdown: string };

export type ContentOperation = 'replace' | 'append' | 'prepend';

export type PagePlacement = {
  beforePageId?: string;
  afterPageId?: string;
};

export type CreatePageInput = PagePlacement & {
  spaceId?: string;
  parentPageId?: string;
  title: string;
  markdown: string;
  icon?: string;
};

export type UpdatePageInput = {
  pageId: string;
  title?: string;
  markdown?: string;
  operation: ContentOperation;
  icon?: string;
  expectedUpdatedAt?: string;
};

export type EditPageResult = {
  page: DocmostPage;
  replacements: number;
  editedInPlace: boolean;
  liveMerge: boolean;
  liveMergeSkipped?: string;
  mentionsFailed?: string;
};

export type SectionOperation = 'replace' | 'append' | 'prepend' | 'delete';

export type EditSectionInput = {
  pageId: string;
  heading: string;
  operation: SectionOperation;
  markdown?: string;
  expectedUpdatedAt?: string;
};

export type EditPageInput = {
  pageId: string;
  oldText: string;
  newText: string;
  replaceAll: boolean;
};

export type RestorePageRevisionInput = {
  pageId: string;
  historyId: string;
  expectedUpdatedAt?: string;
};

export type DuplicatePageInput = PagePlacement & {
  pageId: string;
  parentPageId?: string;
  spaceId?: string;
};

export type MovePageInput = PagePlacement & {
  pageId: string;
  parentPageId?: string;
  spaceId?: string;
};

export type AddCommentInput = {
  pageId: string;
  text: string;
  quote?: string;
};

export type AddCommentResult = {
  comment: DocmostComment;
  anchored?: boolean;
  anchorMissing?: string;
};

export type UpdatePageLabelsInput = {
  pageId: string;
  add?: string[];
  remove?: string[];
};

export type UploadAttachmentInput = {
  pageId: string;
  altText?: string;
} & ({ filePath: string } | { fileName: string; content: string });

export type AddTableRowsInput = {
  pageId: string;
  rows: string[][];
  table?: number;
  heading?: string;
  position?: 'start' | 'end';
  expectedUpdatedAt?: string;
};

export type ExportFormat = 'markdown' | 'html';

export type ExportPageInput = {
  pageId: string;
  format: ExportFormat;
  includeChildren?: boolean;
  includeAttachments?: boolean;
  outputPath: string;
  overwrite?: boolean;
};

export type ExportSpaceInput = {
  spaceId: string;
  format: ExportFormat;
  includeAttachments?: boolean;
  outputPath: string;
  overwrite?: boolean;
};

export type ImportFilesInput = {
  path: string;
  spaceId?: string;
  parentPageId?: string;
};

export type CreateSpaceInput = {
  name: string;
  slug: string;
  description?: string;
};

export type UpdateSpaceInput = {
  spaceId: string;
  name?: string;
  slug?: string;
  description?: string;
};

export class DocmostError extends Error {
  status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

class MissingEndpointError extends DocmostError {}

const normalizeLabelName = (name: string): string => name.trim().replace(/\s+/g, '-').toLowerCase();

const LABEL_NAME_PATTERN = /^[a-z0-9_-][a-z0-9_~-]*$/;
const MAX_LABEL_NAME_LENGTH = 100;

const readErrorMessage = async (response: Response): Promise<string> => {
  const rawBody = await response.text();
  try {
    const parsedBody = errorBodySchema.safeParse(JSON.parse(rawBody));
    if (parsedBody.success) {
      const { message } = parsedBody.data;
      return Array.isArray(message) ? message.join('; ') : message;
    }
  } catch {
    // body was not JSON; fall through to the raw text
  }
  return rawBody.slice(0, 300) || response.statusText;
};

const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response;
  try {
    // Following a redirect would send the request, with its password, session or file, to an address nobody set.
    response = await fetch(url, { ...init, redirect: 'manual' });
  } catch (error) {
    // Only a network failure's own reason is passed on. Any other error can quote a header, and so the session.
    const reason =
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : `the request could not be sent (${error instanceof Error ? error.name : 'unknown error'})`;
    throw new DocmostError(`Could not reach ${url}: ${reason}`);
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    const destination = location !== null && URL.canParse(location, url) ? new URL(location, url).origin : undefined;
    void response.body?.cancel();
    throw new DocmostError(
      `${new URL(url).origin} answered with a redirect${destination === undefined ? '' : ` to ${destination}`}, which this server does not follow. Set DOCMOST_URL to the address that serves Docmost.`,
    );
  }
  return response;
};

const EMPTY_TABLE_ROW = /^\|(?:\s*\|)+$/;
const TABLE_SEPARATOR_ROW = /^\|(?:\s*:?-+:?\s*\|)+$/;
const TABLE_ROW = /^\|.*\|$/;

// Docmost exports a header row as an empty header followed by that row in the body; writing it back would add a blank header row.
export const restoreTableHeaders = (markdown: string): string => {
  const lines = markdown.split('\n');
  // The restored lines are collected in a new array: cutting each empty header out of `lines` in place moves every
  // line after it, which takes seconds on a page of many small tables.
  const restored: string[] = [];
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const headerRow = lines[lineIndex] ?? '';
    const separatorRow = lines[lineIndex + 1];
    const firstBodyRow = lines[lineIndex + 2];
    if (
      separatorRow !== undefined &&
      firstBodyRow !== undefined &&
      EMPTY_TABLE_ROW.test(headerRow) &&
      TABLE_SEPARATOR_ROW.test(separatorRow) &&
      TABLE_ROW.test(firstBodyRow)
    ) {
      // The body row becomes the header. The separator is read again as the row that follows it, as it was before.
      restored.push(firstBodyRow);
      lines[lineIndex + 2] = separatorRow;
      lineIndex += 2;
    } else {
      restored.push(headerRow);
      lineIndex += 1;
    }
  }
  return restored.join('\n');
};

const toPage = ({ content, ...page }: z.infer<typeof pageSchema>): DocmostPage => ({
  ...page,
  markdown: typeof content === 'string' ? restoreTableHeaders(content) : '',
});

export const normalizePageReference = (pageReference: string): string => {
  const trimmedReference = pageReference.trim();
  const pathMatch = trimmedReference.match(/\/p\/([^/?#]+)/);
  if (!pathMatch?.[1]) {
    return trimmedReference;
  }
  const pageSlug = pathMatch[1];
  return pageSlug.slice(pageSlug.lastIndexOf('-') + 1);
};

export const positionAfter = (lastPosition: string | undefined): string => {
  try {
    return positionBetween(lastPosition, undefined);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DocmostError(`Unexpected page position "${lastPosition}" from Docmost (${reason}).`);
  }
};

export const createDocmostClient = (config: DocmostConfig) => {
  let tokenPromise: Promise<string> | undefined;

  const readCachedToken = async (): Promise<string | undefined> => {
    try {
      // A session file that is a link, or that another account wrote, is not this account's session.
      const fileStats = await lstat(config.sessionFile);
      const cachedSession = sessionFileSchema.safeParse(JSON.parse(await readFile(config.sessionFile, 'utf8')));
      if (
        fileStats.isFile() &&
        ownedByThisUser(fileStats) &&
        cachedSession.success &&
        cachedSession.data.baseUrl === config.baseUrl &&
        cachedSession.data.email === config.email
      ) {
        return cachedSession.data.token;
      }
    } catch {
      // no usable cached session; a fresh login follows
    }
    return undefined;
  };

  const saveSession = async (token: string) => {
    const folder = dirname(config.sessionFile);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const folderStats = await lstat(folder);
    // A cache folder that is a link, or that another account owns, could hand the session to someone else.
    if (!folderStats.isDirectory() || !ownedByThisUser(folderStats)) {
      return;
    }
    await chmod(folder, 0o700);
    // Written under a new name and moved into place, so a file planted at the session path is replaced, not followed.
    const temporary = join(folder, `session-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ baseUrl: config.baseUrl, email: config.email, token }), {
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, config.sessionFile);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  };

  const login = async (): Promise<string> => {
    const response = await request(`${config.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: config.email, password: config.password }),
    });
    if (!response.ok) {
      throw new DocmostError(`Docmost login failed (${response.status}): ${await readErrorMessage(response)}`);
    }

    const tokenCookie = response.headers.getSetCookie().find((cookie) => cookie.startsWith('authToken='));
    const token = tokenCookie?.slice('authToken='.length).split(';')[0];
    if (!token) {
      const loginBody = loginBodySchema.safeParse(await response.json().catch(() => undefined));
      const needsMfa = loginBody.success && (loginBody.data.data?.userHasMfa || loginBody.data.data?.requiresMfaSetup);
      throw new DocmostError(
        needsMfa
          ? 'Docmost login needs MFA for this account, which this server cannot complete; set DOCMOST_AUTH_TOKEN to the authToken cookie of a browser signed in to Docmost instead.'
          : 'Docmost login returned no session token.',
      );
    }

    await saveSession(token).catch(() => undefined);
    return token;
  };

  const setTokenPromise = (nextToken: Promise<string>): Promise<string> => {
    tokenPromise = nextToken;
    nextToken.catch(() => {
      if (tokenPromise === nextToken) {
        tokenPromise = undefined;
      }
    });
    return nextToken;
  };

  const getToken = (): Promise<string> =>
    config.authToken !== undefined
      ? Promise.resolve(config.authToken)
      : (tokenPromise ?? setTokenPromise(readCachedToken().then((cachedToken) => cachedToken ?? login())));

  const authorizedRequest = async (
    endpoint: string,
    headers: Record<string, string>,
    body: string | FormData,
  ): Promise<Response> => {
    const send = (token: string) =>
      request(`${config.baseUrl}/api${endpoint}`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${token}` },
        body,
      });

    const usedToken = getToken();
    let response = await send(await usedToken);
    if (response.status === 401 && config.authToken !== undefined) {
      throw new DocmostError(
        'Docmost rejected DOCMOST_AUTH_TOKEN (401): the session has expired or was signed out. Copy a fresh authToken cookie from a browser signed in to Docmost.',
        401,
      );
    }
    if (response.status === 401) {
      const freshToken = tokenPromise === usedToken ? setTokenPromise(login()) : getToken();
      response = await send(await freshToken);
    }
    if (!response.ok) {
      const message = await readErrorMessage(response);
      const failure = `Docmost ${endpoint} failed (${response.status}): ${message}`;
      throw response.status === 404 && message.startsWith('Cannot POST ')
        ? new MissingEndpointError(failure, response.status)
        : new DocmostError(failure, response.status);
    }
    return response;
  };

  const post = async <ResponseSchema extends z.ZodType>(
    endpoint: string,
    body: object | FormData,
    responseSchema: ResponseSchema,
  ): Promise<z.infer<ResponseSchema>> => {
    const response =
      body instanceof FormData
        ? await authorizedRequest(endpoint, {}, body)
        : await authorizedRequest(endpoint, { 'content-type': 'application/json' }, JSON.stringify(body));
    const envelope = z.object({ data: z.unknown() }).safeParse(await response.json().catch(() => undefined));
    const parsedData = responseSchema.safeParse(envelope.success ? envelope.data.data : undefined);
    if (!parsedData.success) {
      throw new DocmostError(`Unexpected response from Docmost ${endpoint}: ${z.prettifyError(parsedData.error)}`);
    }
    return parsedData.data;
  };

  const collectPages = async <ItemSchema extends z.ZodType>(
    endpoint: string,
    body: object,
    itemSchema: ItemSchema,
    maxItems = MAX_LIST_ITEMS,
  ): Promise<{ items: z.infer<ItemSchema>[]; complete: boolean }> => {
    const collectedItems: z.infer<ItemSchema>[] = [];
    let cursor: string | undefined;
    let dropped = false;
    do {
      const result = await post(endpoint, { ...body, limit: PAGE_SIZE, cursor }, paginatedSchema(itemSchema));
      const room = maxItems - collectedItems.length;
      collectedItems.push(...result.items.slice(0, room));
      dropped = result.items.length > room;
      const nextCursor = result.meta.hasNextPage ? (result.meta.nextCursor ?? undefined) : undefined;
      // A server that offers another page with nothing on this one, or the same cursor twice, would be asked without
      // end. The list stops there and is reported as cut short.
      if (nextCursor !== undefined && (result.items.length === 0 || nextCursor === cursor)) {
        dropped = true;
        cursor = undefined;
      } else {
        cursor = nextCursor;
      }
    } while (cursor && collectedItems.length < maxItems);
    return { items: collectedItems, complete: cursor === undefined && !dropped };
  };

  const collectAllPages = async <ItemSchema extends z.ZodType>(
    endpoint: string,
    body: object,
    itemSchema: ItemSchema,
  ): Promise<z.infer<ItemSchema>[]> => (await collectPages(endpoint, body, itemSchema)).items;

  const fetchCursorPage = async <ItemSchema extends z.ZodType>(
    endpoint: string,
    body: object,
    itemSchema: ItemSchema,
    limit: number,
    cursor?: string,
  ): Promise<{ items: z.infer<ItemSchema>[]; nextCursor: string | null }> => {
    const result = await post(endpoint, { ...body, limit, cursor }, paginatedSchema(itemSchema));
    return { items: result.items, nextCursor: result.meta.hasNextPage ? (result.meta.nextCursor ?? null) : null };
  };

  const requireVersion = async <Result>(version: string, call: Promise<Result>): Promise<Result> => {
    try {
      return await call;
    } catch (error) {
      if (error instanceof MissingEndpointError) {
        throw new DocmostError(`This needs Docmost ${version} or newer (${error.message}).`, error.status);
      }
      throw error;
    }
  };

  const pageUrl = (slugId: string): string => `${config.baseUrl}/p/${slugId}`;

  const fileUrlPath = (attachmentId: string, fileName: string): string =>
    `/api/files/${attachmentId}/${encodeURIComponent(fileName)}`;

  const listSpaces = (): Promise<{ items: DocmostSpace[]; complete: boolean }> =>
    collectPages('/spaces', {}, spaceSchema);

  const searchPages = async (
    query: string,
    spaceId?: string,
    limit = 20,
    offset = 0,
  ): Promise<DocmostSearchResult[]> => {
    const result = await post(
      '/search',
      { query, spaceId, limit, offset },
      z.object({ items: z.array(searchResultSchema) }),
    );
    return result.items;
  };

  const getPage = async (pageId: string): Promise<DocmostPage> => {
    const page = toPage(
      await post('/pages/info', { pageId: normalizePageReference(pageId), format: 'markdown' }, pageSchema),
    );
    if (!page.markdown.includes('@')) {
      return page;
    }
    const editor = await post('/pages/info', { pageId: page.id }, editorPageSchema);
    return editor.content ? { ...page, markdown: applyMentionSyntax(page.markdown, editor.content) } : page;
  };

  const listPageHistory = (pageReference: string, limit: number, cursor?: string) =>
    fetchCursorPage('/pages/history', { pageId: normalizePageReference(pageReference) }, revisionSchema, limit, cursor);

  const getPageRevision = async (historyId: string) => {
    const { content, ...revision } = await post(
      '/pages/history/info',
      { historyId: historyId.trim() },
      revisionContentSchema,
    );
    return { ...revision, markdown: content ? editorToMarkdown(content) : '' };
  };

  const readOwnedRevision = async (pageReference: string, historyId: string) => {
    const revision = await getPageRevision(historyId);
    const normalized = normalizePageReference(pageReference);
    if (normalized !== revision.pageId && normalized !== revision.slugId) {
      throw new DocmostError(`Revision ${revision.id} belongs to another page, not ${pageReference}.`);
    }
    return revision;
  };

  const diffPageVersions = async (input: {
    pageId: string;
    fromHistoryId: string;
    toHistoryId?: string;
    context: number;
    maxLines: number;
  }) => {
    const fromId = input.fromHistoryId.trim();
    const toId = input.toHistoryId?.trim();
    if (toId !== undefined && toId === fromId) {
      throw new DocmostError(`Revision ${fromId} cannot be compared with itself.`);
    }
    const from = await readOwnedRevision(input.pageId, fromId);
    const to =
      toId === undefined
        ? await post('/pages/info', { pageId: from.pageId }, editorPageSchema).then((page) => ({
            historyId: 'current',
            createdAt: page.updatedAt ?? null,
            title: page.title ?? null,
            markdown: page.content ? editorToMarkdown(page.content) : '',
          }))
        : await readOwnedRevision(input.pageId, toId).then((revision) => ({
            historyId: revision.id,
            createdAt: revision.createdAt,
            title: revision.title ?? null,
            markdown: revision.markdown,
          }));
    const compared = unifiedDiff(from.markdown, to.markdown, { context: input.context, maxLines: input.maxLines });
    return {
      pageId: from.pageId,
      from: {
        historyId: from.id,
        createdAt: from.createdAt,
        author: from.lastUpdatedBy?.name ?? null,
        title: from.title ?? null,
      },
      to: { historyId: to.historyId, createdAt: to.createdAt, title: to.title },
      titleChanged: (from.title ?? null) !== to.title,
      stats: { added: compared.added, removed: compared.removed },
      truncated: compared.truncated,
      nextFromLine: compared.nextFromLine,
      diff: compared.diff,
    };
  };

  const listRecentPages = (spaceId: string | undefined, limit: number, cursor?: string) =>
    fetchCursorPage('/pages/recent', { spaceId }, recentPageSchema, limit, cursor);

  const getBreadcrumbs = (pageReference: string): Promise<DocmostTreePage[]> =>
    post('/pages/breadcrumbs', { pageId: normalizePageReference(pageReference) }, z.array(treePageSchema));

  const getCurrentUser = () => post('/users/me', {}, currentUserSchema);

  const listWorkspaceMembers = (query: string | undefined, limit: number, cursor?: string) =>
    fetchCursorPage('/workspace/members', { query }, workspaceMemberSchema, limit, cursor);

  const listBacklinks = (pageReference: string, direction: 'incoming' | 'outgoing', limit: number, cursor?: string) =>
    requireVersion(
      '0.90',
      fetchCursorPage(
        '/pages/backlinks',
        { pageId: normalizePageReference(pageReference), direction },
        linkedPageSchema,
        limit,
        cursor,
      ),
    );

  const pageLabels = (pageId: string) =>
    requireVersion('0.90', collectAllPages('/pages/labels', { pageId }, labelSchema));

  const listPageLabels = async (pageId: string): Promise<string[] | undefined> => {
    try {
      return (await collectAllPages('/pages/labels', { pageId }, labelSchema)).map((label) => label.name);
    } catch (error) {
      if (error instanceof MissingEndpointError) {
        return undefined;
      }
      throw error;
    }
  };

  const updatePageLabels = async (input: UpdatePageLabelsInput): Promise<string[]> => {
    const pageId = normalizePageReference(input.pageId);
    const add = [...new Set((input.add ?? []).map(normalizeLabelName))];
    const remove = [...new Set((input.remove ?? []).map(normalizeLabelName))];
    const invalid = add.filter((name) => name.length > MAX_LABEL_NAME_LENGTH || !LABEL_NAME_PATTERN.test(name));
    if (invalid.length > 0) {
      throw new DocmostError(
        `Refused: invalid label name ${invalid.map((name) => `"${name}"`).join(', ')}; labels hold up to ${MAX_LABEL_NAME_LENGTH} letters, numbers, hyphens, underscores and tildes, and cannot start with a tilde. Nothing changed.`,
      );
    }
    const addedAndRemoved = add.filter((name) => remove.includes(name));
    if (addedAndRemoved.length > 0) {
      throw new DocmostError(`Refused: ${addedAndRemoved.join(', ')} is in both add and remove. Nothing changed.`);
    }
    const current = await pageLabels(pageId);
    const missing = remove.filter((name) => !current.some((label) => label.name === name));
    if (missing.length > 0) {
      const names = current.map((label) => label.name);
      throw new DocmostError(
        `Refused: the page has no ${missing.join(', ')} label; its labels are ${names.length > 0 ? names.join(', ') : 'none'}. Nothing changed.`,
      );
    }
    if (add.length > 0) {
      await post('/pages/labels/add', { pageId, names: add }, z.unknown());
    }
    for (const label of current.filter((candidate) => remove.includes(candidate.name))) {
      await post('/pages/labels/remove', { pageId, labelId: label.id }, z.unknown());
    }
    return (await pageLabels(pageId)).map((label) => label.name);
  };

  const findPagesByLabel = (label: string, spaceId: string | undefined, limit: number, cursor?: string) =>
    requireVersion('0.90', fetchCursorPage('/labels/pages', { name: label, spaceId }, linkedPageSchema, limit, cursor));

  const resolvePageId = async (pageReference: string): Promise<string> => {
    const normalizedReference = normalizePageReference(pageReference);
    return UUID_PATTERN.test(normalizedReference) ? normalizedReference : (await getPage(normalizedReference)).id;
  };

  const sidebarBody = async (target: { spaceId: string } | { parentPageId: string }) =>
    'spaceId' in target ? { spaceId: target.spaceId } : { pageId: await resolvePageId(target.parentPageId) };

  const listChildPages = async (
    target: { spaceId: string } | { parentPageId: string },
  ): Promise<{ items: DocmostTreePage[]; complete: boolean }> =>
    collectPages('/pages/sidebar-pages', await sidebarBody(target), treePageSchema);

  // Docmost's sidebar endpoint returns one level. depth walks it, sharing the 1000-page cap.
  const listPageTree = async (
    target: { spaceId: string } | { parentPageId: string },
    depth: number,
  ): Promise<{ items: DocmostTreeNode[]; complete: boolean }> => {
    let remaining = MAX_LIST_ITEMS;
    const walk = async (
      nodeTarget: { spaceId: string } | { parentPageId: string },
      levels: number,
    ): Promise<{ items: DocmostTreeNode[]; complete: boolean }> => {
      if (remaining <= 0) {
        return { items: [], complete: false };
      }
      const { items, complete } = await collectPages(
        '/pages/sidebar-pages',
        await sidebarBody(nodeTarget),
        treePageSchema,
        remaining,
      );
      remaining -= items.length;
      if (levels <= 1) {
        return { items, complete };
      }
      let treeComplete = complete;
      const withChildren: DocmostTreeNode[] = [];
      for (const page of items) {
        if (!page.hasChildren) {
          withChildren.push({ ...page, children: [] });
          continue;
        }
        if (remaining <= 0) {
          treeComplete = false;
          withChildren.push({ ...page, children: [] });
          continue;
        }
        const children = await walk({ parentPageId: page.id }, levels - 1);
        if (!children.complete) {
          treeComplete = false;
        }
        withChildren.push({ ...page, children: children.items });
      }
      return { items: withChildren, complete: treeComplete };
    };
    return walk(target, depth);
  };

  const siblingPosition = async (
    target: { spaceId: string } | { parentPageId: string },
    excludePageId: string | undefined,
    placement: PagePlacement,
  ): Promise<string> => {
    const where = 'parentPageId' in target ? 'under that parent' : 'at that space root';
    const listed = await collectPages(
      '/pages/sidebar-pages',
      await sidebarBody(target),
      treePageSchema,
      MAX_PLACEMENT_SIBLINGS,
    );
    if (!listed.complete) {
      throw new DocmostError(
        `There are more than ${MAX_PLACEMENT_SIBLINGS} pages ${where}, too many to check where the page goes. Nothing changed.`,
      );
    }
    const siblings = listed.items.filter((sibling) => sibling.id !== excludePageId);
    const ordered = [...siblings].sort((left, right) =>
      (left.position ?? '') < (right.position ?? '') ? -1 : left.position === right.position ? 0 : 1,
    );
    const anchor = async (reference: string | undefined) => {
      if (reference === undefined) {
        return undefined;
      }
      const normalized = normalizePageReference(reference);
      const sibling = ordered.find((candidate) => candidate.id === normalized || candidate.slugId === normalized);
      if (sibling === undefined) {
        const page = await getPage(reference);
        if (page.id === excludePageId) {
          throw new DocmostError('A page cannot be placed before or after itself. Nothing changed.');
        }
        throw new DocmostError(
          `${page.title ?? page.id} is not a sibling ${where}, so it cannot set where the page goes. Nothing changed.`,
        );
      }
      if (!sibling.position) {
        throw new DocmostError(
          `${sibling.title ?? sibling.id} has no sidebar position, so it cannot set where the page goes. Nothing changed.`,
        );
      }
      return sibling;
    };

    const after = await anchor(placement.afterPageId);
    const before = await anchor(placement.beforePageId);
    if (after !== undefined && before !== undefined && after.id === before.id) {
      throw new DocmostError('beforePageId and afterPageId must be two different siblings. Nothing changed.');
    }

    let lower = after?.position ?? undefined;
    let upper = before?.position ?? undefined;
    if (after !== undefined && before !== undefined) {
      if ((after.position ?? '') >= (before.position ?? '')) {
        throw new DocmostError(
          `${after.title ?? after.id} does not come before ${before.title ?? before.id} in the sidebar. Nothing changed.`,
        );
      }
      const betweenThem = ordered.some(
        (sibling) =>
          sibling.id !== after.id &&
          sibling.id !== before.id &&
          (sibling.position ?? '') > (after.position ?? '') &&
          (sibling.position ?? '') < (before.position ?? ''),
      );
      if (betweenThem) {
        throw new DocmostError(
          `${after.title ?? after.id} and ${before.title ?? before.id} are not next to each other. Nothing changed.`,
        );
      }
    } else if (after !== undefined) {
      const index = ordered.findIndex((sibling) => sibling.id === after.id);
      upper = ordered[index + 1]?.position ?? undefined;
    } else if (before !== undefined) {
      const index = ordered.findIndex((sibling) => sibling.id === before.id);
      lower = index > 0 ? (ordered[index - 1]?.position ?? undefined) : undefined;
    }

    try {
      return positionBetween(lower, upper);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new DocmostError(
        `Could not place the page between those siblings (${reason}). Nothing changed.${/ characters; /.test(reason) ? ' Too many pages were placed in this one gap: put the page at the end, or move one of the two neighbours first.' : ''}`,
      );
    }
  };

  let accountId: Promise<string> | undefined;
  const currentAccountId = (): Promise<string> => {
    if (accountId === undefined) {
      const lookup = getCurrentUser().then((current) => current.user.id);
      accountId = lookup;
      // A failed lookup is not kept, so the next mention asks Docmost again.
      lookup.catch(() => {
        if (accountId === lookup) {
          accountId = undefined;
        }
      });
    }
    return accountId;
  };

  // `mentionable` is the text outside code, from mentionableText or mentionableCellText.
  // `stored` holds the mentions of the text this write replaces: a name among them keeps the member it points to.
  const mentionContext = async (
    mentionable: string,
    refused: string,
    stored?: Map<string, Member[]>,
  ): Promise<MentionContext | undefined> => {
    const members = await findMembers(
      mentionable,
      `${refused} To write "@[" as text and not as a mention, put a backslash before the "@" or put it in code.`,
      stored,
    );
    return members.size === 0 ? undefined : { members, creatorId: await currentAccountId() };
  };

  const preparePageContent = async (
    markdown: string,
    refused: string,
    stored?: Map<string, Member[]>,
  ): Promise<{ content: string | EditorNode; format: 'markdown' | 'json'; splice?: Map<string, Member> }> => {
    const prose = mentionableText(markdown);
    const context = await mentionContext(prose, refused, stored);
    if (context === undefined) {
      return { content: markdown, format: 'markdown' };
    }
    if (!needsDocmostParser(prose)) {
      try {
        return { content: { type: 'doc', content: markdownToBlocks(markdown, context) }, format: 'json' };
      } catch (error) {
        if (!(error instanceof UnsupportedMarkdownError)) {
          throw error;
        }
      }
    }
    // Docmost's own Markdown parser keeps tables, images, callouts and math; the tokens become mention nodes after.
    const { markdown: content, tokens } = sentinelMarkdown(markdown, context.members);
    return { content, format: 'markdown', splice: tokens };
  };

  // Turns the tokens just written into mention nodes. Through the live document only the blocks holding them change,
  // merging with anyone editing. `rewrite` says the call has just written the whole body: then, without the live
  // document or when it does not hold the tokens yet, the saved page is written again from its editor JSON. After an
  // append or prepend that would put an older copy of the page over what others wrote since, so the live document
  // is tried again instead. It fails when a token is left, so a page is not reported as done with one in it.
  const materializeMentions = async (
    pageId: string,
    tokens: Map<string, Member>,
    rewrite: boolean,
  ): Promise<DocmostPage> => {
    const creatorId = await currentAccountId();
    let unavailable = 'the live document did not hold the text that was just written';
    for (let tries = 1; tries <= (rewrite ? 1 : MENTION_LIVE_TRIES); tries += 1) {
      if (tries > 1) {
        await sleep(MENTION_LIVE_RETRY_MS);
      }
      const attempt = await openLive(pageId);
      if ('skipped' in attempt) {
        unavailable = `the live document could not be opened (${attempt.skipped})`;
        break;
      }
      const { live } = attempt;
      let spliced = false;
      try {
        const blocks = (live.document.content ?? []).filter((block) => hasMentionToken(block, tokens));
        if (blocks.length > 0) {
          live.transact(() => {
            for (const block of blocks) {
              live.insertBlocks(block, [spliceMentions(block, tokens, creatorId)]);
            }
            live.deleteBlocks(blocks);
          });
          await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
          spliced = true;
        }
      } catch (error) {
        throw error instanceof LiveUnconfirmedError ? new DocmostError(error.message) : error;
      } finally {
        live.close();
      }
      if (spliced) {
        // Docmost saves the live document a little later, so the time read now is already old, as after any live
        // edit: passed back as expectedUpdatedAt it would refuse the caller's next write.
        return { ...(await getPage(pageId)), updatedAt: null };
      }
    }
    if (!rewrite) {
      throw new DocmostError(unavailable);
    }
    const editor = await post('/pages/info', { pageId }, editorPageSchema);
    const content = editor.content ?? { type: 'doc' };
    if (!hasMentionToken(content, tokens)) {
      throw new DocmostError('Docmost did not return the text that was just written');
    }
    const rewritten = toPage(
      await post(
        '/pages/update',
        { pageId, content: spliceMentions(content, tokens, creatorId), operation: 'replace', format: 'json' },
        pageSchema,
      ),
    );
    // Docmost can answer a content update it did not apply, so the saved page is read again before this counts as done.
    const after = await post('/pages/info', { pageId }, editorPageSchema);
    if (hasMentionToken(after.content ?? { type: 'doc' }, tokens)) {
      throw new DocmostError('Docmost answered the rewrite, but the saved page still holds the placeholders');
    }
    return rewritten;
  };

  // The text is saved before its mentions are made, so a failure here comes back with the page instead of as an
  // error that would read as if nothing was written.
  const withMentions = async (
    saved: DocmostPage,
    tokens: Map<string, Member> | undefined,
    rewrite: boolean,
  ): Promise<DocmostPage & { mentionsFailed?: string }> => {
    if (tokens === undefined) {
      return saved;
    }
    try {
      return await materializeMentions(saved.id, tokens, rewrite);
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
      const names = [...new Set([...tokens.values()].map((member) => `@[${member.name}]`))].join(', ');
      return {
        ...saved,
        mentionsFailed: `The text was saved to page ${saved.id}, but its mentions were not made: ${reason}. A placeholder between the characters U+E000 and U+E001 stands where each of ${names} belongs. Do not repeat this call, which would write the text again. Read the page and rewrite its body with update_page; on a page whose body update_page refuses to rewrite, put each mention in by hand in Docmost.`,
      };
    }
  };

  const createPage = async (
    input: CreatePageInput,
  ): Promise<DocmostPage & { placementFailed?: string; mentionsFailed?: string }> => {
    let { spaceId, parentPageId } = input;
    if (parentPageId) {
      const parentPage = await getPage(parentPageId);
      if (spaceId && spaceId !== parentPage.spaceId) {
        throw new DocmostError(`Parent page ${parentPageId} is in space ${parentPage.spaceId}, not ${spaceId}.`);
      }
      parentPageId = parentPage.id;
      spaceId = parentPage.spaceId;
    }
    if (!spaceId) {
      throw new DocmostError('Provide spaceId, parentPageId, or both.');
    }

    const placement =
      input.beforePageId !== undefined || input.afterPageId !== undefined
        ? { beforePageId: input.beforePageId, afterPageId: input.afterPageId }
        : undefined;
    // /pages/create has no position field; Docmost appends the page, and /pages/move puts it in place.
    const position =
      placement === undefined
        ? undefined
        : await siblingPosition(parentPageId === undefined ? { spaceId } : { parentPageId }, undefined, placement);
    const prepared = await preparePageContent(input.markdown, 'Nothing was created.');
    const created = toPage(
      await post(
        '/pages/create',
        {
          spaceId,
          parentPageId,
          title: input.title,
          icon: input.icon,
          content: prepared.content,
          format: prepared.format,
        },
        pageSchema,
      ),
    );
    const page = await withMentions(created, prepared.splice, true);
    if (position === undefined) {
      return page;
    }
    try {
      await post('/pages/move', { pageId: page.id, parentPageId: page.parentPageId ?? null, position }, z.unknown());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ...page,
        placementFailed: `The page was created at the end of its siblings and could not be moved into place: ${reason}`,
      };
    }
    // The page is made and placed by now, so a failed last read must not come back as an error: the caller would
    // create it a second time.
    return page.mentionsFailed === undefined ? getPage(page.id).catch(() => page) : page;
  };

  const openLive = async (pageId: string, readOnly = false): Promise<{ live: LiveDocument } | { skipped: string }> => {
    let token: string;
    try {
      token = (await post('/auth/collab-token', {}, z.object({ token: z.string() }))).token;
    } catch (error) {
      return { skipped: `no live-editing token: ${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      return {
        live: await openLiveDocument({
          url: config.collabUrl,
          pageId,
          token,
          timeoutMs: LIVE_SYNC_TIMEOUT_MS,
          readOnly,
        }),
      };
    } catch (error) {
      if (error instanceof LiveUnavailableError) {
        return { skipped: error.message };
      }
      if (error instanceof LiveRefusedError) {
        throw new DocmostError(error.message);
      }
      throw error;
    }
  };

  const refuseUnsavedTyping = (live: LiveDocument | undefined, page: EditorPage) => {
    if (live !== undefined && visibleText(live.document) !== visibleText(page.content ?? { type: 'doc' })) {
      throw new DocmostError(
        `Refused: ${page.title ?? page.id} has unsaved edits from an open editor, which rewriting the body would delete. Docmost saves them within 45 seconds, so retry in a minute, or make a plain-text replace_page_text, which merges with them.`,
      );
    }
  };

  const refuseLossyRewrite = (page: z.infer<typeof editorPageSchema>, inPlaceReason?: string) => {
    const lossyContent = page.content ? findMarkdownLossyContent(page.content) : [];
    if (lossyContent.length > 0) {
      const inPlaceNote =
        inPlaceReason === undefined ? '' : ` It couldn't be edited in place because ${inPlaceReason}.`;
      throw new DocmostError(
        `Refused: ${page.title ?? page.id} holds content Markdown cannot carry (${lossyContent.join(', ')}), which rewriting the body would delete.${inPlaceNote} Use append or prepend, or edit it in Docmost.`,
      );
    }
  };

  const parseExpectedUpdatedAt = (expectedUpdatedAt: string | undefined): number | undefined => {
    const expectedTime = expectedUpdatedAt === undefined ? undefined : Date.parse(expectedUpdatedAt);
    if (Number.isNaN(expectedTime)) {
      throw new DocmostError(
        `expectedUpdatedAt "${expectedUpdatedAt}" is not a timestamp; pass updatedAt from get_page.`,
      );
    }
    return expectedTime;
  };

  const refuseStaleWrite = (
    page: EditorPage,
    expectedUpdatedAt: string | undefined,
    expectedTime: number | undefined,
  ) => {
    if (expectedTime !== undefined && Date.parse(page.updatedAt ?? '') !== expectedTime) {
      throw new DocmostError(
        `Page changed at ${page.updatedAt ?? 'an unknown time'} (you read ${expectedUpdatedAt}); re-read it with get_page before replacing.`,
      );
    }
  };

  const updatePage = async (input: UpdatePageInput): Promise<DocmostPage & { mentionsFailed?: string }> => {
    const expectedTime = parseExpectedUpdatedAt(input.expectedUpdatedAt);
    const isReplace = input.markdown !== undefined && input.operation === 'replace';
    let stored: Map<string, Member[]> | undefined;
    let currentPage: EditorPage | undefined;
    if (isReplace || expectedTime !== undefined) {
      currentPage = await post('/pages/info', { pageId: normalizePageReference(input.pageId) }, editorPageSchema);
      refuseStaleWrite(currentPage, input.expectedUpdatedAt, expectedTime);
      if (isReplace) {
        refuseLossyRewrite(currentPage);
        stored = storedMentions(currentPage.content ? [currentPage.content] : []);
        const attempt = await openLive(currentPage.id);
        if ('live' in attempt) {
          try {
            refuseUnsavedTyping(attempt.live, currentPage);
          } finally {
            attempt.live.close();
          }
        }
      }
    }
    if (input.markdown === undefined) {
      return toPage(
        await post(
          '/pages/update',
          { pageId: normalizePageReference(input.pageId), title: input.title, icon: input.icon },
          pageSchema,
        ),
      );
    }
    const prepared = await preparePageContent(input.markdown, 'Nothing changed.', stored);
    if (prepared.splice !== undefined && !isReplace) {
      // Docmost merges an append or prepend into the page, and its mentions are then made through the live document
      // alone. Without it the text would be left holding placeholders, so that is found out before anything is written.
      currentPage ??= await post('/pages/info', { pageId: normalizePageReference(input.pageId) }, editorPageSchema);
      const attempt = await openLive(currentPage.id);
      if ('skipped' in attempt) {
        throw new DocmostError(
          `Refused: this text mentions a member next to Markdown that only Docmost's own parser reads, such as a table, an image, a callout or math. On ${input.operation} the mention is then made through the page's live document, which could not be opened (${attempt.skipped}). Nothing changed. Send the mention in a call of its own, in paragraphs, lists or headings.`,
        );
      }
      attempt.live.close();
    }
    const page = toPage(
      await post(
        '/pages/update',
        {
          pageId: normalizePageReference(input.pageId),
          title: input.title,
          icon: input.icon,
          content: prepared.content,
          operation: input.operation,
          format: prepared.format,
        },
        pageSchema,
      ),
    );
    return withMentions(page, prepared.splice, isReplace);
  };

  const editPage = async (input: EditPageInput): Promise<EditPageResult> => {
    const oldText = input.oldText.replaceAll('\r\n', '\n');
    const newText = input.newText.replaceAll('\r\n', '\n');
    const editorPage = await post('/pages/info', { pageId: normalizePageReference(input.pageId) }, editorPageSchema);
    const attempt = await openLive(editorPage.id);
    const live = 'live' in attempt ? attempt.live : undefined;
    const liveMergeSkipped = 'skipped' in attempt ? { liveMergeSkipped: attempt.skipped } : {};
    try {
      return live === undefined
        ? {
            ...(await editSavedPage(editorPage, oldText, newText, input.replaceAll)),
            liveMerge: false,
            ...liveMergeSkipped,
          }
        : await editLivePage(live, editorPage, oldText, newText, input.replaceAll);
    } finally {
      live?.close();
    }
  };

  // The mentions in the body of the section a replace removes; none when the heading does not pick one section.
  const sectionMentions = (document: EditorNode | null | undefined, heading: string) => {
    try {
      return storedMentions(findSectionBlocks(document ?? { type: 'doc' }, heading).body);
    } catch {
      return undefined;
    }
  };

  const editSection = async (input: EditSectionInput) => {
    const expectedTime = parseExpectedUpdatedAt(input.expectedUpdatedAt);
    const markdown = input.markdown ?? '';
    // Parsed once before any request, so Markdown a section cannot hold is refused first.
    if (input.operation !== 'delete' && markdownToBlocks(markdown).length === 0) {
      throw new DocmostError('markdown has no content to write. Nothing changed.');
    }
    const editorPage = await post('/pages/info', { pageId: normalizePageReference(input.pageId) }, editorPageSchema);
    refuseStaleWrite(editorPage, input.expectedUpdatedAt, expectedTime);
    const mentions =
      input.operation === 'delete'
        ? undefined
        : await mentionContext(
            mentionableText(markdown),
            'Nothing changed.',
            input.operation === 'replace' ? sectionMentions(editorPage.content, input.heading) : undefined,
          );
    const newBlocks = input.operation === 'delete' ? [] : markdownToBlocks(markdown, mentions);
    const attempt = await openLive(editorPage.id);
    const live = 'live' in attempt ? attempt.live : undefined;
    try {
      const document = live?.document ?? editorPage.content ?? { type: 'doc' };
      const section = findSectionBlocks(document, input.heading);
      const removed =
        input.operation === 'delete'
          ? [section.heading, ...section.body]
          : input.operation === 'replace'
            ? section.body
            : [];
      // A comment keeps its thread when its text goes (counted in commentHighlightsRemoved); other content would be lost.
      const lossyContent = findMarkdownLossyContent({ type: 'doc', content: removed }).filter(
        (kind) => kind !== 'comment',
      );
      if (lossyContent.length > 0) {
        throw new DocmostError(
          `Refused: this section holds content Markdown cannot carry (${lossyContent.join(', ')}), which this edit would delete. Nothing changed.`,
        );
      }
      const after = input.operation === 'append' ? (section.body.at(-1) ?? section.heading) : section.heading;
      const result = {
        section: section.text,
        operation: input.operation,
        blocksRemoved: removed.length,
        blocksAdded: newBlocks.length,
        commentHighlightsRemoved: new Set(removed.flatMap(commentIdsIn)).size,
      };
      const { content: _content, ...pageFields } = editorPage;
      if (live !== undefined) {
        try {
          live.transact(() => {
            live.deleteBlocks(removed);
            live.insertBlocks(input.operation === 'delete' ? undefined : after, newBlocks);
          });
          await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
        } catch (error) {
          throw error instanceof LiveUnconfirmedError ? new DocmostError(error.message) : error;
        }
        return { page: { ...pageFields, updatedAt: null, markdown: '' }, ...result, liveMerge: true };
      }
      const blocks = document.content ?? [];
      const kept = blocks.filter((block) => !removed.includes(block));
      const insertAt = input.operation === 'delete' ? 0 : kept.indexOf(after) + 1;
      const content = { ...document, content: [...kept.slice(0, insertAt), ...newBlocks, ...kept.slice(insertAt)] };
      const page = toPage(
        await post(
          '/pages/update',
          { pageId: editorPage.id, content, operation: 'replace', format: 'json' },
          pageSchema,
        ),
      );
      return {
        page,
        ...result,
        liveMerge: false,
        ...('skipped' in attempt ? { liveMergeSkipped: attempt.skipped } : {}),
      };
    } finally {
      live?.close();
    }
  };

  const addTableRows = async (input: AddTableRowsInput) => {
    if (input.rows.length === 0) {
      throw new DocmostError('rows is empty. Nothing changed.');
    }
    const expectedTime = parseExpectedUpdatedAt(input.expectedUpdatedAt);
    const mentions = await mentionContext(input.rows.flat().map(mentionableCellText).join('\n'), 'Nothing changed.');
    const editorPage = await post('/pages/info', { pageId: normalizePageReference(input.pageId) }, editorPageSchema);
    refuseStaleWrite(editorPage, input.expectedUpdatedAt, expectedTime);
    const attempt = await openLive(editorPage.id);
    const live = 'live' in attempt ? attempt.live : undefined;
    try {
      // Opening the live document can take seconds, so the saved page is read again just before it is rewritten.
      const savedPage =
        live === undefined ? await post('/pages/info', { pageId: editorPage.id }, editorPageSchema) : undefined;
      if (savedPage !== undefined) {
        refuseStaleWrite(savedPage, input.expectedUpdatedAt, expectedTime);
      }
      const document = live?.document ?? savedPage?.content ?? { type: 'doc' };
      const plan = planTableRows(document, input, mentions);
      const result = { table: plan.tableNumber, rowsAdded: plan.rows.length, columns: plan.columns };
      const { content: _content, ...pageFields } = editorPage;
      if (live !== undefined) {
        try {
          live.transact(() => live.insertChildren(plan.table, plan.index, plan.rows));
          await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
        } catch (error) {
          throw error instanceof LiveUnconfirmedError ? new DocmostError(error.message) : error;
        }
        return { page: { ...pageFields, updatedAt: null, markdown: '' }, ...result, liveMerge: true };
      }
      const existingRows = plan.table.content ?? [];
      plan.table.content = [...existingRows.slice(0, plan.index), ...plan.rows, ...existingRows.slice(plan.index)];
      const page = toPage(
        await post(
          '/pages/update',
          { pageId: editorPage.id, content: document, operation: 'replace', format: 'json' },
          pageSchema,
        ),
      );
      // Docmost without Redis answers a content update with success and writes nothing.
      const written = (await post('/pages/info', { pageId: editorPage.id }, editorPageSchema)).content;
      const writtenRows = tablesIn(written ?? { type: 'doc' }, input.heading)[plan.tableNumber - 1]?.content ?? [];
      if (writtenRows.length < existingRows.length + plan.rows.length) {
        throw new DocmostError(
          `Docmost accepted the update but did not save it: table ${plan.tableNumber} has ${writtenRows.length} rows, not ${existingRows.length + plan.rows.length}. Nothing changed.`,
        );
      }
      return {
        page,
        ...result,
        liveMerge: false,
        ...('skipped' in attempt ? { liveMergeSkipped: attempt.skipped } : {}),
      };
    } finally {
      live?.close();
    }
  };

  const tooManyMatches = (count: number) =>
    new DocmostError(`oldText appears ${count} times; include more surrounding text or set replaceAll.`);

  const editLivePage = async (
    live: LiveDocument,
    editorPage: EditorPage,
    oldText: string,
    newText: string,
    replaceAll: boolean,
  ): Promise<EditPageResult> => {
    const plan = planInPlaceEdit(live.document, oldText, newText, replaceAll);
    if ('ambiguousMatches' in plan) {
      throw tooManyMatches(plan.ambiguousMatches);
    }
    if ('reason' in plan) {
      return {
        ...(await rewriteFromMarkdown(editorPage, oldText, newText, replaceAll, plan.reason, live)),
        liveMerge: false,
      };
    }
    try {
      live.transact(() => {
        for (const match of plan.matches) {
          for (const start of [...match.starts].reverse()) {
            live.replace(match.block, start, start + match.length, match.replacement);
          }
        }
      });
      await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
    } catch (error) {
      throw error instanceof LiveUnconfirmedError ? new DocmostError(error.message) : error;
    }
    const { content: _content, ...pageFields } = editorPage;
    return {
      page: { ...pageFields, updatedAt: null, markdown: '' },
      replacements: plan.replacements,
      editedInPlace: true,
      liveMerge: true,
    };
  };

  const editSavedPage = async (editorPage: EditorPage, oldText: string, newText: string, replaceAll: boolean) => {
    const inPlace = editorPage.content
      ? editInPlace(editorPage.content, oldText, newText, replaceAll)
      : { reason: 'the page is empty' };
    if ('ambiguousMatches' in inPlace) {
      throw tooManyMatches(inPlace.ambiguousMatches);
    }
    if ('content' in inPlace) {
      const page = toPage(
        await post(
          '/pages/update',
          { pageId: editorPage.id, content: inPlace.content, operation: 'replace', format: 'json' },
          pageSchema,
        ),
      );
      return { page, replacements: inPlace.replacements, editedInPlace: true };
    }
    return rewriteFromMarkdown(editorPage, oldText, newText, replaceAll, inPlace.reason, undefined);
  };

  const rewriteFromMarkdown = async (
    editorPage: EditorPage,
    oldText: string,
    newText: string,
    replaceAll: boolean,
    inPlaceReason: string,
    live: LiveDocument | undefined,
  ) => {
    const currentPage = await getPage(editorPage.id);
    const bodyParts = currentPage.markdown.split(oldText);
    const replacements = bodyParts.length - 1;
    if (replacements === 0) {
      throw new DocmostError(
        `oldText not found in ${currentPage.title ?? currentPage.id}; re-read the page with get_page and copy the text exactly.`,
      );
    }
    if (replacements > 1 && !replaceAll) {
      throw tooManyMatches(replacements);
    }
    const latestPage = await post('/pages/info', { pageId: editorPage.id }, editorPageSchema);
    refuseLossyRewrite(latestPage, inPlaceReason);
    refuseUnsavedTyping(live, latestPage);
    const prepared = await preparePageContent(
      bodyParts.join(newText),
      'Nothing changed.',
      storedMentions(latestPage.content ? [latestPage.content] : []),
    );
    const written = toPage(
      await post(
        '/pages/update',
        { pageId: editorPage.id, content: prepared.content, operation: 'replace', format: prepared.format },
        pageSchema,
      ),
    );
    const { mentionsFailed, ...page } = await withMentions(written, prepared.splice, true);
    return { page, replacements, editedInPlace: false, ...(mentionsFailed === undefined ? {} : { mentionsFailed }) };
  };

  const findMembers = async (
    text: string,
    refused: string,
    stored?: Map<string, Member[]>,
  ): Promise<Map<string, Member>> => {
    const written = mentionsWritten(text).map((mention) => mention.name.trim());
    const names = [...new Set(written)];
    const members = new Map<string, Member>();
    for (const name of names) {
      // A name the replaced text already mentions keeps that account: looking it up again could hand the mention to
      // another member who carries the name now.
      const kept = stored?.get(normalizeName(name)) ?? [];
      const [carried] = kept;
      if (new Set(kept.map((member) => member.id)).size > 1) {
        throw new DocmostError(
          `Refused: the text being replaced mentions different members as "@[${carried?.name ?? name}]", and Markdown cannot tell them apart. ${refused}`,
        );
      }
      const uses = written.filter((other) => normalizeName(other) === normalizeName(name)).length;
      if (carried !== undefined && uses <= kept.length) {
        members.set(normalizeName(name), carried);
        continue;
      }
      const { users = [] } = await post(
        '/search/suggest',
        { query: name.normalize('NFC'), includeUsers: true, limit: MENTION_SEARCH_LIMIT },
        suggestSchema,
      );
      const exactMatches = users.filter((user) => normalizeName(user.name ?? '') === normalizeName(name));
      if (exactMatches.length === 1 && users.length >= MENTION_SEARCH_LIMIT) {
        throw new DocmostError(
          `Refused: at least ${MENTION_SEARCH_LIMIT} members match "${name}", so the mention can't be confirmed as unique. ${refused}`,
        );
      }
      const [member] = exactMatches;
      if (exactMatches.length !== 1 || member === undefined) {
        const closest = users.flatMap((user) => (user.name ? [user.name] : [])).slice(0, 5);
        throw new DocmostError(
          exactMatches.length === 0
            ? `Refused: no member is named "${name}"${closest.length > 0 ? `; closest: ${closest.join(', ')}` : ''}. ${refused}`
            : `Refused: ${exactMatches.length} members are named "${name}", so the mention is ambiguous. ${refused}`,
        );
      }
      if (carried !== undefined && carried.id !== member.id) {
        throw new DocmostError(
          `Refused: the text being replaced mentions an account as "@[${carried.name}]" that is not the member now named that, and the new text mentions the name more often, so a new mention cannot be told from the one already there. ${refused}`,
        );
      }
      members.set(normalizeName(name), { id: member.id, name: member.name ?? name });
    }
    return members;
  };

  const buildCommentContent = async (text: string): Promise<string> => {
    // A comment is plain text with no code, so a backslash is the one way to write "@[" in it as text.
    const members = await findMembers(
      withoutEscapedAt(text),
      'Nothing was posted. To write "@[" as text and not as a mention, put a backslash before the "@".',
    );
    const content = commentContent(text, members);
    if ((content.content ?? []).length === 0) {
      throw new DocmostError('Refused: the comment text is empty. Nothing was posted.');
    }
    return JSON.stringify(content);
  };

  const commentInfo = (commentId: string) => post('/comments/info', { commentId }, commentSchema);

  const summarizeComment = (comment: DocmostComment) => ({
    id: comment.id,
    author: comment.creator?.name ?? null,
    createdAt: comment.createdAt,
    text: commentText(comment.content),
  });

  const listComments = async (pageReference: string, includeResolved: boolean) => {
    const comments = await collectAllPages('/comments', { pageId: await resolvePageId(pageReference) }, commentSchema);
    const byTime = (first: DocmostComment, second: DocmostComment) =>
      Date.parse(first.createdAt) - Date.parse(second.createdAt);
    return comments
      .filter((comment) => !comment.parentCommentId && (includeResolved || !comment.resolvedAt))
      .sort(byTime)
      .map((thread) => ({
        ...summarizeComment(thread),
        quote: thread.selection ?? null,
        resolved: Boolean(thread.resolvedAt),
        replies: comments
          .filter((comment) => comment.parentCommentId === thread.id)
          .sort(byTime)
          .map(summarizeComment),
      }));
  };

  const addComment = async (input: AddCommentInput): Promise<AddCommentResult> => {
    const pageId = await resolvePageId(input.pageId);
    const content = await buildCommentContent(input.text);
    if (input.quote === undefined) {
      return { comment: await post('/comments/create', { pageId, content, type: 'page' }, commentSchema) };
    }
    const attempt = await openLive(pageId, true);
    if ('skipped' in attempt) {
      throw new DocmostError(`Refused: the quote can't be anchored because ${attempt.skipped}. Nothing was posted.`);
    }
    const { live } = attempt;
    try {
      const quote = findQuote(live.document, input.quote);
      const comment = await post(
        '/comments/create',
        {
          pageId,
          content,
          type: 'inline',
          selection: quote.text,
          yjsSelection: live.selection(quote.block, quote.start, quote.end),
        },
        commentSchema,
      );
      const anchored = await live.waitFor((document) => hasCommentMark(document, comment.id), LIVE_CONFIRM_TIMEOUT_MS);
      return anchored
        ? { comment, anchored }
        : {
            comment,
            anchored,
            anchorMissing: `Docmost saved the comment but did not add its highlight within ${LIVE_CONFIRM_TIMEOUT_MS / 1000} s`,
          };
    } finally {
      live.close();
    }
  };

  const replyToComment = async (pageReference: string, commentId: string, text: string) => {
    const target = await commentInfo(commentId);
    if ((await resolvePageId(pageReference)) !== target.pageId) {
      throw new DocmostError(`Comment ${commentId} is on another page, not ${pageReference}. Nothing was posted.`);
    }
    const content = await buildCommentContent(text);
    const threadId = target.parentCommentId ?? target.id;
    const reply = await post(
      '/comments/create',
      { pageId: target.pageId, content, parentCommentId: threadId },
      commentSchema,
    );
    return { reply, threadId, postedToThread: Boolean(target.parentCommentId) };
  };

  const editComment = async (commentId: string, text: string) => {
    const target = await commentInfo(commentId);
    const content = await buildCommentContent(text);
    await post('/comments/update', { commentId: target.id, content }, z.unknown());
    return { id: target.id, threadId: target.parentCommentId ?? target.id };
  };

  const removeCommentHighlight = async (
    comment: DocmostComment,
  ): Promise<{ highlightRemoved: boolean; highlightLeft?: string }> => {
    let attempt: Awaited<ReturnType<typeof openLive>>;
    try {
      attempt = await openLive(comment.pageId);
    } catch (error) {
      return { highlightRemoved: false, highlightLeft: error instanceof Error ? error.message : String(error) };
    }
    if ('skipped' in attempt) {
      return { highlightRemoved: false, highlightLeft: attempt.skipped };
    }
    const { live } = attempt;
    try {
      live.updateMarks(
        'comment',
        (attrs) => attrs.commentId === comment.id,
        () => null,
      );
      await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
      return { highlightRemoved: true };
    } catch (error) {
      return { highlightRemoved: false, highlightLeft: error instanceof Error ? error.message : String(error) };
    } finally {
      live.close();
    }
  };

  const deleteComment = async (commentId: string, deleteReplies: boolean) => {
    const target = await commentInfo(commentId);
    const pageComments = target.parentCommentId
      ? { items: [], complete: true }
      : await collectPages('/comments', { pageId: target.pageId }, commentSchema);
    const replies = pageComments.items.filter((comment) => comment.parentCommentId === target.id);
    if (!pageComments.complete && !deleteReplies) {
      throw new DocmostError(
        `Refused: the page has more than ${MAX_LIST_ITEMS} comments, so the server can't confirm this comment has no replies; pass deleteReplies: true to delete it with any replies. Nothing was deleted.`,
      );
    }
    if (replies.length > 0 && !deleteReplies) {
      throw new DocmostError(
        `Refused: this comment has ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}, which Docmost deletes with it permanently; pass deleteReplies: true to delete the whole thread. Nothing was deleted.`,
      );
    }
    await post('/comments/delete', { commentId: target.id }, z.unknown());
    const deleted = [target.id, ...replies.map((reply) => reply.id)];
    return target.type === 'inline' ? { deleted, ...(await removeCommentHighlight(target)) } : { deleted };
  };

  const resolveComment = async (commentId: string, resolved: boolean) => {
    const target = await commentInfo(commentId);
    if (target.parentCommentId) {
      throw new DocmostError(
        `Refused: ${target.id} is a reply, and Docmost resolves whole threads; resolve the thread's top comment ${target.parentCommentId} instead. Nothing changed.`,
      );
    }
    try {
      await post('/comments/resolve', { commentId: target.id, pageId: target.pageId, resolved }, z.unknown());
    } catch (error) {
      if (error instanceof DocmostError && error.status === 403 && /licen[cs]e/i.test(error.message)) {
        throw new DocmostError(
          `Refused: this Docmost only resolves comment threads with an Enterprise licence (Docmost 0.98 and newer don't need one), so the thread stays ${resolved ? 'open' : 'resolved'}. Nothing changed.`,
        );
      }
      throw error;
    }
    return target.type === 'inline'
      ? { id: target.id, resolved, ...(await syncHighlightResolved(target, resolved)) }
      : { id: target.id, resolved };
  };

  // Docmost 0.95 leaves the highlight's resolved flag to its editor; newer releases set it on the server.
  const syncHighlightResolved = async (
    comment: DocmostComment,
    resolved: boolean,
  ): Promise<{ highlightUpdated?: boolean; highlightLeft?: string }> => {
    let attempt: Awaited<ReturnType<typeof openLive>>;
    try {
      attempt = await openLive(comment.pageId, true);
    } catch (error) {
      return { highlightUpdated: false, highlightLeft: error instanceof Error ? error.message : String(error) };
    }
    if ('skipped' in attempt) {
      return { highlightUpdated: false, highlightLeft: attempt.skipped };
    }
    const { live } = attempt;
    try {
      if (!hasCommentMark(live.document, comment.id)) {
        return {};
      }
      const isStale = (attrs: Record<string, unknown>) => attrs.commentId === comment.id && attrs.resolved !== resolved;
      if (!hasStaleMark(live.document, isStale)) {
        return { highlightUpdated: true };
      }
      if (!live.canEdit) {
        return {
          highlightUpdated: false,
          highlightLeft: 'this account can only view the page, so it cannot update the highlight',
        };
      }
      live.updateMarks('comment', isStale, (attrs) => ({ ...attrs, resolved }));
      await live.confirm(LIVE_CONFIRM_TIMEOUT_MS);
      return { highlightUpdated: true };
    } catch (error) {
      return { highlightUpdated: false, highlightLeft: error instanceof Error ? error.message : String(error) };
    } finally {
      live.close();
    }
  };

  const lastChildPosition = async (target: { spaceId: string } | { parentPageId: string }, movedPageId: string) =>
    (await listChildPages(target)).items
      .flatMap((sibling) => (sibling.id !== movedPageId && sibling.position ? [sibling.position] : []))
      .sort()
      .at(-1);

  const movePage = async (input: MovePageInput): Promise<DocmostPage & { placementFailed?: string }> => {
    const page = await getPage(input.pageId);
    const parentPage = input.parentPageId === undefined ? undefined : await getPage(input.parentPageId);
    if (parentPage && input.spaceId && input.spaceId !== parentPage.spaceId) {
      throw new DocmostError(
        `Parent page ${input.parentPageId} is in space ${parentPage.spaceId}, not ${input.spaceId}.`,
      );
    }
    const wantsPlacement = input.beforePageId !== undefined || input.afterPageId !== undefined;
    if (parentPage === undefined && input.spaceId === undefined && !wantsPlacement) {
      throw new DocmostError('Provide parentPageId or spaceId.');
    }
    if (parentPage !== undefined) {
      // Docmost before 0.96 accepts a move under the page itself or one of its subpages, which drops the whole
      // subtree out of the sidebar. Where the ancestors cannot be read, the check is left to Docmost.
      const ancestors = await getBreadcrumbs(parentPage.id).catch(() => []);
      if (parentPage.id === page.id || ancestors.some((ancestor) => ancestor.id === page.id)) {
        throw new DocmostError(
          `Refused: ${parentPage.title ?? parentPage.id} is ${parentPage.id === page.id ? 'the page itself' : `a subpage of ${page.title ?? page.id}`}, and a page cannot be moved under itself. Nothing changed.`,
        );
      }
    }
    const spaceId = parentPage?.spaceId ?? input.spaceId ?? page.spaceId;
    const explicitRoot = parentPage === undefined && input.spaceId !== undefined;
    const parentId = parentPage ? parentPage.id : explicitRoot ? null : (page.parentPageId ?? null);
    const target = parentId === null ? { spaceId } : { parentPageId: parentId };
    const placedPosition = wantsPlacement
      ? await siblingPosition(target, page.id, {
          beforePageId: input.beforePageId,
          afterPageId: input.afterPageId,
        })
      : undefined;
    const transferred = spaceId !== page.spaceId;
    if (transferred) {
      await post('/pages/move-to-space', { pageId: page.id, spaceId }, z.unknown());
    }
    const placeInParent = parentPage !== undefined || wantsPlacement || (explicitRoot && spaceId === page.spaceId);
    if (placeInParent) {
      try {
        const position = placedPosition ?? positionAfter(await lastChildPosition(target, page.id));
        await post('/pages/move', { pageId: page.id, parentPageId: parentId, position }, z.unknown());
      } catch (error) {
        if (!transferred) {
          throw error;
        }
        // The transfer to the other space is done, so it is reported together with the step that failed after it.
        const reason = error instanceof Error ? error.message : String(error);
        const moved = await getPage(page.id).catch(() => ({ ...page, spaceId, parentPageId: null }));
        const unfinished =
          parentPage === undefined
            ? 'could not be placed among the pages there'
            : `could not be moved under ${parentPage.title ?? parentPage.id}`;
        return {
          ...moved,
          placementFailed: `The page and its subpages were moved to space ${spaceId}, but ${unfinished}: ${reason}`,
        };
      }
    }
    // The move is done by now, so a failed last read must not come back as an error: it answers with what was asked.
    return getPage(page.id).catch(() => ({
      ...page,
      spaceId,
      parentPageId: parentId,
    }));
  };

  const deletePage = async (pageReference: string): Promise<{ page: DocmostPage; alreadyInTrash: boolean }> => {
    const page = await getPage(pageReference);
    const alreadyInTrash = Boolean(page.deletedAt);
    if (!alreadyInTrash) {
      await post('/pages/delete', { pageId: page.id }, z.unknown());
    }
    return { page, alreadyInTrash };
  };

  const restorePage = async (pageReference: string): Promise<{ page: DocmostPage; movedToSpaceRoot: boolean }> => {
    const trashedPage = await getPage(pageReference);
    if (!trashedPage.deletedAt) {
      throw new DocmostError(`${trashedPage.title ?? trashedPage.id} is not in the trash.`);
    }
    const page = toPage(await post('/pages/restore', { pageId: trashedPage.id }, pageSchema));
    return { page, movedToSpaceRoot: Boolean(trashedPage.parentPageId) && !page.parentPageId };
  };

  const listTrash = (spaceId: string, limit: number, cursor?: string) =>
    fetchCursorPage('/pages/trash', { spaceId }, trashPageSchema, limit, cursor);

  const duplicatePage = async (input: DuplicatePageInput) => {
    const page = await getPage(input.pageId);
    const parentPage = input.parentPageId === undefined ? undefined : await getPage(input.parentPageId);
    if (parentPage && input.spaceId && input.spaceId !== parentPage.spaceId) {
      throw new DocmostError(
        `Parent page ${input.parentPageId} is in space ${parentPage.spaceId}, not ${input.spaceId}.`,
      );
    }
    const spaceId = parentPage?.spaceId ?? input.spaceId ?? page.spaceId;
    const wantsPlacement = input.beforePageId !== undefined || input.afterPageId !== undefined;
    const placement = wantsPlacement ? { beforePageId: input.beforePageId, afterPageId: input.afterPageId } : undefined;
    if (placement !== undefined) {
      const destinationParentId =
        parentPage !== undefined
          ? parentPage.id
          : input.spaceId !== undefined && input.spaceId !== page.spaceId
            ? null
            : (page.parentPageId ?? null);
      await siblingPosition(
        destinationParentId === null ? { spaceId } : { parentPageId: destinationParentId },
        undefined,
        placement,
      );
    }
    const copy = await post(
      '/pages/duplicate',
      { pageId: page.id, ...(spaceId === page.spaceId ? {} : { spaceId }) },
      duplicatedPageSchema,
    );
    const subpagesCopied = copy.childPageIds?.length ?? 0;
    if (parentPage === undefined && placement === undefined) {
      return { page: toPage(copy), subpagesCopied };
    }
    try {
      const { placementFailed, ...moved } = await movePage({
        pageId: copy.id,
        ...(parentPage ? { parentPageId: parentPage.id } : {}),
        ...(parentPage === undefined && input.spaceId !== undefined && input.spaceId !== page.spaceId
          ? { spaceId: input.spaceId }
          : {}),
        ...placement,
      });
      return { page: moved, subpagesCopied, ...(placementFailed === undefined ? {} : { moveFailed: placementFailed }) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        page: toPage(copy),
        subpagesCopied,
        moveFailed:
          parentPage === undefined
            ? `The copy was made but not placed among its siblings: ${reason}`
            : `The copy was made but not moved under ${parentPage.title ?? parentPage.id}: ${reason}`,
      };
    }
  };

  const restorePageRevision = async (input: RestorePageRevisionInput) => {
    const expectedTime = parseExpectedUpdatedAt(input.expectedUpdatedAt);
    const revision = await post('/pages/history/info', { historyId: input.historyId.trim() }, revisionContentSchema);
    if (!revision.content) {
      throw new DocmostError(`Revision ${revision.id} has no saved content to restore. Nothing changed.`);
    }
    const currentPage = await post('/pages/info', { pageId: revision.pageId }, editorPageSchema);
    const pageReference = normalizePageReference(input.pageId);
    if (pageReference !== currentPage.id && pageReference !== currentPage.slugId) {
      throw new DocmostError(
        `Revision ${revision.id} belongs to ${currentPage.title ?? currentPage.id}, not ${input.pageId}. Nothing changed.`,
      );
    }
    if (currentPage.deletedAt) {
      throw new DocmostError(
        `${currentPage.title ?? currentPage.id} is in the trash; bring it back with restore_page first. Nothing changed.`,
      );
    }
    refuseStaleWrite(currentPage, input.expectedUpdatedAt, expectedTime);
    const attempt = await openLive(currentPage.id);
    let currentContent = currentPage.content ?? { type: 'doc' };
    if ('live' in attempt) {
      try {
        refuseUnsavedTyping(attempt.live, currentPage);
        currentContent = attempt.live.document;
      } finally {
        attempt.live.close();
      }
    }
    const keptComments = new Set(commentIdsIn(revision.content));
    const page = toPage(
      await post(
        '/pages/update',
        {
          pageId: currentPage.id,
          title: revision.title ?? undefined,
          content: revision.content,
          operation: 'replace',
          format: 'json',
        },
        pageSchema,
      ),
    );
    return {
      page,
      revision,
      commentHighlightsRemoved: new Set(
        commentIdsIn(currentContent).filter((commentId) => !keptComments.has(commentId)),
      ).size,
      ...('skipped' in attempt ? { typingCheckSkipped: attempt.skipped } : {}),
    };
  };

  let ownFolders: Promise<string[]> | undefined;
  // Where this server's code and its session cache really are; no file tool reads or writes there.
  const ownFolderPaths = (): Promise<string[]> =>
    (ownFolders ??= Promise.all(
      [packageRoot, dirname(config.sessionFile)].map(async (folder) => (await realPathOf(folder)) ?? folder),
    ));

  /**
   * The full path of a file tool's argument, which has to lie in the files folder. Page text can steer an agent, so
   * a path it passes is not trusted to stay clear of the account's other files.
   */
  const localPath = async (filePath: string, nothing: string): Promise<string> => {
    const filesDir = config.filesDir;
    if (filesDir === undefined) {
      throw new DocmostError(
        `Refused: local file paths are off on this server until DOCMOST_FILES_DIR names the folder it may read and write. ${nothing}`,
      );
    }
    const target = resolve(filesDir, filePath.replace(/^~(?=$|[\\/])/, homedir()));
    const refuse = (reason: string) => new DocmostError(`Refused: ${target} ${reason} ${nothing}`);
    const outside = () =>
      refuse(
        `is outside ${filesDir}, the only folder this server reads and writes. Use a path in that folder, or set DOCMOST_FILES_DIR to another one.`,
      );
    const root = await realPathOf(filesDir);
    if (root === undefined) {
      throw refuse('could not be followed to a real location.');
    }
    // Read by name before it is followed: following a path on another machine (\\host\share) would connect to it.
    const named = [resolve(filesDir), root]
      .map((folder) => relative(folder, target))
      .find((fromFolder) => !isOutside(fromFolder));
    if (named === undefined) {
      throw outside();
    }
    if (process.platform === 'win32' && named.split(sep).some(isWindowsUnsafeName)) {
      throw refuse(
        'has a name Windows would not keep as written: a colon, a trailing dot or space, or a device name such as NUL.',
      );
    }
    const real = await realPathOf(target);
    if (real === undefined) {
      throw refuse('could not be followed to a real location.');
    }
    const inFilesDir = relative(root, real);
    if (isOutside(inFilesDir)) {
      throw outside();
    }
    if (inFilesDir.split(sep).some((name) => name.startsWith('.'))) {
      throw refuse('has a name that starts with a dot; this server leaves hidden files and folders alone.');
    }
    if ((await ownFolderPaths()).some((folder) => !isOutside(relative(folder, real)))) {
      throw refuse("is among this server's own files.");
    }
    return target;
  };

  const readUploadFile = async (filePath: string) => {
    const fullPath = await localPath(filePath, 'Nothing was uploaded.');
    const fileStats = await stat(fullPath).catch(() => undefined);
    if (!fileStats) {
      throw new DocmostError(`No file at ${fullPath}.`);
    }
    if (!fileStats.isFile()) {
      throw new DocmostError(`${fullPath} is not a file.`);
    }
    if (fileStats.size > MAX_UPLOAD_BYTES) {
      throw new DocmostError(
        `${fullPath} is ${(fileStats.size / 1024 / 1024).toFixed(1)} MB; uploads are limited to 50 MB.`,
      );
    }
    return { fullPath, contents: await readFile(fullPath) };
  };

  const decodeUploadContent = (fileName: string, content: string) => {
    const name = basename(fileName.replaceAll('\\', '/'));
    if (name === '' || name === '.' || name === '..') {
      throw new DocmostError(`fileName "${fileName}" has no file name.`);
    }
    const base64 = content.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) {
      throw new DocmostError('content is not base64.');
    }
    const contents = Buffer.from(base64, 'base64');
    if (contents.byteLength === 0) {
      throw new DocmostError('content is empty.');
    }
    if (contents.byteLength > MAX_UPLOAD_BYTES) {
      throw new DocmostError(
        `${name} is ${(contents.byteLength / 1024 / 1024).toFixed(1)} MB; uploads are limited to 50 MB.`,
      );
    }
    return { fullPath: name, contents };
  };

  const uploadAttachment = async (input: UploadAttachmentInput) => {
    const { fullPath, contents } =
      'filePath' in input ? await readUploadFile(input.filePath) : decodeUploadContent(input.fileName, input.content);
    const pageId = await resolvePageId(input.pageId);
    const contentType = contentTypeFor(fullPath);
    const form = new FormData();
    form.append('pageId', pageId);
    form.append('file', new Blob([contents], { type: contentType }), basename(fullPath));
    const response = await authorizedRequest('/files/upload', {}, form);
    const parsed = uploadResponseSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new DocmostError(`Unexpected response from Docmost /files/upload: ${z.prettifyError(parsed.error)}`);
    }
    const attachment = parsed.data;
    const mimeType = attachment.mimeType ?? contentType;
    const path = fileUrlPath(attachment.id, attachment.fileName);
    const isImage = mimeType.startsWith('image/');
    const defaultLabel = isImage ? basename(attachment.fileName, extname(attachment.fileName)) : attachment.fileName;
    const label = escapeLinkText(input.altText ?? defaultLabel);
    return {
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType,
      size: contents.byteLength,
      url: `${config.baseUrl}${path}`,
      markdown: isImage ? `![${label}](${path})` : `[${label}](${path})`,
    };
  };

  const listAttachments = async (pageReference: string, limit: number, cursor?: string) => {
    const { items, nextCursor } = await requireVersion(
      '0.96',
      fetchCursorPage(
        '/pages/attachments',
        { pageId: normalizePageReference(pageReference) },
        pageAttachmentSchema,
        limit,
        cursor,
      ),
    );
    return {
      attachments: items.map((attachment) => ({
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType ?? null,
        size: attachment.fileSize === null || attachment.fileSize === undefined ? null : Number(attachment.fileSize),
        createdAt: attachment.createdAt ?? null,
        creator: attachment.creator?.name ?? null,
        url: `${config.baseUrl}${fileUrlPath(attachment.id, attachment.fileName)}`,
      })),
      nextCursor,
    };
  };

  const deleteAttachment = async (attachmentId: string) => {
    await requireVersion('0.97', post('/attachments/delete', { attachmentId: attachmentId.trim() }, z.unknown()));
    return { id: attachmentId.trim(), deleted: true };
  };

  const getSpace = async (spaceId: string) => {
    const space = await post('/spaces/info', { spaceId }, spaceInfoSchema);
    const homePage = space.homePage;
    let watching: boolean | undefined;
    try {
      watching = (await post('/spaces/watch-status', { spaceId: space.id }, z.object({ watching: z.boolean() })))
        .watching;
    } catch (error) {
      if (!(error instanceof DocmostError) || (error.status !== 403 && error.status !== 404)) {
        throw error;
      }
    }
    return {
      id: space.id,
      name: space.name,
      slug: space.slug,
      description: space.description ?? null,
      visibility: space.visibility ?? null,
      memberCount: space.memberCount ?? null,
      role: space.membership?.role ?? null,
      ...(watching === undefined ? {} : { watching }),
      homePage:
        homePage === undefined || homePage === null
          ? null
          : {
              id: homePage.id,
              slugId: homePage.slugId,
              title: homePage.title ?? null,
              icon: homePage.icon ?? null,
              url: pageUrl(homePage.slugId),
            },
    };
  };

  const listWatchedSpaceIds = async (): Promise<{ ids: string[]; complete: boolean } | undefined> => {
    try {
      const watched = await post('/spaces/watched-ids', {}, watchedSpaceIdsSchema);
      // Docmost returns the first 250 and takes no cursor, so a list it cut short says nothing about the other spaces.
      return { ids: watched.items, complete: !(watched.meta?.hasNextPage ?? false) };
    } catch (error) {
      // Watch state is extra detail: get_workspace must still answer when it can't be read.
      if (error instanceof MissingEndpointError || (error instanceof DocmostError && error.status === 403)) {
        return undefined;
      }
      throw error;
    }
  };

  const listNotifications = async (type: 'direct' | 'updates' | 'all' | undefined, limit: number, cursor?: string) => {
    const [{ items, nextCursor }, unread] = await requireVersion(
      '0.70',
      Promise.all([
        fetchCursorPage('/notifications', type === undefined ? {} : { type }, notificationSchema, limit, cursor),
        post('/notifications/unread-count', {}, z.object({ count: z.number() })),
      ]),
    );
    return {
      unreadCount: unread.count,
      notifications: items.map((notification) => ({
        id: notification.id,
        type: notification.type,
        createdAt: notification.createdAt,
        readAt: notification.readAt ?? null,
        actor: notification.actor?.name ?? null,
        page:
          notification.page === undefined || notification.page === null
            ? null
            : {
                id: notification.page.id,
                title: notification.page.title ?? null,
                slugId: notification.page.slugId ?? null,
                url: notification.page.slugId ? pageUrl(notification.page.slugId) : null,
              },
        space:
          notification.space === undefined || notification.space === null
            ? null
            : {
                id: notification.space.id,
                name: notification.space.name ?? null,
                slug: notification.space.slug ?? null,
              },
      })),
      nextCursor,
    };
  };

  const markNotificationsRead = async (input: { notificationIds?: string[]; all?: boolean }) => {
    await requireVersion(
      '0.70',
      input.all === true
        ? post('/notifications/mark-all-read', {}, z.unknown().nullish())
        : post('/notifications/mark-read', { notificationIds: input.notificationIds }, z.unknown().nullish()),
    );
    return { unreadCount: (await post('/notifications/unread-count', {}, z.object({ count: z.number() }))).count };
  };

  const favoriteSpace = (space: z.infer<typeof favoriteSchema>['space']) =>
    space === undefined || space === null ? null : { id: space.id, name: space.name ?? null };

  const listFavorites = async (
    type: 'page' | 'space' | undefined,
    spaceId: string | undefined,
    limit: number,
    cursor?: string,
  ) => {
    const body: { type?: 'page' | 'space'; spaceId?: string } = {};
    if (type !== undefined) {
      body.type = type;
    }
    if (spaceId !== undefined) {
      body.spaceId = spaceId;
    }
    const { items, nextCursor } = await requireVersion(
      '0.80',
      fetchCursorPage('/favorites', body, favoriteSchema, limit, cursor),
    );
    return {
      favorites: items.map((favorite) => {
        if (favorite.type === 'space') {
          const space = favorite.space;
          return {
            type: favorite.type,
            id: space?.id ?? favorite.spaceId ?? favorite.id,
            title: null,
            name: space?.name ?? null,
            slugId: null,
            space: favoriteSpace(space),
            url: space?.slug ? `${config.baseUrl}/s/${space.slug}` : null,
          };
        }
        if (favorite.type === 'template') {
          const template = favorite.template;
          return {
            type: favorite.type,
            id: template?.id ?? favorite.templateId ?? favorite.id,
            title: template?.title ?? null,
            name: null,
            slugId: null,
            space: favoriteSpace(favorite.space),
            url: null,
          };
        }
        const page = favorite.page;
        return {
          type: favorite.type,
          id: page?.id ?? favorite.pageId ?? favorite.id,
          title: page?.title ?? null,
          name: null,
          slugId: page?.slugId ?? null,
          space: favoriteSpace(favorite.space),
          url: page?.slugId ? pageUrl(page.slugId) : null,
        };
      }),
      nextCursor,
    };
  };

  const updateFavorite = async (input: {
    type: 'page' | 'space';
    pageId?: string;
    spaceId?: string;
    favorite: boolean;
  }) => {
    const endpoint = input.favorite ? '/favorites/add' : '/favorites/remove';
    if (input.type === 'page') {
      const pageId = await resolvePageId(input.pageId ?? '');
      await requireVersion('0.80', post(endpoint, { type: 'page', pageId }, z.unknown().nullish()));
      return { type: 'page' as const, pageId, favorite: input.favorite };
    }
    const spaceId = input.spaceId ?? '';
    await requireVersion('0.80', post(endpoint, { type: 'space', spaceId }, z.unknown().nullish()));
    return { type: 'space' as const, spaceId, favorite: input.favorite };
  };

  const setWatch = async (input: { pageId?: string; spaceId?: string; watching: boolean }) => {
    if (input.pageId !== undefined) {
      const pageId = await resolvePageId(input.pageId);
      // Pages can be watched from Docmost 0.70, spaces from 0.80.
      const result = await requireVersion(
        '0.70',
        post(input.watching ? '/pages/watch' : '/pages/unwatch', { pageId }, z.object({ watching: z.boolean() })),
      );
      return { pageId, watching: result.watching };
    }
    const spaceId = input.spaceId ?? '';
    const result = await requireVersion(
      '0.80',
      post(input.watching ? '/spaces/watch' : '/spaces/unwatch', { spaceId }, z.object({ watching: z.boolean() })),
    );
    return { spaceId, watching: result.watching };
  };

  const createSpace = (input: CreateSpaceInput): Promise<DocmostSpace> =>
    post('/spaces/create', { name: input.name, slug: input.slug, description: input.description }, spaceSchema);

  const updateSpace = async (input: UpdateSpaceInput): Promise<DocmostSpace> => {
    const current = await post('/spaces/info', { spaceId: input.spaceId }, spaceSchema);
    const slug = input.slug?.toLowerCase() === current.slug.toLowerCase() ? undefined : input.slug;
    if (input.name === undefined && slug === undefined && input.description === undefined) {
      return current;
    }
    return post(
      '/spaces/update',
      { spaceId: input.spaceId, name: input.name, slug, description: input.description },
      spaceSchema,
    );
  };

  const refuseExistingFile = (filePath: string) =>
    new DocmostError(
      `Refused: ${filePath} already exists; pass overwrite: true to replace it, or choose another outputPath. Nothing was written.`,
    );

  const saveExport = async (endpoint: string, body: object, outputPath: string, overwrite: boolean) => {
    const target = await localPath(outputPath, 'Nothing was written.');
    const targetStats = await stat(target).catch(() => undefined);
    if (targetStats?.isFile() && !overwrite) {
      throw refuseExistingFile(target);
    }
    const response = await authorizedRequest(endpoint, { 'content-type': 'application/json' }, JSON.stringify(body));
    const contents = Buffer.from(await response.arrayBuffer());
    let filePath: string;
    if (targetStats?.isDirectory() ?? /[/\\]$/.test(outputPath)) {
      const fileName = dispositionFileName(response.headers.get('content-disposition'));
      if (fileName === undefined) {
        throw new DocmostError(`Docmost ${endpoint} sent no file name; pass a file path as outputPath.`);
      }
      // Docmost names the file after the page, so the name is checked like a path the caller gave.
      filePath = await localPath(join(target, fileName), 'Nothing was written.');
    } else {
      // The request took time, in which a folder on the way could have been swapped for a link, so the path is
      // followed again right before the write.
      filePath = await localPath(outputPath, 'Nothing was written.');
    }
    await mkdir(dirname(filePath), { recursive: true });
    try {
      await writeFile(filePath, contents, { flag: overwrite ? 'w' : 'wx' });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw refuseExistingFile(filePath);
      }
      throw error;
    }
    return { path: filePath, bytes: contents.byteLength };
  };

  const exportPage = async (input: ExportPageInput) => {
    const includeChildren = input.includeChildren ?? false;
    const saved = await saveExport(
      '/pages/export',
      {
        pageId: await resolvePageId(input.pageId),
        format: input.format,
        includeChildren,
        includeAttachments: input.includeAttachments ?? false,
      },
      input.outputPath,
      input.overwrite ?? false,
    );
    return { ...saved, format: input.format, includesChildren: includeChildren };
  };

  const exportSpace = async (input: ExportSpaceInput) => {
    try {
      const saved = await saveExport(
        '/spaces/export',
        { spaceId: input.spaceId, format: input.format, includeAttachments: input.includeAttachments ?? false },
        input.outputPath,
        input.overwrite ?? false,
      );
      return { ...saved, format: input.format };
    } catch (error) {
      if (error instanceof DocmostError && error.status === 403) {
        throw new DocmostError(
          `Refused: exporting a space needs space admin rights, and the space must allow exports (${error.message}). Nothing was written.`,
        );
      }
      throw error;
    }
  };

  const readImportSource = async (fullPath: string) => {
    const pathStats = await stat(fullPath).catch(() => undefined);
    if (!pathStats) {
      throw new DocmostError(`Refused: nothing at ${fullPath}. Nothing was created.`);
    }
    if (pathStats.isDirectory()) {
      const entries = await readFolderEntries(
        fullPath,
        basename(fullPath),
        { bytes: MAX_IMPORT_BYTES },
        await ownFolderPaths(),
      );
      if (!entries.some((entry) => PAGE_IMPORT_TYPES.has(extname(entry.name).toLowerCase()))) {
        throw new DocmostError(`Refused: ${fullPath} holds no .md or .html files. Nothing was created.`);
      }
      return { name: `${basename(fullPath)}.zip`, contents: zipStored(entries), isZip: true };
    }
    const extension = extname(fullPath).toLowerCase();
    if (ENTERPRISE_IMPORT_TYPES.has(extension)) {
      throw new DocmostError(
        `Refused: importing ${extension} files needs Docmost Enterprise; convert it to Markdown or HTML first. Nothing was created.`,
      );
    }
    if (!pathStats.isFile() || (extension !== '.zip' && !PAGE_IMPORT_TYPES.has(extension))) {
      throw new DocmostError(
        `Refused: import_pages takes a .md, .html or .zip file or a folder, not ${fullPath}. Nothing was created.`,
      );
    }
    if (pathStats.size > MAX_IMPORT_BYTES) {
      throw new DocmostError(
        `Refused: ${fullPath} is ${(pathStats.size / 1024 / 1024).toFixed(1)} MB; an import is limited to 200 MB. Nothing was created.`,
      );
    }
    if (extension !== '.zip' && pathStats.size > MAX_PAGE_IMPORT_BYTES) {
      throw new DocmostError(
        `Refused: ${fullPath} is ${(pathStats.size / 1024 / 1024).toFixed(1)} MB; Docmost imports single pages of up to 30 MB. Nothing was created.`,
      );
    }
    return { name: basename(fullPath), contents: await readFile(fullPath), isZip: extension === '.zip' };
  };

  const importZip = async (spaceId: string, name: string, contents: Blob) => {
    const rootPagesBefore = new Set((await listChildPages({ spaceId })).items.map((page) => page.id));
    const form = new FormData();
    form.append('spaceId', spaceId);
    form.append('source', 'generic');
    form.append('file', contents, name);
    let task = await post('/pages/import-zip', form, fileTaskSchema);
    const deadline = Date.now() + config.importWaitMs;
    while (task.status === 'processing' && Date.now() < deadline) {
      await sleep(Math.min(IMPORT_POLL_MS, deadline - Date.now()));
      task = await post('/file-tasks/info', { fileTaskId: task.id }, fileTaskSchema);
    }
    if (task.status === 'processing') {
      return { fileTaskId: task.id };
    }
    if (task.status !== 'success') {
      throw new DocmostError(
        `Docmost could not import ${name}: ${task.errorMessage ?? `task ended as ${task.status}`}. Nothing was created.`,
      );
    }
    // Docmost's file task does not record the pages it created, so the new space-root pages are the import's roots.
    const rootPages = (await listChildPages({ spaceId })).items.filter((page) => !rootPagesBefore.has(page.id));
    return { rootPages };
  };

  const importFiles = async (input: ImportFilesInput) => {
    const source = await readImportSource(await localPath(input.path, 'Nothing was created.'));
    const parentPage = input.parentPageId === undefined ? undefined : await getPage(input.parentPageId);
    if (parentPage && input.spaceId && input.spaceId !== parentPage.spaceId) {
      throw new DocmostError(
        `Parent page ${input.parentPageId} is in space ${parentPage.spaceId}, not ${input.spaceId}. Nothing was created.`,
      );
    }
    const spaceId = parentPage?.spaceId ?? input.spaceId;
    if (!spaceId) {
      throw new DocmostError('Provide spaceId, parentPageId, or both.');
    }

    let rootPages: { id: string; slugId: string; title?: string | null; hasChildren?: boolean | null }[];
    if (source.isZip) {
      const imported = await importZip(spaceId, source.name, new Blob([source.contents], { type: 'application/zip' }));
      if ('fileTaskId' in imported) {
        return {
          fileTaskId: imported.fileTaskId,
          stillImporting: `Docmost is still importing ${source.name} after ${config.importWaitMs / 1000} s; its pages will appear at the end of the space's root pages${parentPage ? `, not under ${parentPage.title ?? parentPage.id}` : ''}.`,
        };
      }
      rootPages = imported.rootPages;
    } else {
      const form = new FormData();
      form.append('spaceId', spaceId);
      form.append('file', new Blob([source.contents], { type: contentTypeFor(source.name) }), source.name);
      rootPages = [await post('/pages/import', form, importedPageSchema)];
    }

    const pages = await Promise.all(
      rootPages.map(async (rootPage) => ({
        id: rootPage.id,
        title: rootPage.title ?? null,
        url: pageUrl(rootPage.slugId),
        children: rootPage.hasChildren ? (await listChildPages({ parentPageId: rootPage.id })).items.length : 0,
      })),
    );
    if (parentPage === undefined) {
      return { pages };
    }
    let movedCount = 0;
    try {
      for (const rootPage of rootPages) {
        await movePage({ pageId: rootPage.id, parentPageId: parentPage.id });
        movedCount += 1;
      }
      return { pages, movedUnder: parentPage.id };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        pages,
        moved: false,
        moveFailed: `The pages were imported at the space root, and ${movedCount} of ${rootPages.length} moved under ${parentPage.title ?? parentPage.id} before a move failed: ${reason}`,
      };
    }
  };

  return {
    pageUrl,
    listSpaces,
    getSpace,
    listWatchedSpaceIds,
    listNotifications,
    markNotificationsRead,
    listFavorites,
    updateFavorite,
    setWatch,
    listChildPages,
    listPageTree,
    searchPages,
    getPage,
    listPageHistory,
    getPageRevision,
    diffPageVersions,
    listRecentPages,
    getBreadcrumbs,
    getCurrentUser,
    listWorkspaceMembers,
    listBacklinks,
    listPageLabels,
    updatePageLabels,
    findPagesByLabel,
    createPage,
    updatePage,
    editPage,
    editSection,
    addTableRows,
    movePage,
    deletePage,
    restorePage,
    restorePageRevision,
    listTrash,
    duplicatePage,
    listComments,
    addComment,
    replyToComment,
    editComment,
    deleteComment,
    resolveComment,
    uploadAttachment,
    listAttachments,
    deleteAttachment,
    createSpace,
    updateSpace,
    exportPage,
    exportSpace,
    importFiles,
  };
};

export type DocmostClient = ReturnType<typeof createDocmostClient>;
