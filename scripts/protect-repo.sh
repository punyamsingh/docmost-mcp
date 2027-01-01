#!/usr/bin/env bash
# Maintainers: applies the repo protection for CodigoDidatico/docmost-mcp. Needs `gh` as a repo admin. Safe to re-run.
set -euo pipefail
REPO="CodigoDidatico/docmost-mcp"
R="repos/$REPO"
has_ruleset() { gh api "$R/rulesets" --jq '.[].name' | grep -qx "$1"; }

if ! has_ruleset protect-main; then
  echo "main: PR required, no force-push, no deletion, threads resolved"
  gh api -X POST "$R/rulesets" --input - >/dev/null <<'JSON'
{ "name": "protect-main", "target": "branch", "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" }, { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
      "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": true,
      "require_code_owner_review": false, "require_last_push_approval": false,
      "required_review_thread_resolution": true, "allowed_merge_methods": ["merge", "squash"] } } ],
  "bypass_actors": [] }
JSON
fi

if ! has_ruleset protect-release-tags; then
  echo "tags v*: cannot be moved or deleted"
  gh api -X POST "$R/rulesets" --input - >/dev/null <<'JSON'
{ "name": "protect-release-tags", "target": "tag", "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
  "rules": [ { "type": "deletion" }, { "type": "update" }, { "type": "non_fast_forward" } ],
  "bypass_actors": [] }
JSON
fi

echo "settings: delete merged branches, no rebase merges, secret scanning + push protection, Dependabot alerts"
gh api -X PATCH "$R" -F delete_branch_on_merge=true -F allow_rebase_merge=false >/dev/null
gh api -X PATCH "$R" --input - >/dev/null <<'JSON'
{ "security_and_analysis": { "secret_scanning": { "status": "enabled" },
  "secret_scanning_push_protection": { "status": "enabled" } } }
JSON
gh api -X PUT "$R/vulnerability-alerts" >/dev/null

echo "Actions: CI on, upstream npm publish off (it targets @punyamsingh on every push to main)"
gh api -X PUT "$R/actions/permissions" -F enabled=true -f allowed_actions=all >/dev/null
gh workflow disable publish.yml -R "$REPO" || true
for w in test.yml lint.yml pr-title.yml mcpb.yml; do gh workflow enable "$w" -R "$REPO" || true; done

gh api "$R/rulesets" --jq '.[] | "ruleset: \(.name) (\(.enforcement))"'
