#!/usr/bin/env bash
# Builds dist/docmost-opraite.mcpb (Claude Desktop extension) from this repo.
set -euo pipefail
cd "$(dirname "$0")/.."
MCPB_VERSION="2.1.2"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

npm ci --ignore-scripts
npm run build
mkdir -p "$STAGE/server"
cp -R build package.json package-lock.json LICENSE "$STAGE/server/"
(cd "$STAGE/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
cp mcpb/manifest.json "$STAGE/manifest.json"
mkdir -p dist
npx -y "@anthropic-ai/mcpb@$MCPB_VERSION" validate "$STAGE/manifest.json"
npx -y "@anthropic-ai/mcpb@$MCPB_VERSION" pack "$STAGE" dist/docmost-opraite.mcpb
