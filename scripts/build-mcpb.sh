#!/usr/bin/env bash
# Builds dist/docmost-mcp.mcpb (Claude Desktop extension) from this repo.
set -euo pipefail
cd "$(dirname "$0")/.."
MCPB_VERSION="2.1.2"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

PACKAGE_VERSION="$(node -p "require('./package.json').version")"
MANIFEST_VERSION="$(node -p "require('./mcpb/manifest.json').version")"
if [ "$MANIFEST_VERSION" != "$PACKAGE_VERSION" ]; then
  echo "mcpb/manifest.json is at $MANIFEST_VERSION but package.json is at $PACKAGE_VERSION; bump both." >&2
  exit 1
fi

npm ci --ignore-scripts
npm run build
mkdir -p "$STAGE/server"
cp -R build package.json package-lock.json LICENSE "$STAGE/server/"
(cd "$STAGE/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
cp mcpb/manifest.json "$STAGE/manifest.json"
mkdir -p dist
npx -y "@anthropic-ai/mcpb@$MCPB_VERSION" validate "$STAGE/manifest.json"
npx -y "@anthropic-ai/mcpb@$MCPB_VERSION" pack "$STAGE" dist/docmost-mcp.mcpb
