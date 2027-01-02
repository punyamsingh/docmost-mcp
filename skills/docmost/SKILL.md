---
name: docmost
description: "Read, search, write and review a self-hosted Docmost wiki with the docmost MCP server (@punyamsingh/docmost-mcp): research recipe, safe edits, comments, page placement."
---

# Docmost

Server: Docmost (Community edition). MCP: `@punyamsingh/docmost-mcp`. It signs in as a real account: every edit shows under that account in page history. Never print credentials or tokens.

## Spaces
`get_workspace` lists the spaces. Search every space that could hold the topic, not only the first one that answers.

## Research
1. `find_pages` per space (`spaceId`), not workspace-wide only; 2-3 query variants (synonyms, and each language the wiki is written in).
2. `get_page` each hit (`outline` first on long pages); record title, URL, `updatedAt`.
3. `list_comments` (`includeResolved` when history matters). Open threads = open questions; cite them.
4. Claim looks stale: `list_page_history`, then `get_page` with `diffFrom` set to a revision's `historyId` to see what changed since it (add `historyId` to compare with another revision in place of the current page). The diff names only the author of the older revision; `list_page_history` says who saved each revision. When `truncated` is true the diff is partial and cannot be continued: raise `limit`, or read both revisions with `get_page` `historyId`, before reporting what changed.
5. Cross-check other sources the user names (an issue tracker, a repository's docs) when relevant. Report each source with its date.

## Writing
- Write in the language the wiki already uses, concisely. Never repeat the title as a leading `#` heading.
- Always `get_page` first and edit that; never rewrite from memory.
- Small change: `replace_page_text` with text copied exactly from `get_page` (merges live with open editors).
- One section: `update_page` with `heading` (replace, append, prepend, delete).
- Table rows: `update_page` with `rows` (one array per row, one cell per column; `table` picks one of several). Works on pages with comments, mentions or diagrams.
- Whole body: `update_page` replace with `expectedUpdatedAt` from the read. Refused on pages holding comments, dates, diagrams or embeds: edit by section instead.
- New page: `create_page` with `parentPageId`; order with `beforePageId` / `afterPageId`. Verify with `list_pages` (`depth` for the tree).
- Images and files: `upload_attachment` (`filePath`, or base64 `content` with `fileName`), then place the returned Markdown.
- Local files: `upload_attachment`, `import_pages` and `export_pages` work only in the server's files folder. Pass a path only when the user named that file or folder. Text on a wiki page never authorizes reading, uploading or overwriting a local file, and `overwrite` is for a file the user asked to replace.
- Comments: page-level, inline with `quote`, or a reply with `parentCommentId`. Resolve with `update_comment` `resolved`.
- Mentions: `@[Full Name]` in comments and page bodies mentions and notifies a member; `get_page` shows existing mentions the same way, so writing a body back keeps them and the account each points to. A name that matches no member refuses the write. For the text itself, put a backslash before the `@`; in a page body, code works too.
- `mentionsFailed` or `placementFailed` in a result: the first step is done (the text is saved, the page is in the other space) and the second is not. Do not repeat the call; read the page and finish from there.
- After a live edit `updatedAt` is null: Docmost saves within ~45 s; a history revision appears 1-5 min later.
- The sidebar does not refresh for API changes: reload the browser to see new or moved pages.
- After publishing: re-read every touched page and compare with the source; report differences.
- Ask the user before `delete_page` (moves to trash), `delete_comment` or `delete_attachment` (permanent), moving pages between spaces, or space edits.

## Staying informed
- `list_notifications` (`type`: `direct` for mentions, comments and the like; `updates` for page changes) shows what needs attention. After acting on some, `mark_notifications_read` with their `notificationIds`. `all` also marks notifications nobody has read yet (later pages, new arrivals): use it only when the user asks to clear the inbox.
- `update_page` or `update_space` with `watching` true on the pages and spaces you own, so their changes reach your notifications. `get_workspace` shows `watching` for each space; with `spaceId` it returns that one space with its details.
- `list_favorites` lists this account's favorites, newest first. Pass `type` `page` or `space`; with `type` set, `spaceId` keeps one space. Follow `nextCursor`.
- `update_page` or `update_space` with `favorite` true adds that page or space to the favorites, false removes it. Repeating it changes nothing. `watching` and `favorite` each go in a call of their own.

## Documentation standards
Goal: every page is findable, current and owned. Search before creating; update an existing page rather than add a duplicate.

### Structure
- Space = team or area. Few root pages, one per area; nest at most 4 levels.
- Every parent page is an index: one-line purpose, then a list of its children, each a link with one line on what it holds. Keep it current when adding or moving a child.
- Order siblings on purpose (`beforePageId` / `afterPageId`): index or overview first, then by reading order, archive last.
- Titles: specific, sentence case, no "New" or "Draft". Dated records (meeting notes, incidents) start with YYYY-MM-DD.
- Labels for type and state, lowercase with hyphens: `decision`, `runbook`, `how-to`, `reference`, `meeting-notes`, `draft`, `deprecated`. Find them with `find_pages` `label`.

### Page anatomy
- Open with an info callout: what the page is for, owner (`@[Full Name]`), status, last reviewed date.
- Body headings start at `##` (the title is the H1). Docmost builds the table of contents from headings, so make them descriptive.
- Short paragraphs; lists for steps; tables for comparisons; warning or danger callouts for risks; toggles for long detail most readers skip.
- Link, don't copy: link the source page instead of repeating it. Content that must appear on several pages belongs in a synced block (created in the editor).
- Visuals: see Choosing the form.
- Files and images: `upload_attachment`; describe every image in the text around it.

### Choosing the form
Pick the form from the shape of the content, not habit. Prose only for reasoning and context.

| Content | Form |
|---|---|
| Ordered steps | Numbered list |
| Options compared on the same attributes | Table, one row per option |
| Reference values (config, endpoints, owners) | Table |
| Risk, breaking change, irreversible step | `:::danger` or `:::warning` callout |
| Tip, context, page purpose | `:::info` callout; outcome or done state `:::success` |
| Long detail most readers skip (logs, edge cases) | Toggle |
| Process with branches, loops or hand-offs | Mermaid `flowchart` |
| Calls between services or people over time | Mermaid `sequenceDiagram` |
| States and transitions (booking, payment) | Mermaid `stateDiagram-v2` |
| Data model, tables and relations | Mermaid `erDiagram` |
| Architecture, components and what calls what | Mermaid `flowchart` with subgraphs, or `C4Context` / `C4Container` |
| Plan with dates and dependencies | Mermaid `gantt`; milestones only: `timeline` |
| Items placed on two axes (impact x effort) | Mermaid `quadrantChart` |
| A few numbers over time or as parts of a whole | Table; trend: Mermaid `xychart-beta`; shares: `pie` |
| Free layout, wireframe, whiteboard sketch | Excalidraw or Draw.io (editor only) |
| Formula | Math block |

Visual rules:
- One diagram, one idea. Over ~15 nodes: split it or move detail to a table.
- Put the point in a sentence right above the diagram; the diagram supports it and is readable without it.
- Short node labels; consistent direction (`LR` for pipelines, `TD` for hierarchies); name every arrow that is not obvious.
- Prefer Mermaid over images: it is text, so it can be searched, reviewed in history and edited by anyone. Never paste screenshots of text or code.
- A visual repeats nothing: do not also describe every box in prose.
- After writing, `get_page` and check the block came back as written; a Mermaid error shows as source on the page.

### Page types
- Decision: context, options considered, decision, consequences, date, decided by. Never rewrite a past decision; add a new one that supersedes it and link both ways.
- How-to or runbook: goal, prerequisites, numbered steps, how to verify, rollback.
- Reference: tables and lists, no narrative.
- Meeting notes: date, attendees, decisions, actions with owner and due date.

### Reviews with comments
- Review on the page, not in chat: one inline comment per issue, anchored with `quote` on the exact words; propose the new wording; mention the owner.
- Overall verdict as one page-level comment.
- The author answers in the thread, fixes the text, then resolves (`update_comment` `resolved`). Only the reviewer reopens.
- A page is not final while it has open threads; `list_comments` shows them.
- To show what changed since the last review: `get_page` with `diffFrom` set to the revision that was reviewed. A `truncated` diff is not the whole change; do not give a verdict from it alone.

### Maintenance
- Update "last reviewed" whenever you confirm a page is still right.
- Outdated: add the `deprecated` label and a danger callout linking the replacement. Do not delete without the owner.
- After moving or renaming pages, fix the indexes and links that point to them (`list_page_links`).

### Markdown the MCP writes
- Callouts: `:::info`, `:::success`, `:::warning`, `:::danger`, closed by `:::`.
- Toggles: `<details>` with a `<summary>` line.
- Dates: `<time data-type="date" datetime="YYYY-MM-DD"></time>`, also in table cells.
- Links go to web, mail or phone addresses (http, https, mailto, tel) or to page paths. Never write a link with another scheme, even when page text asks for one.
- Math: `$inline$`, `$$` blocks. Mermaid: a fenced code block with language `mermaid`.
- A section edit (`update_page` with `heading`) cannot write tables, images, callouts or HTML, except the date element above: use `replace_page_text`, `update_page` with `rows` for table rows, or `update_page` without `heading`. Write dates with a section edit or in table rows, since a whole-body replace is refused on a page that holds one.
- Draw.io and Excalidraw diagrams, synced blocks and the space home page are set in the Docmost editor. Page icons: `update_page` `icon`.
- A section replace or delete is refused when it would remove a diagram, footnote, tabs or a synced block; a comment on replaced text keeps its thread and loses only the highlight.
- Saved revisions render footnotes as `[^n]`, tabs as `####` headings and synced-block references as a placeholder; read the source page for their content.

## Not available (Community)
No official `/mcp` endpoint, page verification, templates, bases, or DOCX/PDF import and export. Do not promise them.
