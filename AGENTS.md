<!-- agents-md-profile: minimal -->
# docmost-mcp

TypeScript MCP server for a self-hosted Docmost wiki. Requires Node >= 22.18.0. This tree is CodigoDidatico/docmost-mcp, a public fork of punyamsingh/docmost-mcp. It is published as @punyamsingh/docmost-mcp. Tools, limits, and environment variables: [README.md](README.md). How an agent should use the wiki: [skills/docmost/SKILL.md](skills/docmost/SKILL.md).

## Dev Setup

- Node >= 22.18.0 (`package.json` engines). CI tests Node 22 and 24.
- `npm install` installs and builds (`prepare` runs the build).
- `npm start` serves stdio. `--http` or `DOCMOST_MCP_PORT` serves Streamable HTTP.
- Copy `.env.example` to `.env` for a local login. MCP client variables override the file. Keep secrets out of git.

## Build

- `npm run build` runs `tsc` on `src/` and makes the CLI entry executable.
- `npm run lint` runs ESLint. `src/` is type-checked; `test/` uses the recommended rules.
- `npm run format:check` checks Prettier (single quotes, print width 120). `npm run format` writes. Markdown files are excluded.

## Testing

- `npm test` builds, typechecks `test/` with `tsc -p test`, then runs node:test on the `test/` suite. Node strips types and runs the `.ts` files; the `tsc` step does not emit.
- The harness is `test/fake-docmost.ts` (HTTP and collaboration). It does not call a live Docmost. The fake loads the built client, so use `npm test` rather than invoking the runner alone.
- `test/skill.test.ts` fails if `skills/docmost/SKILL.md` names a tool or field that `src/index.ts` does not serve. Update the skill in the same change as a rename.

## Code Style

- ESM, strict TypeScript, and `noUncheckedIndexedAccess`. Imports in `src/` use a `.js` extension. Imports in `test/` use `.ts`.
- Parse Docmost payloads with Zod in `src/docmost.ts`. Register tools only in `src/index.ts`.
- Stdout is the MCP transport. `src/index.ts` assigns `console.log` to `console.error`. Write diagnostics to stderr.
- Pull request titles match `type: lowercase description` with no trailing period. Types: feat, fix, perf, refactor, docs, test, ci, build, chore, revert. A scope is optional, as in `docs(agents): add agents file`.

## Layout

- `src/docmost.ts` is the HTTP client and Markdown/editor conversion. `src/collab.ts` applies live Yjs edits. `src/diff.ts` diffs revisions. `src/http.ts` serves Streamable HTTP. `src/config.ts` reads env, `.env`, and the session cache. `src/position.ts` computes sidebar order.
- Desktop bundle: `mcpb/` and `scripts/build-mcpb.sh`. Opraite install note: `docs/opraite-install.md`.

## Fork

- Keep diffs easy to rebase onto upstream. A pull request to punyamsingh/docmost-mcp needs an explicit maintainer request.
- Put agent approval rules in `skills/docmost/SKILL.md` or the client config. Leave them out of the server.
- `.github/workflows/publish.yml` releases @punyamsingh/docmost-mcp. `scripts/protect-repo.sh` leaves that workflow disabled here. Leave it disabled.
