#!/usr/bin/env bash
# Developers: registers this server in Claude Code (user scope) as "docmost".
# usage: scripts/install-claude-code.sh [git ref, default main]
set -euo pipefail
REF="${1:-main}"
NAME="docmost"

node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || { echo "Node >= 22.18 required (found $(node -v))"; exit 1; }
command -v claude >/dev/null || { echo "claude CLI not found"; exit 1; }

read -rp "Docmost email: " EMAIL
read -rsp "Docmost password: " PASSWORD; echo

claude mcp remove "$NAME" --scope user >/dev/null 2>&1 || true
claude mcp add "$NAME" --scope user \
  -e DOCMOST_URL="https://docs.opraite.pt" \
  -e DOCMOST_EMAIL="$EMAIL" \
  -e DOCMOST_PASSWORD="$PASSWORD" \
  -- npx -y "github:CodigoDidatico/docmost-mcp#$REF"
unset PASSWORD
chmod 600 "$HOME/.claude.json" 2>/dev/null || true
echo "Installed $NAME @ $REF. Restart Claude Code, then run: claude mcp list"
