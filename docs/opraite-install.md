# Docmost in Claude (Opraite)

Lets Claude read, search and (if you allow it) edit docs.opraite.pt with your own Docmost account. Everything Claude changes shows under your name in the page history.

## Install (2 minutes)
1. Get `docmost-opraite.mcpb` from the dev team.
2. Open Claude Desktop, then double-click the file (or drag it onto the Claude window).
3. Click **Install**.
4. Fill in your Docmost **email** and **password**. The password is stored in your computer's keychain.
5. Leave **Read-only** on unless you were told to edit pages with Claude.
6. Start a new chat and ask: "List the Docmost spaces."

## Turn editing on or off
Claude Desktop → Settings → Extensions → Docmost (Opraite) → **Read-only**.

## Problems
- "Docmost rejected the login": your email or password changed. Update them in the extension settings.
- New pages do not appear in the Docmost sidebar: reload the page in the browser.
- Anything else: send a screenshot to dev@opraite.com.

## Maintainers
- Build: `./scripts/build-mcpb.sh` (or the "Desktop extension" workflow artifact). Bump `version` in `mcpb/manifest.json` on each release.
- Keep `skills/docmost/SKILL.md` in step with the tools; `test/skill.test.ts` fails on renamed tools or fields.
