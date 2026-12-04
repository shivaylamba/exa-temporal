#!/usr/bin/env bash
# Publishes this repository to GitHub, and optionally opens the Temporal AI Cookbook PR.
# Needs the GitHub CLI, logged in as you: `gh auth login`.
#
#   scripts/publish-github.sh repo [owner/name] [--public]   create the repo, push, show the CI run
#   scripts/publish-github.sh cookbook                       fork temporalio/ai-cookbook, apply the recipe, open the PR
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cmd="${1:-}"

need_gh() {
  command -v gh >/dev/null || { echo "Install the GitHub CLI: https://cli.github.com" >&2; exit 1; }
  gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login" >&2; exit 1; }
}

case "$cmd" in
  repo)
    need_gh
    name="${2:-$(gh api user --jq .login)/exa-temporal}"
    visibility="--private"
    [[ "${3:-}" == "--public" ]] && visibility="--public"
    cd "$ROOT"
    if git ls-files --error-unmatch .env >/dev/null 2>&1; then echo ".env is tracked; refusing to push" >&2; exit 1; fi
    gh repo create "$name" "$visibility" --source . --remote origin --push \
      --description "Durable Exa search and research workflows on Temporal (TypeScript reference integration)"
    # The Quickstart feedback issue form tags reports with this label; GitHub drops labels that don't exist.
    gh label create quickstart-feedback --repo "$name" --color 0e8a16 --description "Tester reports from docs/tester-brief.md" >/dev/null 2>&1 || true
    echo
    echo "Optional: add your Exa key as a repository secret so the manual live smoke test can run:"
    echo "  gh secret set EXA_API_KEY --repo $name"
    echo
    echo "Waiting for the first CI run..."
    sleep 10
    run_id="$(gh run list --repo "$name" --limit 1 --json databaseId --jq '.[0].databaseId' || true)"
    if [[ -n "$run_id" ]]; then gh run watch "$run_id" --repo "$name" --exit-status; else echo "No run yet: gh run list --repo $name"; fi
    ;;

  cookbook)
    need_gh
    patch="$ROOT/docs/cookbook/0001-Add-durable-research-agent-recipe-with-Exa-search-an.patch"
    work="$(mktemp -d)"
    cd "$work"
    gh repo fork temporalio/ai-cookbook --clone --remote
    cd ai-cookbook
    git checkout -b exa-research-ai-sdk-typescript
    git am "$patch"
    (cd agents/exa_research_ai_sdk_typescript && npm install --no-audit --no-fund && npm run build)
    node .github/scripts/validate-frontmatter.js
    node .github/scripts/sync-readme-snippets.js --check
    git push -u origin exa-research-ai-sdk-typescript
    body="$(sed -n '/^## PR description/,$p' "$ROOT/docs/cookbook/README.md" | sed '1,4d' | sed 's/^> \{0,1\}//')"
    gh pr create --repo temporalio/ai-cookbook --base main \
      --head "$(gh api user --jq .login):exa-research-ai-sdk-typescript" \
      --title "Add a durable research agent recipe with Exa search and the AI SDK by Vercel (TypeScript)" \
      --body "$body"
    ;;

  *)
    sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
