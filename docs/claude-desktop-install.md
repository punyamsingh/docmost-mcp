# Docmost in Claude Desktop

The desktop extension (`docmost-mcp.mcpb`) installs this server in Claude Desktop without editing a config file. Claude can then read, search and (if you allow it) edit your self-hosted Docmost with your own Docmost account. Everything Claude changes shows under your name in the page history.

The extension runs the same server as the npm package. To set it up by hand instead, or for another client, see [Setup](../README.md#setup) in the README.

## Get the extension file

Either build it or download a built one:

- **Build it:** clone this repository and run `./scripts/build-mcpb.sh`. It needs Node.js 22.18 or newer and bash (Git Bash on Windows), and writes `dist/docmost-mcp.mcpb`.
- **Download it:** on GitHub, open the repository's **Actions** tab, pick the latest successful run of the **Desktop extension** workflow and download its `docmost-mcp-mcpb` artifact. You need to be signed in to GitHub. Unzip the download to get `docmost-mcp.mcpb`.

## Install

1. Open Claude Desktop, then double-click `docmost-mcp.mcpb` (or drag it onto the Claude window).
2. Click **Install**.
3. Fill in the **Docmost URL** (the address you open Docmost at, such as `https://docs.example.com`), your Docmost **email** and your **password**. The password is stored in your computer's keychain.
4. Leave **Read-only for Docmost** on unless you want Claude to edit pages.
5. Start a new chat and ask: "List the Docmost spaces."

## Read-only

With **Read-only for Docmost** on, Claude gets only the tools that leave Docmost unchanged: reading, searching, listing and exporting. It cannot create, edit, move or delete anything in Docmost.

Exports are the one thing that still writes: `export_pages` saves a page or a space as a file on your computer, at a path Claude chooses, and replaces an existing file only when asked to overwrite it.

To turn editing on or off: Claude Desktop → Settings → Extensions → Docmost (self-hosted) → **Read-only for Docmost**.

## Problems

- "Docmost login failed": the URL, email or password is wrong or has changed. Update them in the extension settings.
- Your account uses MFA: the extension signs in with an email and password only. Use the config-file setup with `DOCMOST_AUTH_TOKEN` instead, described under [Accounts with MFA](../README.md#accounts-with-mfa).
- New pages do not appear in the Docmost sidebar: reload the page in the browser.
- Anything else: [open an issue](https://github.com/punyamsingh/docmost-mcp/issues) with the error text. Leave out passwords and tokens.

## Maintainers

- Build: `./scripts/build-mcpb.sh`, or the **Desktop extension** workflow artifact. The build stops when `version` in `mcpb/manifest.json` differs from `package.json`, so bump both on each release.
- Keep `skills/docmost/SKILL.md` in step with the tools; `test/skill.test.ts` fails on renamed tools or fields.
