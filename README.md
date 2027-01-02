# Docmost MCP server

[![npm version](https://img.shields.io/npm/v/@punyamsingh/docmost-mcp.svg)](https://www.npmjs.com/package/@punyamsingh/docmost-mcp)
[![npm downloads](https://img.shields.io/npm/dm/@punyamsingh/docmost-mcp.svg)](https://www.npmjs.com/package/@punyamsingh/docmost-mcp)
[![tests](https://github.com/punyamsingh/docmost-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/punyamsingh/docmost-mcp/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/npm/l/@punyamsingh/docmost-mcp.svg)](./LICENSE)
[![punyamsingh/docmost-mcp MCP server](https://glama.ai/mcp/servers/punyamsingh/docmost-mcp/badges/score.svg)](https://glama.ai/mcp/servers/punyamsingh/docmost-mcp)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/punyamsingh/docmost-mcp)

An MCP server for **self-hosted [Docmost](https://docmost.com)**. Read, search, create and edit wiki pages in Markdown from Claude Code, Claude Desktop, Cursor, VS Code or any other MCP client. Works with the free Community Edition: no Enterprise licence and no API key, just a normal Docmost login.

```bash
claude mcp add docmost --scope user \
  -e DOCMOST_URL=https://docs.example.com \
  -e DOCMOST_EMAIL=you@example.com \
  -e DOCMOST_PASSWORD='your-password' \
  -- npx -y @punyamsingh/docmost-mcp
```

That is all Claude Code needs; config for Claude Desktop, Cursor and VS Code is under [Setup](#setup).

Docmost's official MCP server and API keys are part of its paid Enterprise edition. This server needs neither. It logs in with a normal Docmost account and calls the same API the Docmost web app uses. Since Docmost v0.70 that API accepts and returns Markdown, and the server converts it to and from its editor format.

- **Markdown in and out**: pages come back as Markdown and are written from Markdown.
- **Safe edits**: an optional stale-write check stops a replace from overwriting someone else's newer change, and rewrites that would delete comments, page mentions or diagrams are refused. Member mentions written as `@[Full Name]` are kept.
- **Live collaboration**: text edits are made in the live document, the way Docmost's own editor makes them, so they merge with whatever people with the page open are typing.
- **Any page reference**: a page id, slug id or the URL copied from the browser.

## Tools

| Tool | What it does |
|---|---|
| `get_workspace` | Returns the workspace with its member count, the account the server is signed in as with its email and role, and the spaces it can see with their ids and whether this account watches each one; with `spaceId`, returns that one space in place of the list, with its description, visibility, member count, this account's role, whether this account watches it, and its home page |
| `list_members` | Lists the workspace's members with names, emails and roles, optionally filtered by name or email |
| `list_notifications` | Lists this account's notifications, newest first, with how many are still unread, on Docmost 0.70 and newer; `type` selects direct notices, page updates, or both |
| `mark_notifications_read` | Marks notifications read by id, or all of them whether seen or not, and returns the unread count |
| `list_favorites` | Lists this account's favorites, newest first, on Docmost 0.80 and newer; `type` selects pages or spaces, and with `type` set `spaceId` keeps one space. Template favorites are included when Docmost returns them |
| `create_space` | Creates a space with a name and slug; needs a workspace admin |
| `update_space` | Renames a space or changes its slug or description, which needs space admin rights; or, in a call of its own, watches or unwatches the space with `watching`, or adds it to or removes it from this account's favorites with `favorite` |
| `list_pages` | Lists the root pages of a space, or the children of a page, with each page's `updatedAt` on Docmost 0.97 and newer; `depth` nests the tree that many levels |
| `find_pages` | Finds pages by full-text `query`, by `label` (Docmost 0.90 and newer) or in a space's trash with `inTrash`; with none of those, lists recently updated pages; optionally within one space, paged by `cursor` |
| `get_page` | Returns a page as Markdown, 500 lines at a time by default, with its id, space, parent, URL, `updatedAt`, the path of pages above it and, on Docmost 0.90 and newer, its labels; or one heading's `section`; or, with `outline`, only its headings and their line numbers; with `historyId`, reads a saved revision instead; with `diffFrom`, returns a line-by-line unified diff of the Markdown from that revision to the current page, or to the revision in `historyId` |
| `list_page_history` | Lists a page's saved revisions, newest first, with author, contributors and time |
| `list_page_links` | Lists the pages linking to a page, or the pages it links to, on Docmost 0.90 and newer |
| `create_page` | Creates a page from Markdown, at a space root or under a parent page, optionally immediately before or after a sibling |
| `update_page` | Replaces, appends to or prepends to a page body, or with `heading` only that heading's section, which can also be deleted; with `rows`, adds rows to a table in place; can rename the page or change its icon; in a call of their own, adds and removes labels by name |
| `replace_page_text` | Replaces an exact piece of text in a page, in place when it is plain text, leaving the rest of the page as it is |
| `move_page` | Moves a page and its subpages under another page or to a space root, including into another space, optionally immediately before or after a sibling; with `copy`, copies them there without comments, or next to the original when no destination is given. A move into another space that cannot then be placed returns the page with `placementFailed`, since the page is already in that space |
| `delete_page` | Moves a page and its subpages to the space's trash; never deletes permanently |
| `restore_page` | Restores a page and its subpages from the trash, or with `historyId` puts a saved revision back as the page's body and title, diagrams, mentions and formatting included |
| `list_comments` | Lists a page's open comment threads with their replies, or every thread with `includeResolved` |
| `create_comment` | Posts a page comment, an inline comment attached to a `quote` copied from `get_page`, or with `parentCommentId` a reply in that comment's thread |
| `update_comment` | Replaces the text of one of the account's own comments, or resolves or reopens a thread with `resolved`; before Docmost 0.98 resolving needs an Enterprise licence |
| `delete_comment` | Permanently deletes a comment and removes its highlight; a whole thread needs `deleteReplies` |
| `upload_attachment` | Uploads an image or file (up to 50 MB), from a path in the server's files folder or as base64 `content` with a `fileName`, to a page and returns a Markdown image or link to place with `replace_page_text` or `update_page` |
| `list_attachments` | Lists the files and images uploaded to a page, newest first, on Docmost 0.96 and newer |
| `delete_attachment` | Permanently deletes a file from a page; needs space admin rights and Docmost 0.97 or newer |
| `import_pages` | Creates pages from a `.md` or `.html` file, a `.zip`, or a folder in the server's files folder, at the space root or under a parent page |
| `export_pages` | Saves a page as a Markdown or HTML file, or as a `.zip` with its subpages or attachments, or a whole space as a `.zip`, which needs space admin rights, in the server's files folder and returns the path and size |

Every tool that takes a page accepts a page id, a slug id, or the page URL copied from the browser.

`list_favorites` pages with `cursor`. Docmost applies `spaceId` only when `type` is set, so a space filter needs `type` too. `update_page` and `update_space` turn `favorite` true into an add and false into a remove, and either one is safe to repeat. Watching a page needs Docmost 0.70 or newer, and watching a space or keeping favorites needs 0.80. `watching` and `favorite` each take a call of their own, with only the page or space id, so one call makes one change.

Every tool except `get_page` publishes an output schema and returns its result as structured content as well as JSON text. `get_page` returns text only when it reads a page, and with `diffFrom` the diff with its counts as both, because some clients give the model just the structured half, where a page's Markdown would arrive as one escaped JSON string.

`get_workspace` returns at most 1000 spaces and `list_pages` at most 1000 pages; a longer list comes with a note saying it was cut short. `list_pages` with `depth` walks the sidebar one level per request and nests the result, still within that 1000-page cap. The deepest level keeps `hasChildren` and does not include another `children` array.

`beforePageId` and `afterPageId` on `create_page` and `move_page` place a page immediately before or after a sibling, using the same fractional position keys as Docmost's sidebar. Docmost's create endpoint has no position field, so a new page is appended and then moved. Giving both ids requires those two siblings to be next to each other. Placement reads every sibling of the destination, up to 10,000; with more than that it is refused, since the pages next to the sibling could not be checked.

Pass the `updatedAt` from `get_page` as `expectedUpdatedAt` to `update_page`, and the change is refused if someone changed the page in the meantime. `replace_page_text` reads the current body itself, so it applies on top of other people's changes as long as the text still matches exactly once.

When `oldText` and `newText` are plain text and each match sits inside one paragraph, heading or code block, `replace_page_text` changes just that text in the page's live document, over Docmost's collaboration websocket, the same connection Docmost's editor uses. The change merges with what anyone with the page open is typing, and comments, mentions, colours and everything else on the page are kept. The new text takes the formatting of the text it replaces, as typing over a selection does in the editor. Docmost saves the change within 45 seconds, so the result's `updatedAt` is `null`; `editedInPlace` and `liveMerge` say which way the edit went. If the websocket can't be reached within 10 seconds, the edit is written to the saved page instead and `liveMergeSkipped` says why.

Otherwise, for example when the new text has Markdown formatting or the match crosses a line break or a mention, the edit rewrites the whole body from Markdown, as an `update_page` replace does. Content that Markdown cannot carry would be deleted, so the server refuses such a rewrite on any page that holds it: mentions of pages, comments, highlights, coloured or underlined text, drawio and excalidraw diagrams, embeds, attachments, merged table cells, and any block type it does not recognise. A member mention is carried: `get_page` shows it as `@[Full Name]`, and writing that back keeps the mention. Append and prepend only add blocks, so they still work on those pages.

A whole-body rewrite can't be merged, so it is refused while someone with the page open has typing that Docmost hasn't saved yet; retry a minute later. Append and prepend are merged by Docmost, so they always go through.

`restore_page` with a `historyId` undoes changes by putting a revision from `list_page_history` back, the way Docmost's own Restore button does. It sends the revision in Docmost's editor format rather than Markdown, so nothing is lost, and takes `expectedUpdatedAt` like a replace. Like a rewrite, it is refused while someone has unsaved typing open, and on a page in the trash. Comments added since the revision keep their thread but lose their highlight in the text; the result's `commentHighlightsRemoved` says how many.

### Exports and imports

`upload_attachment`, `import_pages` and `export_pages` read and write in one folder on the machine running the server: `DOCMOST_FILES_DIR`, or `docmost-files` in the home directory when that is unset. A relative path starts at that folder. A path outside it is refused, and so are names that start with a dot, links that lead out of the folder, and the server's own files. Text on a wiki page can steer a model, so the folder is the limit of what a misled call can read or replace. Over HTTP the folder is on the server, not on the client's machine, and paths are refused until `DOCMOST_FILES_DIR` is set there; `upload_attachment` still takes base64 `content`.

An export given an existing folder saves under Docmost's file name, and refuses to replace a file unless `overwrite: true`. `import_pages` uses Docmost's own importer, which turns relative links into page links and uploads the images they point to; a folder is zipped first, and each subfolder becomes a page holding its files' pages. A single file must be under 30 MB and a `.zip` or folder under 200 MB, and `.docx` and `.pdf` need Docmost Enterprise. The server waits up to 2 minutes for a `.zip` or folder import, or `DOCMOST_IMPORT_WAIT_SECONDS`, then returns the import's task id if it is still running. With `parentPageId` the new pages are moved under that page; if the move fails they stay at the space root and the result says `moved: false` and why.

### Sections

`update_page` with a `heading` finds that heading by its text, ignoring case and any leading `#`, and works on everything below it down to the next heading of the same or a higher level, subsections included. `replace` keeps the heading and swaps what is under it, `prepend` adds content right under the heading, `append` adds it after the last subsection, and `delete` removes the heading too. A heading that appears twice is refused, as the section would be ambiguous.

The change is made in the page's live document, like `replace_page_text`, so it merges with what people with the page open are typing, and diagrams, mentions and comments outside the section are kept. When the websocket can't be reached, the saved page's editor content is changed instead. The new content is Markdown with headings, paragraphs, bullet, numbered and task lists, code blocks, quotes, horizontal rules, bold, italic, strikethrough, inline code, links and dates written as `<time data-type="date" datetime="YYYY-MM-DD"></time>`; tables, images, callouts and other HTML are refused, so use `replace_page_text`, `update_page` with `rows`, or `update_page` without `heading`, for those. A link is made only for an `http`, `https`, `mailto` or `tel` address or for a path; a link with any other scheme, such as `javascript:`, stays the text that was written. Quotes and lists nest up to 100 levels, and so do links and emphasis; deeper markers stay text. Replacing or deleting a section is refused when that part holds content Markdown cannot carry, such as a diagram, a footnote, tabs or a synced block, so the edit cannot remove it. Append and prepend only add blocks, so they still work there. Comments whose highlighted text is replaced or deleted keep their thread but lose the highlight, and the result's `commentHighlightsRemoved` says how many.

### Table rows

`update_page` with `rows` adds rows to an existing table without rewriting the page, so it works on pages that hold dates, mentions, comments or diagrams, where a whole-body replace is refused. Each row is an array with one cell per column, in the table's column order; cells take the same inline Markdown as sections, dates and `@[Full Name]` mentions included. Rows go after the last row, or with `operation: "prepend"` right below the header row; `replace` and `delete` are refused, and so are `markdown`, `title` and `icon` in the same call. When the page, or the `heading` section given, holds several top-level tables, `table` picks one, counting from 1. A row with the wrong number of cells, and a table with merged cells, are refused. Like section edits, the rows go into the live document and fall back to the saved page when the websocket can't be reached.

### Comments

Comment text is plain text: blank lines start new paragraphs, and `@[Full Name]` mentions the one member with that name, which notifies them. The same `@[Full Name]` in a page body, on `create_page`, `update_page` and a Markdown `replace_page_text`, mentions that member too. A name that matches no member, or several, refuses the call before anything is written. An email address, a bare `@name`, `@[text]` inside code, and an `@` before a link, as in `@[handle](https://example.com/handle)`, stay ordinary text; so does `\@[text]`, with a backslash before the `@`. A comment has no code, so there the backslash is the one way to write `@[` as text, and it is left out of what is posted. A body that mentions someone is sent to Docmost as editor JSON built by the section parser below, unless it holds Markdown only Docmost's own parser reads, such as a table, an image, a callout or math. Then the mention is made in a second step, through the page's live document, and after an `append` or `prepend` through it alone: where the live document cannot be opened, such an append is refused before anything is written, because the other way to make the mention is to write the whole page again, over what others have changed since. `get_page` renders a member mention as `@[Full Name]`, so reading a page and writing the body back keeps it. A page mention in a saved revision is a link to `/p/<slugId>`. Writing that link back does not recreate the mention, so a whole-body replace is still refused while the page holds one.

When a body or a section is rewritten, a name that the replaced text already mentions keeps the account that mention points to and is not looked up again, so a member who was renamed since is not swapped for someone who carries the name now. A rewrite is refused when the replaced text mentions two different members under one name, or when it adds a mention under a name whose stored account is not the member now called that.

A body that mentions someone and also holds Markdown only Docmost's parser reads (a table, image, callout, math, inline HTML, a footnote, a bare link or a link with a title) is saved as Markdown with a placeholder for each mention, and the placeholders are turned into mentions in a second step. If that step fails, the tool returns the saved page with `mentionsFailed` instead of an error. The text is on the page by then, so repeating the call would write it twice; read the page and rewrite its body instead.

An inline comment's `quote` must appear exactly once inside one paragraph or heading, without crossing a mention or sitting in a code block or on text that already has a comment. The server finds it in the page's live document and sends its position with the comment, and Docmost adds the highlight, as it does in its own editor. The server then waits up to 5 seconds for the highlight; if it doesn't appear, the comment still exists and the result says `anchored: false`.

Docmost threads are one level deep, so a reply to a reply is posted in the same thread, and only a thread's top comment can be resolved. Docmost 0.98 and newer let any member resolve threads; older releases keep it for Enterprise licences, and without one the call is refused and nothing changes. Docmost 0.95 leaves an inline thread's highlight looking open after a resolve, so the server updates it through the live document; `highlightUpdated` says whether it could. Deletes are permanent and take a comment's replies with them, so deleting a thread's top comment needs `deleteReplies: true`. Docmost's API leaves a deleted comment's highlight on the page, so the server removes it through the live document; if it can't, for an account that can only comment, the result says `highlightRemoved: false`.

## Upgrading from 2.x

Version 3 keeps every tool and every argument of 2.2. These defaults changed:

- **File tools work in one folder.** `upload_attachment`, `import_pages` and `export_pages` read and write only inside `DOCMOST_FILES_DIR`, which is `docmost-files` in the home directory unless set. Over HTTP they take no path until it is set, and `upload_attachment` still takes base64 `content`. A path outside the folder is refused.
- **HTTP always needs a token.** `--http` does not start without `DOCMOST_MCP_TOKEN` of at least 16 characters, on `127.0.0.1` too, and a request from another web origin is refused.
- **`.env` is read only in a clone.** The npm package, the Docker image and the desktop extension take their settings from the environment.
- **Redirects are not followed.** `DOCMOST_URL` has to be the address that serves Docmost, with `https://` when Docmost redirects `http://` to it.
- **`@[Full Name]` in a page body is a mention.** A name that matches no member refuses the write; write `\@[text]` or use code for the text itself. `get_page` prints a member mention as `@[Full Name]`, where 2.2 printed `@Full Name`, and a page that holds member mentions can now be rewritten.
- **Links go to `http`, `https`, `mailto` and `tel` addresses or to paths.** A link with another scheme is written as its text.
- **`export_pages` is marked as destructive**, since it can overwrite a file, so a client may ask before it runs.
- **The Docker image runs as the `node` user**, so a mounted folder has to be writable by it.

## Requirements

- Node.js 22.18 or newer
- Docmost v0.70 or newer
- A Docmost account. Edits are attributed to this account in page history, so each person should use their own. An account with MFA signs in with a session token instead of a password, as described below.

## Setup

There is nothing to clone. Register the server with your MCP client and pass your Docmost login as environment variables. `npx` downloads and runs it.

### Claude Code: all projects

```bash
claude mcp add docmost --scope user \
  -e DOCMOST_URL=https://docs.example.com \
  -e DOCMOST_EMAIL=you@example.com \
  -e DOCMOST_PASSWORD='your-password' \
  -- npx -y @punyamsingh/docmost-mcp
```

### Claude Desktop, Cursor and other clients

Add the following to the client's MCP config (`claude_desktop_config.json`, `~/.cursor/mcp.json`, …):

```json
{
  "mcpServers": {
    "docmost": {
      "command": "npx",
      "args": ["-y", "@punyamsingh/docmost-mcp"],
      "env": {
        "DOCMOST_URL": "https://docs.example.com",
        "DOCMOST_EMAIL": "you@example.com",
        "DOCMOST_PASSWORD": "your-password"
      }
    }
  }
}
```

Claude Desktop can also install the server as a desktop extension (`.mcpb`), which asks for the Docmost address and login in a settings form instead of a config file: see [docs/claude-desktop-install.md](docs/claude-desktop-install.md).

### VS Code

Add the following to `.vscode/mcp.json` in a workspace, or to your user MCP config:

```json
{
  "servers": {
    "docmost": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@punyamsingh/docmost-mcp"],
      "env": {
        "DOCMOST_URL": "https://docs.example.com",
        "DOCMOST_EMAIL": "you@example.com",
        "DOCMOST_PASSWORD": "your-password"
      }
    }
  }
}
```

To run the latest code on GitHub instead of the npm release, replace `@punyamsingh/docmost-mcp` with `github:punyamsingh/docmost-mcp`. The first start is slower because it builds from source.

The client stores these values in its own config file in plain text, the same as a `.env` file would, so use a config file only you can read.

After the first login the session token is cached in `~/.cache/docmost-mcp/` (or `$XDG_CACHE_HOME/docmost-mcp/`), with file mode `600` in a folder with mode `700`. The token is plain text, like the password in the client config, and a cache folder that another account owns is not used. Restarting the client therefore does not open a new Docmost session each time. A new login happens automatically when the token expires or is revoked.

### Accounts with MFA

The server can't complete a second factor, so an account with MFA signs in with a browser session instead. Sign in to Docmost in a browser, copy the value of its `authToken` cookie (in the browser's developer tools, under the site's cookies), and set `DOCMOST_AUTH_TOKEN` to it in place of `DOCMOST_EMAIL` and `DOCMOST_PASSWORD`; when an email and password are set too, they are used and the token is ignored. Treat the token like a password. It stops working when the session expires or you sign out, and the server then asks for a fresh one rather than logging in again.

### From a clone

```bash
git clone https://github.com/punyamsingh/docmost-mcp.git
cd docmost-mcp
npm install          # also builds into build/
cp .env.example .env # then fill in DOCMOST_URL, DOCMOST_EMAIL, DOCMOST_PASSWORD
claude mcp add docmost --scope user -- node "$PWD/build/index.js"
```

`.env` is git-ignored, and only a clone reads it: the npm package, the Docker image and the desktop extension take their settings from the environment alone. Variables set in the client's config take precedence over the file.

The server reaches Docmost's collaboration websocket at `DOCMOST_URL` + `/collab`. If your Docmost serves it elsewhere (its `COLLAB_URL` setting), set `DOCMOST_COLLAB_URL` to that address.

`npm test` builds the server and runs the test suite against a fake Docmost, so it needs no Docmost instance.

### Over HTTP

The server speaks stdio by default. To serve [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http) instead, start it with `--http` or set `DOCMOST_MCP_PORT`:

```bash
export DOCMOST_MCP_TOKEN="$(openssl rand -hex 32)"
DOCMOST_URL=https://docs.example.com DOCMOST_EMAIL=you@example.com DOCMOST_PASSWORD='your-password' \
  npx -y @punyamsingh/docmost-mcp --http --port 3000
```

Clients connect to `http://127.0.0.1:3000/mcp` and send the token, for example `claude mcp add --transport http docmost http://127.0.0.1:3000/mcp --header "Authorization: Bearer $DOCMOST_MCP_TOKEN"`.

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--port` | `DOCMOST_MCP_PORT` | `3000` |
| `--host` | `DOCMOST_MCP_HOST` | `127.0.0.1` |
| | `DOCMOST_MCP_TOKEN` | required |

The server still logs in to Docmost with its own `DOCMOST_*` variables, so every client that reaches it acts as that one account. The server does not start over HTTP without `DOCMOST_MCP_TOKEN`, a secret of at least 16 characters, and each request must send it as `Authorization: Bearer <token>`. That holds on a loopback address too, since every program and account on the machine can reach a loopback port. A request that a web page sends from another origin is refused. The server serves plain HTTP, so put it behind a TLS proxy before exposing it to a network.

### Read-only mode

Set `DOCMOST_READ_ONLY=true` to offer only the tools that leave Docmost unchanged: reading, searching, listing and exporting. The tools that write are not listed at all, so the model never sees them. `export_pages` stays, and saves only into the files folder described under [Exports and imports](#exports-and-imports).

## Limitations

- No tools for permissions.
- A page can be placed between the same two siblings a few dozen times in a row. Docmost keeps each page's place as a key of at most 12 characters, and every page put into one gap needs a longer key, so after that the placement is refused and nothing changes; put the page at the end, or move one of the two neighbours first.
- Mentions in pages and comments are looked up through Docmost's people search, 100 people at a time; when 100 or more people match a name, uniqueness can't be confirmed and the mention is refused. Whether Docmost notifies the member about a page-body mention written this way needs a check on a live 0.97 or 0.98 server: the mention is a real editor node with `creatorId` set, and Docmost queues that notification when it saves the collaborative document, only for someone who was not already mentioned and is not the author.
- `delete_comment` checks a thread for replies just before deleting it. A reply posted in the moment between that check and the delete is deleted with the thread, because Docmost's delete can't be made conditional.
- The HTTP transport is stateless: it keeps no MCP sessions, so it sends no server-initiated notifications and serves no `GET` stream.
- A diff looks for at most 2,000 changed lines between two revisions. Past that, the lines matched so far are kept and the rest of both revisions is shown as removed then added, so such a diff is correct but longer than it has to be. Page text is not trusted, and an unbounded comparison of two large revisions could use hundreds of megabytes.
- A `find_pages` search offers a `nextCursor` only when a full page of results came back. Docmost drops pages the account can't open after counting, so a short page can still have more results after it.
- Docmost returns revisions only as editor JSON, so `get_page` converts them to Markdown itself when reading one. Footnotes become `[^n]` definitions, tabs become `####` headings, link previews become links, a pages-by-label block becomes its heading, and a recently-updated block becomes `[recently updated pages]`. A synced block's source is rendered in place, and a reference to one elsewhere is `[synced block from page <id>]` rather than the source body. Diagrams and other embeds come back as a link or are left out. `get_page` with `diffFrom` diffs those Markdown renderings, so a change Markdown cannot show, such as colour or a comment highlight, may not appear. The current page body still comes from Docmost's own Markdown export.
- The server does not follow redirects, so a login is never sent on to another address. `DOCMOST_URL` has to be the address that serves Docmost, with `https://` when Docmost redirects `http://` to it.
- Accounts with MFA need `DOCMOST_AUTH_TOKEN`, which has to be copied again from a browser whenever the session expires.
- When the collaboration websocket can't be reached, `replace_page_text` falls back to writing the saved page. Docmost saves what people type 10 to 45 seconds after they type it, so in that case text typed in that window by someone with the page open can be lost.
- Docmost's import task doesn't record the pages it created, so `import_pages` takes the space's new root pages as the import's. A root page someone else creates in that space during the import is reported, and moved under `parentPageId`, with it.
- Before a whole-body rewrite the server compares the live text with the saved text, not formatting, so bold or colour added in the last 45 seconds without typing can still be lost by a rewrite.

## License

MIT
