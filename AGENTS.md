<!-- agents-md-profile: minimal -->
# docmost-mcp

TypeScript MCP server for a self-hosted Docmost wiki. Requires Node >= 22.18.0. This repository is punyamsingh/docmost-mcp, published on npm as @punyamsingh/docmost-mcp. Tools, limits, and environment variables: [README.md](README.md). How an agent should use the wiki: [skills/docmost/SKILL.md](skills/docmost/SKILL.md).

## Dev Setup

- Node >= 22.18.0 (`package.json` engines). CI tests Node 22 and 24.
- `npm install` installs and builds (`prepare` runs the build).
- `npm start` serves stdio. `--http` or `DOCMOST_MCP_PORT` serves Streamable HTTP.
- Copy `.env.example` to `.env` for a local login. Only a clone reads it. MCP client variables override the file. Keep secrets out of git.

## Build

- `npm run build` runs `tsc` on `src/` and makes the CLI entry executable.
- `npm run lint` runs ESLint. `src/` is type-checked; `test/` uses the recommended rules.
- `npm run format:check` checks Prettier (single quotes, print width 120). `npm run format` writes. Markdown files are excluded.

## Testing

- `npm test` builds, typechecks `test/` with `tsc -p test`, then runs node:test on the `test/` suite. Node strips types and runs the `.ts` files; the `tsc` step does not emit.
- The harness is `test/fake-docmost.ts` (HTTP and collaboration). It does not call a live Docmost. The fake loads the built client, so use `npm test` rather than invoking the runner alone.
- `test/security.test.ts` holds one test per hardening rule: the HTTP token and origin checks, the files folder, redirects, the session file and `.env`. A change to one of those rules changes its test in the same commit.
- `test/skill.test.ts` fails if `skills/docmost/SKILL.md` names a tool or field that `src/index.ts` does not serve. Update the skill in the same change as a rename.

## Code Style

- ESM, strict TypeScript, and `noUncheckedIndexedAccess`. Imports in `src/` use a `.js` extension. Imports in `test/` use `.ts`.
- Parse Docmost payloads with Zod in `src/docmost.ts`. Register tools only in `src/index.ts`.
- A path from a tool argument goes through `localPath` in `src/docmost.ts`, which keeps it inside `DOCMOST_FILES_DIR`. Do not read or write a caller's path any other way.
- Send every Docmost request through `request` in `src/docmost.ts`, which refuses redirects.
- Stdout is the MCP transport. `src/index.ts` assigns `console.log` to `console.error`. Write diagnostics to stderr.
- Put agent approval rules in `skills/docmost/SKILL.md` or the client config. Leave them out of the server.
- Pull request titles match `type: lowercase description` with no trailing period. Types: feat, fix, perf, refactor, docs, test, ci, build, chore, revert. A scope is optional, as in `docs(agents): add agents file`.

## Layout

- `src/docmost.ts` is the HTTP client and Markdown/editor conversion. `src/collab.ts` applies live Yjs edits. `src/diff.ts` diffs revisions. `src/http.ts` serves Streamable HTTP. `src/config.ts` reads env, `.env`, and the session cache. `src/position.ts` computes sidebar order.
- Desktop bundle: `mcpb/` and `scripts/build-mcpb.sh`. Claude Desktop install guide: `docs/claude-desktop-install.md`.
- `.github/workflows/publish.yml` releases @punyamsingh/docmost-mcp to npm and the MCP Registry on a push to `main` with a new `package.json` version. Keep `version` the same in `package.json`, `server.json` and `mcpb/manifest.json`.
