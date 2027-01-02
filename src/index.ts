#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { loadConfig, loadHttpConfig, loadReadOnly, packageVersion } from './config.js';
import {
  createDocmostClient,
  headingLine,
  MAX_LIST_ITEMS,
  normalizeHeading,
  normalizePageReference,
  spaceSchema,
  type DocmostClient,
  type DocmostLinkedPage,
  type DocmostPage,
  type DocmostTreeNode,
} from './docmost.js';
import { startHttpServer } from './http.js';

console.log = console.error;

let docmostClient: DocmostClient | undefined;

const getClient = (): DocmostClient => {
  docmostClient ??= createDocmostClient(loadConfig({ http: httpConfig !== undefined }));
  return docmostClient;
};

const errorResult = (error: unknown): CallToolResult => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

const toJson = (value: unknown): string => JSON.stringify(value, null, 2);

const runTextTool = async (action: (client: DocmostClient) => Promise<string>): Promise<CallToolResult> => {
  try {
    return { content: [{ type: 'text', text: await action(getClient()) }] };
  } catch (error) {
    return errorResult(error);
  }
};

const runTool = async <Schema extends z.ZodType<unknown, Record<string, unknown>> = never>(
  action: (client: DocmostClient) => Promise<z.input<Schema>>,
  toText: (data: z.input<Schema>) => string = toJson,
): Promise<CallToolResult> => {
  try {
    const data = await action(getClient());
    return { content: [{ type: 'text', text: toText(data) }], structuredContent: data };
  } catch (error) {
    return errorResult(error);
  }
};

const summarizePage = (client: DocmostClient, page: DocmostPage) => ({
  id: page.id,
  slugId: page.slugId,
  title: page.title,
  spaceId: page.spaceId,
  parentPageId: page.parentPageId ?? null,
  url: client.pageUrl(page.slugId),
  updatedAt: page.updatedAt ?? null,
});

const summarizeTreePage = (client: DocmostClient, page: DocmostTreeNode): PageListItem => ({
  id: page.id,
  slugId: page.slugId,
  title: page.title,
  hasChildren: page.hasChildren ?? false,
  url: client.pageUrl(page.slugId),
  updatedAt: page.updatedAt ?? null,
  ...(page.children === undefined ? {} : { children: page.children.map((child) => summarizeTreePage(client, child)) }),
});

const summarizeLinkedPage = (client: DocmostClient, page: DocmostLinkedPage) => ({
  id: page.id,
  slugId: page.slugId,
  title: page.title ?? null,
  spaceId: page.spaceId ?? null,
  space: page.space?.name ?? null,
  updatedAt: page.updatedAt ?? null,
  url: client.pageUrl(page.slugId),
});

const DEFAULT_LINE_LIMIT = 500;
const DEFAULT_DIFF_LINES = 400;
const MAX_WINDOW_CHARACTERS = 100_000;

const splitLines = (markdown: string) => (markdown === '' ? [] : markdown.split('\n'));

const sliceLines = (markdown: string, offset: number, limit: number, endLine?: number) => {
  const lines = splitLines(markdown);
  const lastAllowedLine = endLine ?? lines.length;
  const windowLines: string[] = [];
  let characterCount = 0;
  for (const line of lines.slice(offset - 1, Math.min(offset - 1 + limit, lastAllowedLine))) {
    if (characterCount + line.length > MAX_WINDOW_CHARACTERS) {
      if (windowLines.length === 0) {
        windowLines.push(line.slice(0, MAX_WINDOW_CHARACTERS));
      }
      break;
    }
    windowLines.push(line);
    characterCount += line.length + 1;
  }
  const lastLine = offset - 1 + windowLines.length;
  return {
    body: windowLines.join('\n'),
    firstLine: offset,
    lastLine,
    totalLines: lines.length,
    nextOffset: lastLine < lastAllowedLine ? lastLine + 1 : null,
  };
};

type Heading = { line: number; level: number; heading: string };

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

const outlineOf = (markdown: string): Heading[] => {
  const headings: Heading[] = [];
  let openFence: string | undefined;
  splitLines(markdown).forEach((text, index) => {
    const fence = FENCE_PATTERN.exec(text)?.[1];
    if (openFence !== undefined) {
      if (fence !== undefined && fence[0] === openFence[0] && fence.length >= openFence.length) {
        openFence = undefined;
      }
      return;
    }
    if (fence !== undefined) {
      openFence = fence;
      return;
    }
    const heading = headingLine(text);
    if (heading !== undefined) {
      headings.push({ line: index + 1, level: heading.level, heading: heading.text.trim() });
    }
  });
  return headings;
};

const findSection = (outline: Heading[], section: string, totalLines: number) => {
  const matches = outline.filter((heading) => normalizeHeading(heading.heading) === normalizeHeading(section));
  const [match] = matches;
  if (match === undefined) {
    const headings = outline.slice(0, 50).map((heading) => `${heading.line} ${heading.heading}`);
    throw new Error(
      `No heading matches "${section}".${headings.length > 0 ? ` Headings by line: ${headings.join('; ')}.` : ' The page has no headings.'}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `"${section}" matches ${matches.length} headings, at lines ${matches.map((heading) => heading.line).join(', ')}; read the one you want with offset and limit.`,
    );
  }
  const next = outline.find((heading) => heading.line > match.line && heading.level <= match.level);
  return { ...match, lastLine: next === undefined ? totalLines : next.line - 1 };
};

const pageReferenceSchema = z
  .string()
  .min(1)
  .describe('Page id, slug id, or the full page URL copied from the browser.');

const listLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe('Maximum results to return; defaults to 20.');

const cursorSchema = z
  .string()
  .min(1)
  .optional()
  .describe('nextCursor from the previous call, to fetch the next results.');

const readOnlyAnnotations = { readOnlyHint: true, openWorldHint: true };

const commentIdSchema = z.string().min(1).describe('Comment id from list_comments.');

const commentTextSchema = z
  .string()
  .min(1)
  .describe(
    'Plain-text comment; blank lines start new paragraphs, and @[Full Name] mentions a member, which notifies them.',
  );

const commentWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const spaceSlugSchema = z
  .string()
  .min(2)
  .max(100)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
  .describe(
    "The space's URL name, unique in the workspace: letters, numbers, hyphens and underscores, starting with a letter or number.",
  );

const exportFormatSchema = z.enum(['markdown', 'html']).describe('File format of the exported pages.');

const outputPathSchema = z
  .string()
  .min(1)
  .describe(
    "File path in the server's files folder (DOCMOST_FILES_DIR, by default docmost-files in the home directory), or an existing folder there to save under Docmost's file name; a relative path starts at that folder.",
  );

const overwriteSchema = z.boolean().optional().describe('Replace an existing file at that path; defaults to false.');

// With overwrite an export replaces a file on the server's machine, so clients are told it can destroy something.
const exportAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const nextCursorOutput = z
  .string()
  .nullable()
  .describe('Pass as cursor to fetch the next results; null when there are no more.');

const liveMergeOutput = z.boolean().describe('Whether the change went into the live document that open editors share.');

const liveMergeSkippedOutput = z.string().optional().describe('Why the live document was not used.');

const spaceOutput = spaceSchema.loose().extend({
  watching: z
    .boolean()
    .optional()
    .describe(
      'Whether this account watches the space. Absent when this Docmost has no space-watch API, and for a space Docmost left out of a watched list it cut short: get_workspace with that spaceId tells.',
    ),
});

const spaceDetailsOutput = z.looseObject({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  visibility: z.string().nullable().describe('open, visible to every workspace member, or private.'),
  memberCount: z.number().nullable(),
  role: z.string().nullable().describe("This account's role in the space: admin, writer or reader."),
  watching: z
    .boolean()
    .optional()
    .describe(
      'Whether this account watches the space. Absent when this Docmost has no space-watch API, or the account cannot read space settings.',
    ),
  homePage: z
    .looseObject({
      id: z.string(),
      slugId: z.string(),
      title: z.string().nullable(),
      icon: z.string().nullable(),
      url: z.string(),
    })
    .nullable()
    .describe('The page opened for this space, or null when it has none.'),
});

const memberOutput = z.looseObject({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  role: z.string().nullable(),
});

const workspaceOutput = z.looseObject({
  workspace: z.looseObject({ id: z.string(), name: z.string().nullable(), memberCount: z.number().nullable() }),
  account: memberOutput,
  spaces: z.array(spaceOutput).optional().describe('The spaces this account can see. Absent when spaceId is given.'),
  space: spaceDetailsOutput.optional().describe('The space asked for with spaceId.'),
  note: z.string().optional().describe('Set when the list of spaces was cut short.'),
});

const updatedSpaceOutput = spaceOutput.partial().extend({
  favorite: z
    .boolean()
    .optional()
    .describe("Whether the space is among this account's favorites, after a favorite change."),
});

const memberListOutput = z.looseObject({ members: z.array(memberOutput), nextCursor: nextCursorOutput });

type PageListItem = {
  id: string;
  slugId: string;
  title?: string | null;
  hasChildren: boolean;
  url: string;
  updatedAt: string | null;
  children?: PageListItem[];
};

const pageListItemSchema: z.ZodType<PageListItem> = z.lazy(() =>
  z.looseObject({
    id: z.string(),
    slugId: z.string(),
    title: z.string().nullish(),
    hasChildren: z.boolean(),
    url: z.string(),
    updatedAt: z.string().nullable(),
    children: z
      .array(pageListItemSchema)
      .optional()
      .describe('Nested pages when depth is greater than 1; absent on the deepest level.'),
  }),
);

const pageListOutput = z.looseObject({
  pages: z.array(pageListItemSchema),
  note: z.string().optional().describe('Set when the list of pages was cut short.'),
});

const foundPagesOutput = z.looseObject({
  pages: z.array(
    z.looseObject({
      id: z.string(),
      slugId: z.string().nullish(),
      title: z.string().nullish(),
      url: z.string().nullable(),
      spaceId: z.string().nullish(),
      space: z.string().nullish().describe('Space name.'),
      parentPageId: z.string().nullish(),
      updatedAt: z.string().nullish(),
      lastUpdatedBy: z.string().nullish(),
      highlight: z.string().nullish().describe('Matching text, from a query search.'),
      deletedAt: z.string().nullish(),
      deletedBy: z.string().nullish(),
    }),
  ),
  nextCursor: nextCursorOutput,
});

// get_page has no output schema, so the diff it returns with diffFrom is typed by the client.
type PageDiff = Awaited<ReturnType<DocmostClient['diffPageVersions']>>;

const pageHistoryOutput = z.looseObject({
  revisions: z.array(
    z.looseObject({
      historyId: z.string(),
      title: z.string().nullable(),
      author: z.string().nullable(),
      contributors: z.array(z.string()),
      createdAt: z.string(),
    }),
  ),
  nextCursor: nextCursorOutput,
});

const linkedPagesOutput = z.looseObject({
  pages: z.array(
    z.looseObject({
      id: z.string(),
      slugId: z.string(),
      title: z.string().nullable(),
      spaceId: z.string().nullable(),
      space: z.string().nullable().describe('Space name.'),
      updatedAt: z.string().nullable(),
      url: z.string(),
    }),
  ),
  nextCursor: nextCursorOutput,
});

const beforePageSchema = pageReferenceSchema
  .optional()
  .describe(
    'Place the page immediately before this sibling. It must already sit under the same parent; with afterPageId the two must be next to each other.',
  );

const afterPageSchema = pageReferenceSchema
  .optional()
  .describe('Place the page immediately after this sibling. It must already sit under the same parent.');

const pageOutput = z.looseObject({
  id: z.string(),
  slugId: z.string(),
  title: z.string().nullish(),
  spaceId: z.string(),
  parentPageId: z.string().nullable(),
  url: z.string(),
  updatedAt: z
    .string()
    .nullable()
    .describe('When the page was last saved; null after a live edit, which Docmost saves later.'),
});

const mentionsFailedOutput = z
  .string()
  .optional()
  .describe(
    'Set when the text was saved but its mentions were not made: the page then holds a placeholder where each mention belongs.',
  );

const updatedPageOutput = pageOutput.partial().extend({
  labels: z.array(z.string()).optional().describe("The page's labels after a label change."),
  section: z.string().optional().describe('Heading of the section that was changed.'),
  operation: z.enum(['replace', 'append', 'prepend', 'delete']).optional(),
  blocksRemoved: z.number().optional(),
  blocksAdded: z.number().optional(),
  commentHighlightsRemoved: z.number().optional(),
  table: z.number().optional().describe('Which table the rows went into, counting from 1.'),
  rowsAdded: z.number().optional(),
  columns: z.number().optional(),
  liveMerge: liveMergeOutput.optional(),
  liveMergeSkipped: liveMergeSkippedOutput,
  mentionsFailed: mentionsFailedOutput,
  watching: z.boolean().optional().describe('Whether this account watches the page, after a watching change.'),
  favorite: z
    .boolean()
    .optional()
    .describe("Whether the page is among this account's favorites, after a favorite change."),
});

const replacedTextOutput = pageOutput.extend({
  replacements: z.number(),
  editedInPlace: z.boolean().describe('false when the whole body was rewritten from Markdown.'),
  liveMerge: liveMergeOutput,
  liveMergeSkipped: liveMergeSkippedOutput,
  mentionsFailed: mentionsFailedOutput,
});

const createdPageOutput = pageOutput.extend({
  mentionsFailed: mentionsFailedOutput,
  placementFailed: z
    .string()
    .optional()
    .describe(
      'Set when the page was created at the end because it could not be placed before or after the requested sibling.',
    ),
});

const movedPageOutput = pageOutput.extend({
  subpagesCopied: z.number().optional(),
  placementFailed: z
    .string()
    .optional()
    .describe(
      'Set when the page was moved to the other space but could not then be moved under the parent page or placed among its siblings.',
    ),
  moveFailed: z
    .string()
    .optional()
    .describe('Set when the copy was made but could not be moved under the parent page or placed among its siblings.'),
});

const deletedPageOutput = pageOutput.extend({ inTrash: z.boolean(), note: z.string().optional() });

const restoredPageOutput = pageOutput.extend({
  note: z.string().optional(),
  restoredFrom: z
    .looseObject({ historyId: z.string(), createdAt: z.string(), author: z.string().nullable() })
    .optional(),
  commentHighlightsRemoved: z.number().optional(),
  typingCheckSkipped: z.string().optional().describe('Why open editors were not checked for unsaved typing.'),
});

const commentOutput = z.looseObject({
  id: z.string(),
  author: z.string().nullable(),
  createdAt: z.string(),
  text: z.string(),
});

const commentThreadsOutput = z.looseObject({
  threads: z.array(
    commentOutput.extend({
      quote: z.string().nullable().describe('Page text the thread is attached to.'),
      resolved: z.boolean(),
      replies: z.array(commentOutput),
    }),
  ),
});

const createdCommentOutput = z.looseObject({
  id: z.string(),
  pageId: z.string(),
  type: z.string().describe('page, inline or reply.'),
  threadId: z.string().optional(),
  note: z.string().optional(),
  anchored: z.boolean().optional().describe("Whether the quote's highlight appeared on the page."),
  anchorMissing: z.string().optional(),
});

const updatedCommentOutput = z.looseObject({
  id: z.string(),
  threadId: z.string().optional(),
  resolved: z.boolean().optional(),
  highlightUpdated: z.boolean().optional(),
  highlightLeft: z.string().optional().describe("Why the comment's highlight on the page was left as it was."),
});

const deletedCommentOutput = z.looseObject({
  deleted: z.array(z.string()).describe('Ids of the deleted comments.'),
  highlightRemoved: z.boolean().optional(),
  highlightLeft: z.string().optional().describe("Why the comment's highlight is still on the page."),
});

const uploadedAttachmentOutput = z.looseObject({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().describe('Size in bytes.'),
  url: z.string(),
  markdown: z.string().describe('Markdown image or link to place in a page.'),
});

const attachmentListOutput = z.looseObject({
  attachments: z.array(
    z.looseObject({
      id: z.string(),
      fileName: z.string(),
      mimeType: z.string().nullable(),
      size: z.number().nullable().describe('Size in bytes.'),
      createdAt: z.string().nullable(),
      creator: z.string().nullable(),
      url: z.string(),
    }),
  ),
  nextCursor: nextCursorOutput,
});

const deletedAttachmentOutput = z.looseObject({ id: z.string(), deleted: z.boolean() });

const exportedPagesOutput = z.looseObject({
  path: z.string().describe('Where the file was saved.'),
  bytes: z.number(),
  format: exportFormatSchema,
  includesChildren: z.boolean().optional(),
});

const importedPagesOutput = z.looseObject({
  pages: z
    .array(
      z.looseObject({
        id: z.string(),
        title: z.string().nullable(),
        url: z.string(),
        children: z.number().describe('Number of direct subpages.'),
      }),
    )
    .optional(),
  movedUnder: z.string().optional().describe('Id of the page the imported pages were moved under.'),
  moved: z.boolean().optional(),
  moveFailed: z.string().optional(),
  fileTaskId: z.string().optional(),
  stillImporting: z.string().optional().describe('Set when Docmost had not finished the import in time.'),
});

const readCurrentPage = async (client: DocmostClient, pageId: string) => {
  const page = await client.getPage(pageId);
  const [labels, path] = await Promise.all([
    client.listPageLabels(page.id).then(
      (names) => ({ labels: names }),
      (error: unknown) => ({ labelsError: error instanceof Error ? error.message : String(error) }),
    ),
    client.getBreadcrumbs(page.id).then(
      (ancestors) => ({
        path: ancestors
          .filter((ancestor) => ancestor.id !== page.id)
          .map((ancestor) => ({ id: ancestor.id, title: ancestor.title ?? null })),
      }),
      (error: unknown) => ({ pathError: error instanceof Error ? error.message : String(error) }),
    ),
  ]);
  return { markdown: page.markdown, details: { ...summarizePage(client, page), ...labels, ...path } };
};

const readRevision = async (client: DocmostClient, pageId: string, historyId: string) => {
  const revision = await client.getPageRevision(historyId);
  const pageReference = normalizePageReference(pageId);
  if (pageReference !== revision.pageId && pageReference !== revision.slugId) {
    throw new Error(`Revision ${revision.id} belongs to another page, not ${pageId}.`);
  }
  return {
    markdown: revision.markdown,
    details: {
      historyId: revision.id,
      pageId: revision.pageId,
      title: revision.title ?? null,
      author: revision.lastUpdatedBy?.name ?? null,
      createdAt: revision.createdAt,
      url: revision.slugId ? client.pageUrl(revision.slugId) : null,
    },
  };
};

const exportTools = new Set(['export_pages']);

const createServer = (): McpServer => {
  const server = new McpServer(
    { name: 'docmost', version: packageVersion },
    {
      instructions: readOnly
        ? 'Read-only Docmost wiki access: the tools that change Docmost are turned off. Every page argument accepts a page id, slug id or page URL.'
        : 'Docmost wiki access. Every page argument accepts a page id, slug id or page URL. Read a page with get_page before changing it. To see what changed since a revision, pass its historyId to get_page as diffFrom. For small changes use replace_page_text with text copied exactly from get_page output. To rewrite, add to or remove the part of a page under one heading, use update_page with heading. To add rows to a table, use update_page with rows. For whole-body rewrites use update_page with operation replace and pass the updatedAt from your read as expectedUpdatedAt. To undo changes, find the revision with list_page_history and pass its historyId to restore_page. Markdown bodies must not repeat the page title as a leading # heading. In page Markdown and comments, @[Full Name] mentions one member. To comment on a sentence, pass create_comment a quote copied from get_page.',
    },
  );
  if (readOnly) {
    const register = server.registerTool.bind(server);
    server.registerTool = (name, config, callback) => {
      const tool = register(name, config, callback);
      if (config.annotations?.readOnlyHint !== true && !exportTools.has(name)) {
        tool.remove();
      }
      return tool;
    };
  }

  server.registerTool(
    'get_workspace',
    {
      title: 'Get the Docmost workspace',
      description:
        "Returns the workspace with its member count, the account this server is signed in as with its email and role, and the spaces that account can see with the space ids the other tools take. Each space says whether this account is watching it, when the server supports space watches. With spaceId, returns that one space in place of the list, with its description, visibility, member count, this account's role, whether this account is watching it, and its home page; any member of the space can read it.",
      inputSchema: {
        spaceId: z
          .string()
          .min(1)
          .optional()
          .describe('Return this one space with its details, in place of the list of spaces.'),
      },
      outputSchema: workspaceOutput,
      annotations: readOnlyAnnotations,
    },
    ({ spaceId }) =>
      runTool<typeof workspaceOutput>(async (client) => {
        if (spaceId !== undefined) {
          const [{ user, workspace }, space] = await Promise.all([client.getCurrentUser(), client.getSpace(spaceId)]);
          return {
            workspace: { id: workspace.id, name: workspace.name ?? null, memberCount: workspace.memberCount ?? null },
            account: { id: user.id, name: user.name ?? null, email: user.email ?? null, role: user.role ?? null },
            space,
          };
        }
        const [{ user, workspace }, spaces, watchedSpaceIds] = await Promise.all([
          client.getCurrentUser(),
          client.listSpaces(),
          client.listWatchedSpaceIds(),
        ]);
        const watched = watchedSpaceIds === undefined ? undefined : new Set(watchedSpaceIds.ids);
        // A watched list Docmost cut short cannot say a space is not watched, so such a space gets no answer.
        const watchKnown = (spaceId: string) => watched?.has(spaceId) === true || watchedSpaceIds?.complete === true;
        return {
          workspace: { id: workspace.id, name: workspace.name ?? null, memberCount: workspace.memberCount ?? null },
          account: { id: user.id, name: user.name ?? null, email: user.email ?? null, role: user.role ?? null },
          spaces: spaces.items.map((space) =>
            watched === undefined || !watchKnown(space.id) ? space : { ...space, watching: watched.has(space.id) },
          ),
          ...(spaces.complete ? {} : { note: `first ${MAX_LIST_ITEMS} spaces only; the rest were not fetched` }),
        };
      }),
  );

  server.registerTool(
    'list_members',
    {
      title: 'List Docmost workspace members',
      description:
        "Lists the workspace's active members with their names, emails and roles, sorted by name and paged by cursor, for finding the exact name an @[Full Name] mention in a page or a comment needs.",
      inputSchema: {
        query: z.string().min(1).optional().describe('Only members whose name or email contains this text.'),
        limit: listLimitSchema,
        cursor: cursorSchema,
      },
      outputSchema: memberListOutput,
      annotations: readOnlyAnnotations,
    },
    ({ query, limit, cursor }) =>
      runTool<typeof memberListOutput>(async (client) => {
        const { items, nextCursor } = await client.listWorkspaceMembers(query, limit ?? 20, cursor);
        return {
          members: items.map((member) => ({
            id: member.id,
            name: member.name ?? null,
            email: member.email ?? null,
            role: member.role ?? null,
          })),
          nextCursor,
        };
      }),
  );

  const notificationOutput = z.looseObject({
    id: z.string(),
    type: z.string(),
    createdAt: z.string(),
    readAt: z.string().nullable(),
    actor: z.string().nullable(),
    page: z
      .looseObject({
        id: z.string(),
        title: z.string().nullable(),
        slugId: z.string().nullable(),
        url: z.string().nullable(),
      })
      .nullable(),
    space: z
      .looseObject({
        id: z.string(),
        name: z.string().nullable(),
        slug: z.string().nullable(),
      })
      .nullable(),
  });

  const notificationListOutput = z.looseObject({
    unreadCount: z.number(),
    notifications: z.array(notificationOutput),
    nextCursor: nextCursorOutput,
  });

  const markedNotificationsOutput = z.looseObject({ unreadCount: z.number() });

  server.registerTool(
    'list_notifications',
    {
      title: 'List Docmost notifications',
      description:
        'Lists notifications for the signed-in account, newest first, with the number still unread. type direct is every notice except page updates, updates is page updates, and all, the default, is both.',
      inputSchema: {
        type: z.enum(['direct', 'updates', 'all']).optional().describe('Which inbox to read. Defaults to all.'),
        limit: listLimitSchema,
        cursor: cursorSchema,
      },
      outputSchema: notificationListOutput,
      annotations: readOnlyAnnotations,
    },
    ({ type, limit, cursor }) =>
      runTool<typeof notificationListOutput>((client) => client.listNotifications(type, limit ?? 20, cursor)),
  );

  server.registerTool(
    'mark_notifications_read',
    {
      title: 'Mark Docmost notifications read',
      description:
        'Marks the given notifications read and returns how many are still unread. Pass notificationIds for the ones that were acted on. all marks every notification read, including ones on later pages of list_notifications and ones that arrived since it was called, so use it only to clear the whole inbox.',
      inputSchema: {
        notificationIds: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe('Notification ids from list_notifications.'),
        all: z.boolean().optional().describe('Mark every notification read, seen or not.'),
      },
      outputSchema: markedNotificationsOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ notificationIds, all }) =>
      runTool<typeof markedNotificationsOutput>(async (client) => {
        if ((all === true) === (notificationIds !== undefined)) {
          throw new Error('Pass notificationIds, or all: true, and not both.');
        }
        return client.markNotificationsRead({ notificationIds, all });
      }),
  );

  const favoriteOutput = z.looseObject({
    type: z.string(),
    id: z.string().describe('Id of the favorited page, space or template.'),
    title: z.string().nullable().describe('Page or template title; null for a space.'),
    name: z.string().nullable().describe('Space name; null for a page or template.'),
    slugId: z.string().nullable().describe('Page slug id; null for a space or template.'),
    space: z
      .looseObject({ id: z.string(), name: z.string().nullable() })
      .nullable()
      .describe('Space the favorite belongs to, or the space itself when the favorite is a space.'),
    url: z.string().nullable(),
  });

  const favoriteListOutput = z.looseObject({
    favorites: z.array(favoriteOutput),
    nextCursor: nextCursorOutput,
  });

  const favoriteTypeSchema = z.enum(['page', 'space']);

  server.registerTool(
    'list_favorites',
    {
      title: 'List Docmost favorites',
      description:
        'Lists favorites for the signed-in account, newest first. type page or space limits the list; omit it for both, plus any template favorites Docmost returns. With type set, spaceId keeps favorites in that space. Docmost ignores spaceId when type is omitted. Needs Docmost 0.80 or newer.',
      inputSchema: {
        type: favoriteTypeSchema.optional().describe('Favorite kind to list. Omit for every kind.'),
        spaceId: z
          .string()
          .min(1)
          .optional()
          .describe('Space id from get_workspace. Applied by Docmost only when type is set.'),
        limit: listLimitSchema,
        cursor: cursorSchema,
      },
      outputSchema: favoriteListOutput,
      annotations: readOnlyAnnotations,
    },
    ({ type, spaceId, limit, cursor }) =>
      runTool<typeof favoriteListOutput>((client) => client.listFavorites(type, spaceId, limit ?? 20, cursor)),
  );

  server.registerTool(
    'create_space',
    {
      title: 'Create a Docmost space',
      description:
        'Creates a space, which needs a workspace admin, with this account as its admin, and returns the space id the other tools take.',
      inputSchema: {
        name: z.string().min(2).max(100).describe('Space name.'),
        slug: spaceSlugSchema,
        description: z.string().optional().describe('Short description shown in the space list.'),
      },
      outputSchema: spaceOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ name, slug, description }) =>
      runTool<typeof spaceOutput>((client) => client.createSpace({ name, slug, description })),
  );

  server.registerTool(
    'update_space',
    {
      title: 'Update a Docmost space',
      description:
        "Renames a space or changes its slug or description, which needs space admin rights; a new slug changes the space's URL. In a call of its own, watching starts or stops this account's notifications for the space, and favorite adds the space to this account's favorites or removes it.",
      inputSchema: {
        spaceId: z.string().min(1).describe('Space id from get_workspace.'),
        name: z.string().min(2).max(100).optional().describe('New space name.'),
        slug: spaceSlugSchema.optional(),
        description: z.string().optional().describe('New description; an empty string clears it.'),
        watching: z
          .boolean()
          .optional()
          .describe(
            'True to watch the space, false to stop, in a call with only spaceId. Needs permission to read the space settings.',
          ),
        favorite: z
          .boolean()
          .optional()
          .describe(
            "True to add the space to this account's favorites, false to remove it, in a call with only spaceId. Repeating it changes nothing. Needs Docmost 0.80 or newer.",
          ),
      },
      outputSchema: updatedSpaceOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ spaceId, name, slug, description, watching, favorite }) =>
      runTool<typeof updatedSpaceOutput>(async (client) => {
        if (watching !== undefined || favorite !== undefined) {
          if (
            (watching !== undefined && favorite !== undefined) ||
            [name, slug, description].some((value) => value !== undefined)
          ) {
            throw new Error(
              'Set watching or favorite in an update_space call with only spaceId and that one field. Nothing changed.',
            );
          }
          if (watching !== undefined) {
            return { id: spaceId, watching: (await client.setWatch({ spaceId, watching })).watching };
          }
          await client.updateFavorite({ type: 'space', spaceId, favorite: favorite === true });
          return { id: spaceId, favorite: favorite === true };
        }
        if (name === undefined && slug === undefined && description === undefined) {
          throw new Error('Provide at least one of name, slug, description, watching or favorite.');
        }
        return client.updateSpace({ spaceId, name, slug, description });
      }),
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List Docmost pages',
      description:
        'Browses the page tree, listing the top-level pages of a space or the direct children of a page in sidebar order, all at once up to 1000, with whether each has children. With depth, nests that many levels under children; Docmost returns one level per request. To search, filter by label or see recent pages, use find_pages.',
      inputSchema: {
        spaceId: z.string().optional().describe('Space id from get_workspace; lists the root pages of that space.'),
        parentPageId: pageReferenceSchema.optional().describe('Lists the direct children of this page instead.'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(8)
          .optional()
          .describe(
            'Levels of the tree to return, counting this level as 1. Defaults to 1, the direct pages only. Deeper levels are nested under children, and the whole tree still stops at 1000 pages.',
          ),
      },
      outputSchema: pageListOutput,
      annotations: readOnlyAnnotations,
    },
    ({ spaceId, parentPageId, depth }) =>
      runTool<typeof pageListOutput>(
        async (client) => {
          if (!spaceId && !parentPageId) {
            throw new Error('Provide spaceId or parentPageId; find_pages lists recently updated pages.');
          }
          const target = parentPageId ? { parentPageId } : { spaceId: spaceId ?? '' };
          const { items, complete } =
            depth === undefined || depth === 1
              ? await client.listChildPages(target)
              : await client.listPageTree(target, depth);
          return {
            pages: items.map((page) => summarizeTreePage(client, page)),
            ...(complete ? {} : { note: `first ${MAX_LIST_ITEMS} pages only; the rest were not fetched` }),
          };
        },
        ({ pages, note }) => (note === undefined ? toJson(pages) : `${toJson(pages)}\n\n[${note}]`),
      ),
  );

  server.registerTool(
    'find_pages',
    {
      title: 'Find Docmost pages',
      description:
        "Finds pages by full-text search, by label or in a space's trash, or with none of those lists the most recently updated pages, optionally within one space.",
      inputSchema: {
        query: z.string().min(1).max(200).optional().describe('Words to search page titles and bodies for.'),
        label: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Only pages carrying this label, most recently updated first; case does not matter.'),
        inTrash: z
          .boolean()
          .optional()
          .describe(
            "List the pages in spaceId's trash, most recently deleted first, with the page ids restore_page takes; deleted subpages come back with their parent and aren't listed separately.",
          ),
        spaceId: z
          .string()
          .optional()
          .describe('Space id from get_workspace; limits the results to that space, and is needed with inTrash.'),
        limit: listLimitSchema,
        cursor: cursorSchema,
      },
      outputSchema: foundPagesOutput,
      annotations: readOnlyAnnotations,
    },
    ({ query, label, inTrash, spaceId, limit, cursor }) =>
      runTool<typeof foundPagesOutput>(async (client) => {
        if ([query !== undefined, label !== undefined, inTrash === true].filter(Boolean).length > 1) {
          throw new Error('Pass one of query, label or inTrash; Docmost cannot combine them in one search.');
        }
        const pageSize = limit ?? 20;
        if (query !== undefined) {
          if (cursor !== undefined && !/^\d+$/.test(cursor)) {
            throw new Error(`cursor "${cursor}" is not from a search; pass the nextCursor a query search returned.`);
          }
          const start = cursor === undefined ? 0 : Number(cursor);
          const results = await client.searchPages(query, spaceId, pageSize, start);
          return {
            pages: results.map((result) => ({
              id: result.id,
              slugId: result.slugId,
              title: result.title,
              spaceId: result.space?.id ?? null,
              space: result.space?.name ?? null,
              highlight: result.highlight ?? null,
              url: result.slugId ? client.pageUrl(result.slugId) : null,
              updatedAt: result.updatedAt ?? null,
            })),
            nextCursor: results.length < pageSize ? null : String(start + pageSize),
          };
        }
        if (label !== undefined) {
          const { items, nextCursor } = await client.findPagesByLabel(label, spaceId, pageSize, cursor);
          return { pages: items.map((page) => summarizeLinkedPage(client, page)), nextCursor };
        }
        if (inTrash) {
          if (!spaceId) {
            throw new Error('inTrash needs spaceId, since each space has its own trash.');
          }
          const { items, nextCursor } = await client.listTrash(spaceId, pageSize, cursor);
          return {
            pages: items.map((page) => ({
              id: page.id,
              slugId: page.slugId,
              title: page.title ?? null,
              parentPageId: page.parentPageId ?? null,
              deletedAt: page.deletedAt ?? null,
              deletedBy: page.deletedBy?.name ?? null,
              url: client.pageUrl(page.slugId),
            })),
            nextCursor,
          };
        }
        const { items, nextCursor } = await client.listRecentPages(spaceId, pageSize, cursor);
        return {
          pages: items.map((page) => ({
            id: page.id,
            slugId: page.slugId,
            title: page.title ?? null,
            spaceId: page.spaceId,
            space: page.space?.name ?? null,
            parentPageId: page.parentPageId ?? null,
            updatedAt: page.updatedAt ?? null,
            lastUpdatedBy: page.lastUpdatedBy?.name ?? null,
            url: client.pageUrl(page.slugId),
          })),
          nextCursor,
        };
      }),
  );

  server.registerTool(
    'get_page',
    {
      title: 'Read a Docmost page',
      description:
        "Returns a window of a page, or of one saved revision of it, as Markdown along with its id, URL, labels, path from the space root and line counts, or just one heading's section, or only the headings with their line numbers. With diffFrom, returns in place of the body a line-by-line unified diff of the Markdown from that saved revision to the page as it is now, or to the revision in historyId. The diff follows the Markdown rendering, so a change Markdown cannot show, such as colour or a comment highlight, may be absent.",
      inputSchema: {
        pageId: pageReferenceSchema,
        historyId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Revision id from list_page_history; reads that saved revision instead of the page's current body. With diffFrom, the newer side of the diff.",
          ),
        diffFrom: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Revision id from list_page_history; the older side of a diff, returned in place of the body. Takes historyId, context and limit, not offset, section or outline.',
          ),
        context: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe('With diffFrom, unchanged lines to keep around each change. Defaults to 3.'),
        offset: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('First line to return, starting at 1; defaults to 1, or to the section heading.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            `Number of lines to return; defaults to ${DEFAULT_LINE_LIMIT}. With diffFrom, the most lines of diff to return; defaults to ${DEFAULT_DIFF_LINES}.`,
          ),
        section: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Heading text, ignoring case; returns from that heading to the next heading of the same or a higher level.',
          ),
        outline: z
          .boolean()
          .optional()
          .describe('Return only the headings, with their levels and line numbers, instead of the body.'),
      },
      annotations: readOnlyAnnotations,
    },
    ({ pageId, historyId, diffFrom, context, offset, limit, section, outline }) => {
      if (diffFrom !== undefined) {
        return runTool<z.ZodType<unknown, PageDiff>>(
          async (client) => {
            if (offset !== undefined || section !== undefined || outline !== undefined) {
              throw new Error(
                'diffFrom returns a diff, which takes historyId, context and limit, not offset, section or outline.',
              );
            }
            return client.diffPageVersions({
              pageId,
              fromHistoryId: diffFrom,
              toHistoryId: historyId,
              context: context ?? 3,
              maxLines: limit ?? DEFAULT_DIFF_LINES,
            });
          },
          ({ diff, ...header }) => `${toJson(header)}\n\n---\n\n${diff}`,
        );
      }
      return runTextTool(async (client) => {
        if (context !== undefined) {
          throw new Error('context sets the lines kept around each change of a diff, so it needs diffFrom.');
        }
        if (outline && section !== undefined) {
          throw new Error('Pass outline or section, not both.');
        }
        const { markdown, details } =
          historyId === undefined
            ? await readCurrentPage(client, pageId)
            : await readRevision(client, pageId, historyId);
        const totalLines = splitLines(markdown).length;
        if (outline) {
          return toJson({ ...details, totalLines, outline: outlineOf(markdown) });
        }
        const range = section === undefined ? undefined : findSection(outlineOf(markdown), section, totalLines);
        if (range !== undefined && offset !== undefined && (offset < range.line || offset > range.lastLine)) {
          throw new Error(
            `offset ${offset} is outside the section "${range.heading}", lines ${range.line}–${range.lastLine}.`,
          );
        }
        const window = sliceLines(markdown, offset ?? range?.line ?? 1, limit ?? DEFAULT_LINE_LIMIT, range?.lastLine);
        const header = toJson({
          ...details,
          ...(range === undefined
            ? {}
            : { section: { heading: range.heading, firstLine: range.line, lastLine: range.lastLine } }),
          totalLines: window.totalLines,
          nextOffset: window.nextOffset,
        });
        const sameArguments = [historyId === undefined ? '' : 'historyId', range === undefined ? '' : 'section']
          .filter((name) => name !== '')
          .join(' and ');
        const continuation =
          window.nextOffset === null
            ? ''
            : `\n\n[lines ${window.firstLine}–${window.lastLine} of ${window.totalLines}; call get_page with ${sameArguments === '' ? '' : `the same ${sameArguments} and `}offset ${window.nextOffset} for more]`;
        return `${header}\n\n---\n\n${window.body}${continuation}`;
      });
    },
  );

  server.registerTool(
    'list_page_history',
    {
      title: 'List Docmost page history',
      description:
        "Lists a page's saved revisions, newest first and paged by cursor, with each revision's id, title, author, contributors and time; pass an id to get_page to read that revision or to restore_page to put it back.",
      inputSchema: { pageId: pageReferenceSchema, limit: listLimitSchema, cursor: cursorSchema },
      outputSchema: pageHistoryOutput,
      annotations: readOnlyAnnotations,
    },
    ({ pageId, limit, cursor }) =>
      runTool<typeof pageHistoryOutput>(async (client) => {
        const { items, nextCursor } = await client.listPageHistory(pageId, limit ?? 20, cursor);
        return {
          revisions: items.map((revision) => ({
            historyId: revision.id,
            title: revision.title ?? null,
            author: revision.lastUpdatedBy?.name ?? null,
            contributors: (revision.contributors ?? []).flatMap((contributor) =>
              contributor.name ? [contributor.name] : [],
            ),
            createdAt: revision.createdAt,
          })),
          nextCursor,
        };
      }),
  );

  server.registerTool(
    'list_page_links',
    {
      title: 'List Docmost page links',
      description:
        'Lists the pages that link to a page, or the pages it links to, most recently updated first and paged by cursor, for checking what would point at a page before moving or deleting it.',
      inputSchema: {
        pageId: pageReferenceSchema,
        direction: z
          .enum(['incoming', 'outgoing'])
          .describe('incoming lists the pages linking to this page; outgoing lists the pages it links to.'),
        limit: listLimitSchema,
        cursor: cursorSchema,
      },
      outputSchema: linkedPagesOutput,
      annotations: readOnlyAnnotations,
    },
    ({ pageId, direction, limit, cursor }) =>
      runTool<typeof linkedPagesOutput>(async (client) => {
        const { items, nextCursor } = await client.listBacklinks(pageId, direction, limit ?? 20, cursor);
        return { pages: items.map((page) => summarizeLinkedPage(client, page)), nextCursor };
      }),
  );

  server.registerTool(
    'create_page',
    {
      title: 'Create a Docmost page',
      description:
        'Creates a page from Markdown at the root of a space or under a parent page, and returns its id and URL; titles need not be unique, so an existing page with the same title is left alone. beforePageId or afterPageId places it next to that sibling instead of at the end.',
      inputSchema: {
        title: z.string().min(1).describe('Page title.'),
        markdown: z
          .string()
          .describe(
            'Page body in Markdown; do not repeat the title as a leading # heading. @[Full Name] mentions the one member with that name.',
          ),
        spaceId: z.string().optional().describe('Space id from get_workspace; optional when parentPageId is given.'),
        parentPageId: pageReferenceSchema
          .optional()
          .describe('Create the page under this page instead of at the space root.'),
        icon: z.string().optional().describe('Optional emoji shown next to the title.'),
        beforePageId: beforePageSchema,
        afterPageId: afterPageSchema,
      },
      outputSchema: createdPageOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ title, markdown, spaceId, parentPageId, icon, beforePageId, afterPageId }) =>
      runTool<typeof createdPageOutput>(async (client) => {
        const { placementFailed, mentionsFailed, ...page } = await client.createPage({
          title,
          markdown,
          spaceId,
          parentPageId,
          icon,
          beforePageId,
          afterPageId,
        });
        return {
          ...summarizePage(client, page),
          ...(mentionsFailed === undefined ? {} : { mentionsFailed }),
          ...(placementFailed === undefined ? {} : { placementFailed }),
        };
      }),
  );

  server.registerTool(
    'update_page',
    {
      title: 'Update a Docmost page',
      description:
        'Writes Markdown to a page, replacing, appending to or prepending to the whole body or, with heading, only the part under that heading, which can also be deleted, and can rename the page, change its icon, with rows add rows to a table while keeping the rest of the page as it is, or in a call of their own add and remove labels, watch or unwatch the page, or add it to the favorites of this account or remove it. @[Full Name] mentions the one member with that name. A whole-body replace is refused on pages holding content Markdown cannot carry, such as comments or mentions of pages.',
      inputSchema: {
        pageId: pageReferenceSchema,
        markdown: z
          .string()
          .min(1)
          .optional()
          .describe(
            'New Markdown content; omit to change only the title or icon. @[Full Name] mentions the one member with that name. Under a heading it may hold headings, paragraphs, lists, task lists, code blocks, quotes and rules, with bold, italic, strikethrough, code and links.',
          ),
        operation: z
          .enum(['replace', 'append', 'prepend', 'delete'])
          .optional()
          .describe(
            'How markdown is applied; defaults to replace. With heading, replace swaps the content under it, prepend adds right under it, append adds after its subsections, and delete removes the heading with its content. With rows, append, the default there, adds after the last row and prepend right below the header row.',
          ),
        heading: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Apply the operation to this heading's section, down to the next heading of the same or a higher level, merging with anyone editing; text ignoring case and any leading #. With rows, the table is looked for in this section.",
          ),
        rows: z
          .array(z.array(z.string()).min(1))
          .min(1)
          .max(500)
          .optional()
          .describe(
            'Rows to add to a table, instead of markdown, each an array with one inline Markdown string per column, in the table\'s column order; a date is written <time data-type="date" datetime="YYYY-MM-DD"></time>.',
          ),
        table: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            'Which table rows go into, counting from 1 among the top-level tables of the page or of the heading section; needed when there are several.',
          ),
        title: z.string().min(1).optional().describe('New page title.'),
        icon: z.string().optional().describe('New emoji icon.'),
        expectedUpdatedAt: z
          .string()
          .optional()
          .describe('updatedAt from your last get_page; the change is refused if the page changed since.'),
        addLabels: z
          .array(z.string().min(1))
          .min(1)
          .max(25)
          .optional()
          .describe(
            'Label names to add; Docmost lowercases them, turns spaces into hyphens and allows only letters, numbers, -, _ and ~.',
          ),
        removeLabels: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe('Label names to remove; each must already be on the page.'),
        watching: z
          .boolean()
          .optional()
          .describe(
            "True to start this account's notifications for the page, false to stop them, in a call with only pageId.",
          ),
        favorite: z
          .boolean()
          .optional()
          .describe(
            "True to add the page to this account's favorites, false to remove it, in a call with only pageId. Repeating it changes nothing. Needs Docmost 0.80 or newer.",
          ),
      },
      outputSchema: updatedPageOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({
      pageId,
      markdown,
      operation,
      heading,
      rows,
      table,
      title,
      icon,
      expectedUpdatedAt,
      addLabels,
      removeLabels,
      watching,
      favorite,
    }) =>
      runTool<typeof updatedPageOutput>(async (client) => {
        if (watching !== undefined || favorite !== undefined) {
          const others = [
            markdown,
            operation,
            heading,
            rows,
            table,
            title,
            icon,
            expectedUpdatedAt,
            addLabels,
            removeLabels,
          ];
          if ((watching !== undefined && favorite !== undefined) || others.some((value) => value !== undefined)) {
            throw new Error(
              'Set watching or favorite in a separate update_page call with only pageId and that one field. Nothing changed.',
            );
          }
          if (watching !== undefined) {
            const watch = await client.setWatch({ pageId, watching });
            return { id: watch.pageId, watching: watch.watching };
          }
          const saved = await client.updateFavorite({ type: 'page', pageId, favorite: favorite === true });
          return { id: saved.pageId, favorite: saved.favorite };
        }
        if (addLabels !== undefined || removeLabels !== undefined) {
          if (
            [markdown, operation, heading, rows, table, title, icon, expectedUpdatedAt].some(
              (value) => value !== undefined,
            )
          ) {
            throw new Error(
              'Change labels in a separate update_page call with only pageId, addLabels and removeLabels. Nothing changed.',
            );
          }
          return { labels: await client.updatePageLabels({ pageId, add: addLabels, remove: removeLabels }) };
        }
        if (rows !== undefined) {
          if (markdown !== undefined || title !== undefined || icon !== undefined) {
            throw new Error(
              'Add rows in a separate update_page call without markdown, title or icon. Nothing changed.',
            );
          }
          if (operation === 'replace' || operation === 'delete') {
            throw new Error(`rows can only be added, with append or prepend, not ${operation}. Nothing changed.`);
          }
          const { page, ...result } = await client.addTableRows({
            pageId,
            rows,
            table,
            heading,
            position: operation === 'prepend' ? 'start' : 'end',
            expectedUpdatedAt,
          });
          return { ...summarizePage(client, page), ...result };
        }
        if (table !== undefined) {
          throw new Error('table chooses the table that rows go into, so it needs rows. Nothing changed.');
        }
        if (heading === undefined) {
          if (operation === 'delete') {
            throw new Error('delete removes one section, so it needs heading. Nothing changed.');
          }
          if (markdown === undefined && title === undefined && icon === undefined) {
            throw new Error(
              'Provide at least one of markdown, title, icon, addLabels, removeLabels, watching or favorite.',
            );
          }
          const { mentionsFailed, ...updatedPage } = await client.updatePage({
            pageId,
            markdown,
            operation: operation ?? 'replace',
            title,
            icon,
            expectedUpdatedAt,
          });
          return { ...summarizePage(client, updatedPage), ...(mentionsFailed === undefined ? {} : { mentionsFailed }) };
        }
        const sectionOperation = operation ?? 'replace';
        if (sectionOperation === 'delete' && markdown !== undefined) {
          throw new Error('delete takes no markdown. Nothing changed.');
        }
        if (sectionOperation !== 'delete' && markdown === undefined) {
          throw new Error(`${sectionOperation} under a heading needs markdown. Nothing changed.`);
        }
        if (title !== undefined || icon !== undefined) {
          throw new Error('Change the title or icon in a separate update_page call without heading. Nothing changed.');
        }
        const { page, ...result } = await client.editSection({
          pageId,
          heading,
          operation: sectionOperation,
          markdown,
          expectedUpdatedAt,
        });
        return { ...summarizePage(client, page), ...result };
      }),
  );

  server.registerTool(
    'replace_page_text',
    {
      title: 'Replace text in a Docmost page',
      description:
        'Replaces an exact piece of text in a page, changing plain text in the live document so it merges with anyone editing and keeps comments, mentions and formatting, with Docmost saving it within 45 seconds, and rewriting the whole body from Markdown only when the change needs Markdown. The replacement may contain @[Full Name] mentions.',
      inputSchema: {
        pageId: pageReferenceSchema,
        oldText: z
          .string()
          .min(1)
          .describe('Exact text to replace, copied from get_page output; must match once unless replaceAll is set.'),
        newText: z.string().describe('Replacement Markdown; an empty string deletes oldText.'),
        replaceAll: z.boolean().optional().describe('Replace every occurrence of oldText; defaults to false.'),
      },
      outputSchema: replacedTextOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ pageId, oldText, newText, replaceAll }) =>
      runTool<typeof replacedTextOutput>(async (client) => {
        const { page, ...result } = await client.editPage({
          pageId,
          oldText,
          newText,
          replaceAll: replaceAll ?? false,
        });
        return { ...summarizePage(client, page), ...result };
      }),
  );

  server.registerTool(
    'move_page',
    {
      title: 'Move or copy a Docmost page',
      description:
        'Moves a page and its subpages under another page or to the root of a space, including into another space, placing it last among its new siblings, or with beforePageId or afterPageId next to that sibling. With neither parent nor space, those reorder it where it already is. With copy, copies them there without their comments.',
      inputSchema: {
        pageId: pageReferenceSchema,
        parentPageId: pageReferenceSchema
          .optional()
          .describe('Move or copy the page under this page, in whichever space it is.'),
        spaceId: z
          .string()
          .optional()
          .describe(
            "Space id from get_workspace; without parentPageId, moves or copies the page to the end of this space's root pages.",
          ),
        beforePageId: beforePageSchema,
        afterPageId: afterPageSchema,
        copy: z
          .boolean()
          .optional()
          .describe(
            'Copy instead of moving; with no parentPageId or spaceId the copy goes next to the original as "Copy of" its title.',
          ),
      },
      outputSchema: movedPageOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ pageId, parentPageId, spaceId, beforePageId, afterPageId, copy }) =>
      runTool<typeof movedPageOutput>(async (client) => {
        if (copy) {
          const { page, ...result } = await client.duplicatePage({
            pageId,
            parentPageId,
            spaceId,
            beforePageId,
            afterPageId,
          });
          return { ...summarizePage(client, page), ...result };
        }
        if (!parentPageId && !spaceId && beforePageId === undefined && afterPageId === undefined) {
          throw new Error('Provide parentPageId or spaceId.');
        }
        const { placementFailed, ...moved } = await client.movePage({
          pageId,
          parentPageId,
          spaceId,
          beforePageId,
          afterPageId,
        });
        return { ...summarizePage(client, moved), ...(placementFailed === undefined ? {} : { placementFailed }) };
      }),
  );

  server.registerTool(
    'delete_page',
    {
      title: 'Delete a Docmost page',
      description:
        "Moves a page and its subpages to the space's trash, from which they can be restored, and never deletes anything permanently.",
      inputSchema: { pageId: pageReferenceSchema },
      outputSchema: deletedPageOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ pageId }) =>
      runTool<typeof deletedPageOutput>(async (client) => {
        const { page, alreadyInTrash } = await client.deletePage(pageId);
        return {
          ...summarizePage(client, page),
          inTrash: true,
          ...(alreadyInTrash ? { note: 'The page was already in the trash.' } : {}),
        };
      }),
  );

  server.registerTool(
    'restore_page',
    {
      title: 'Restore a Docmost page',
      description:
        "Restores a page and its subpages from the trash to where they were, or to the space root when the old parent is still in the trash, or with historyId puts that saved revision back as the page's body and title, keeping diagrams, mentions and formatting.",
      inputSchema: {
        pageId: pageReferenceSchema,
        historyId: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Revision id from list_page_history to put back; refused while an open editor holds unsaved typing.',
          ),
        expectedUpdatedAt: z
          .string()
          .optional()
          .describe('updatedAt from your last get_page; a revision restore is refused if the page changed since.'),
      },
      outputSchema: restoredPageOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ pageId, historyId, expectedUpdatedAt }) =>
      runTool<typeof restoredPageOutput>(async (client) => {
        if (historyId === undefined) {
          if (expectedUpdatedAt !== undefined) {
            throw new Error('expectedUpdatedAt applies to a revision restore; pass historyId with it.');
          }
          const { page, movedToSpaceRoot } = await client.restorePage(pageId);
          return {
            ...summarizePage(client, page),
            ...(movedToSpaceRoot
              ? { note: 'Restored to the space root because its parent page is still in the trash.' }
              : {}),
          };
        }
        const { page, revision, ...result } = await client.restorePageRevision({
          pageId,
          historyId,
          expectedUpdatedAt,
        });
        return {
          ...summarizePage(client, page),
          restoredFrom: {
            historyId: revision.id,
            createdAt: revision.createdAt,
            author: revision.lastUpdatedBy?.name ?? null,
          },
          ...result,
        };
      }),
  );

  server.registerTool(
    'list_comments',
    {
      title: 'List Docmost comments',
      description:
        'Lists the comment threads on a page with their replies, authors, text and the quoted text each one is attached to.',
      inputSchema: {
        pageId: pageReferenceSchema,
        includeResolved: z.boolean().optional().describe('Include resolved threads too; defaults to false.'),
      },
      outputSchema: commentThreadsOutput,
      annotations: readOnlyAnnotations,
    },
    ({ pageId, includeResolved }) =>
      runTool<typeof commentThreadsOutput>(async (client) => ({
        threads: await client.listComments(pageId, includeResolved ?? false),
      })),
  );

  server.registerTool(
    'create_comment',
    {
      title: 'Create a Docmost comment',
      description:
        "Posts a comment on a page, attached to a quoted piece of text when quote is given, or a reply in a comment's thread when parentCommentId is given, and notifies the people it mentions.",
      inputSchema: {
        pageId: pageReferenceSchema,
        text: commentTextSchema,
        quote: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Exact text to attach the comment to, copied from get_page; must appear once inside one paragraph or heading.',
          ),
        parentCommentId: commentIdSchema
          .optional()
          .describe("Reply in this comment's thread; a reply's id posts under the thread's top comment."),
      },
      outputSchema: createdCommentOutput,
      annotations: commentWriteAnnotations,
    },
    ({ pageId, text, quote, parentCommentId }) =>
      runTool<typeof createdCommentOutput>(async (client) => {
        if (parentCommentId !== undefined) {
          if (quote !== undefined) {
            throw new Error('A reply belongs to its thread, so it takes no quote. Nothing was posted.');
          }
          const { reply, threadId, postedToThread } = await client.replyToComment(pageId, parentCommentId, text);
          return {
            id: reply.id,
            pageId: reply.pageId,
            type: 'reply',
            threadId,
            ...(postedToThread ? { note: `Posted in thread ${threadId}, since replies are one level deep.` } : {}),
          };
        }
        const { comment, ...anchoring } = await client.addComment({ pageId, text, quote });
        return {
          id: comment.id,
          pageId: comment.pageId,
          type: comment.type ?? (quote ? 'inline' : 'page'),
          ...anchoring,
        };
      }),
  );

  server.registerTool(
    'update_comment',
    {
      title: 'Update a Docmost comment',
      description:
        "Replaces the text of one of this account's own comments, or resolves or reopens a thread by its top comment's id, which Docmost before 0.98 allows only with an Enterprise licence.",
      inputSchema: {
        commentId: commentIdSchema,
        text: commentTextSchema.optional(),
        resolved: z.boolean().optional().describe('true resolves the thread and false reopens it.'),
      },
      outputSchema: updatedCommentOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ commentId, text, resolved }) =>
      runTool<typeof updatedCommentOutput>(async (client) => {
        if (text === undefined && resolved === undefined) {
          throw new Error('Provide text or resolved. Nothing changed.');
        }
        if (text !== undefined && resolved !== undefined) {
          throw new Error('Change the text and resolve the thread in separate calls. Nothing changed.');
        }
        return text === undefined
          ? client.resolveComment(commentId, resolved ?? true)
          : client.editComment(commentId, text);
      }),
  );

  server.registerTool(
    'delete_comment',
    {
      title: 'Delete a Docmost comment',
      description:
        'Permanently deletes a comment and removes its highlight from the page, deleting a whole thread only when deleteReplies is set.',
      inputSchema: {
        commentId: commentIdSchema,
        deleteReplies: z
          .boolean()
          .optional()
          .describe(
            "Also delete the comment's replies, which Docmost requires for a thread's top comment; defaults to false.",
          ),
      },
      outputSchema: deletedCommentOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ commentId, deleteReplies }) =>
      runTool<typeof deletedCommentOutput>((client) => client.deleteComment(commentId, deleteReplies ?? false)),
  );

  server.registerTool(
    'upload_attachment',
    {
      title: 'Upload a file to a Docmost page',
      description:
        "Uploads an image or file of up to 50 MB to a page, read from filePath in the server's files folder or given as fileName and base64 content, and returns its URL and a Markdown image or link to place in the page with replace_page_text or update_page.",
      inputSchema: {
        pageId: pageReferenceSchema,
        filePath: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Path to the file in the server's files folder (DOCMOST_FILES_DIR, by default docmost-files in the home directory); a relative path starts at that folder. Omit when passing content.",
          ),
        fileName: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Name for the uploaded file, such as letter.pdf, whose extension sets its type; needed with content.',
          ),
        content: z.string().min(1).optional().describe("The file's bytes as base64, instead of filePath."),
        altText: z
          .string()
          .min(1)
          .optional()
          .describe('Alt text for an image, or link text for another file; defaults to the file name.'),
      },
      outputSchema: uploadedAttachmentOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ pageId, filePath, fileName, content, altText }) =>
      runTool<typeof uploadedAttachmentOutput>((client) => {
        if (filePath !== undefined) {
          if (fileName !== undefined || content !== undefined) {
            throw new Error('Pass either filePath, or fileName with content, not both. Nothing was uploaded.');
          }
          return client.uploadAttachment({ pageId, filePath, altText });
        }
        if (fileName === undefined || content === undefined) {
          throw new Error('Pass filePath, or fileName with content. Nothing was uploaded.');
        }
        return client.uploadAttachment({ pageId, fileName, content, altText });
      }),
  );

  server.registerTool(
    'list_attachments',
    {
      title: 'List Docmost page attachments',
      description:
        "Lists the files and images uploaded to a page, newest first, with each file's id, name, type, size, uploader and URL.",
      inputSchema: { pageId: pageReferenceSchema, limit: listLimitSchema, cursor: cursorSchema },
      outputSchema: attachmentListOutput,
      annotations: readOnlyAnnotations,
    },
    ({ pageId, limit, cursor }) =>
      runTool<typeof attachmentListOutput>((client) => client.listAttachments(pageId, limit ?? 20, cursor)),
  );

  server.registerTool(
    'delete_attachment',
    {
      title: 'Delete a Docmost attachment',
      description:
        'Permanently deletes a file or image uploaded to a page, which needs space admin rights, leaving a broken image or link wherever the page still shows it.',
      inputSchema: { attachmentId: z.string().min(1).describe('Attachment id from list_attachments.') },
      outputSchema: deletedAttachmentOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ attachmentId }) => runTool<typeof deletedAttachmentOutput>((client) => client.deleteAttachment(attachmentId)),
  );

  server.registerTool(
    'export_pages',
    {
      title: 'Export Docmost pages to a file',
      description:
        "Saves a page as a Markdown or HTML file, or as a .zip when it includes subpages or attachments, or every page of a space as a .zip, which needs space admin rights, to a path in the server's files folder and returns the path and size.",
      inputSchema: {
        pageId: pageReferenceSchema.optional().describe('The page to export; give this or spaceId.'),
        spaceId: z.string().min(1).optional().describe('Space id from get_workspace, to export the whole space.'),
        format: exportFormatSchema,
        includeChildren: z
          .boolean()
          .optional()
          .describe("Include a page's subpages, which makes a .zip; defaults to false."),
        includeAttachments: z
          .boolean()
          .optional()
          .describe('Include images and attached files, which makes a .zip; defaults to false.'),
        outputPath: outputPathSchema,
        overwrite: overwriteSchema,
      },
      outputSchema: exportedPagesOutput,
      annotations: exportAnnotations,
    },
    ({ pageId, spaceId, format, includeChildren, includeAttachments, outputPath, overwrite }) =>
      runTool<typeof exportedPagesOutput>(async (client) => {
        if ((pageId === undefined) === (spaceId === undefined)) {
          throw new Error('Give pageId to export a page or spaceId to export a space, not both or neither.');
        }
        if (spaceId !== undefined) {
          if (includeChildren !== undefined) {
            throw new Error('A space export always includes every page; drop includeChildren.');
          }
          return client.exportSpace({ spaceId, format, includeAttachments, outputPath, overwrite });
        }
        return client.exportPage({
          pageId: pageId ?? '',
          format,
          includeChildren,
          includeAttachments,
          outputPath,
          overwrite,
        });
      }),
  );

  server.registerTool(
    'import_pages',
    {
      title: 'Import files as Docmost pages',
      description:
        "Creates pages from a .md or .html file, a .zip, or a folder of them in the server's files folder through Docmost's importer, which nests pages by folder, links pages and uploads images, at the space root or under parentPageId.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            "Path to a .md, .html or .zip file or a folder in the server's files folder (DOCMOST_FILES_DIR, by default docmost-files in the home directory); a relative path starts at that folder.",
          ),
        spaceId: z
          .string()
          .optional()
          .describe('Space id from get_workspace; may be omitted when parentPageId is given.'),
        parentPageId: pageReferenceSchema.optional().describe('Put the imported pages under this page.'),
      },
      outputSchema: importedPagesOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ path, spaceId, parentPageId }) =>
      runTool<typeof importedPagesOutput>((client) => client.importFiles({ path, spaceId, parentPageId })),
  );
  return server;
};

const readOnly = loadReadOnly();
const httpConfig = loadHttpConfig(process.argv.slice(2));
if (httpConfig) {
  await startHttpServer(createServer, httpConfig);
} else {
  await createServer().connect(new StdioServerTransport());
}
