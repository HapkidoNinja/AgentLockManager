#!/usr/bin/env bash
# Creates labels, milestones and issues on GitHub from docs/issues/*.md.
# Safe to re-run: an issue whose exact title already exists is skipped.
#
#   scripts/create-github-issues.sh [--dry-run] [--repo owner/name]
#
# Requires the GitHub CLI (gh), authenticated with access to the repository.
set -euo pipefail

DRY_RUN=0
REPO_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --repo) REPO_ARGS=(--repo "$2"); shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
REPO=$(gh repo view "${REPO_ARGS[@]}" --json nameWithOwner -q .nameWithOwner)
echo "Repository: $REPO"

run() { if [[ $DRY_RUN == 1 ]]; then echo "+ $*"; else "$@"; fi; }

field() { # field <file> <name>: value of a front-matter scalar
  sed -n '2,/^---$/p' "$1" | sed -n "s/^$2: *//p" | head -1 | sed -E 's/^"(.*)"$/\1/'
}
labels_of() { # comma-separated labels from `labels: [a, b]`
  field "$1" labels | tr -d '[]' | sed 's/, */,/g'
}
body_of() { awk 'n>=2{print} /^---$/{n++}' "$1"; }

declare -A COLORS=(
  [type:feature]=1d76db [type:bug]=d73a4a [type:test]=0e8a16 [type:docs]=0075ca
  [type:chore]=cfd3d7 [type:security]=b60205 [good first issue]=7057ff
)

echo "== labels"
for f in docs/issues/*.md; do labels_of "$f" | tr ',' '\n'; done | sort -u | while read -r l; do
  [[ -z "$l" ]] && continue
  run gh label create "$l" --repo "$REPO" --color "${COLORS[$l]:-c5def5}" --force
done

echo "== milestones"
existing_ms=$(gh api "repos/$REPO/milestones?state=all&per_page=100" -q '.[].title')
for f in docs/issues/*.md; do field "$f" milestone; done | sort -u | while read -r m; do
  if ! grep -qxF "$m" <<<"$existing_ms"; then
    run gh api "repos/$REPO/milestones" -f title="$m" >/dev/null
  fi
done

echo "== issues"
existing=$(gh issue list --repo "$REPO" --state all --limit 500 --json title -q '.[].title')
for f in docs/issues/*.md; do
  title=$(field "$f" title)
  if grep -qxF "$title" <<<"$existing"; then echo "skip (exists): $title"; continue; fi
  body="$(body_of "$f")

_Source: \`$f\`_"
  run gh issue create --repo "$REPO" --title "$title" --label "$(labels_of "$f")" \
    --milestone "$(field "$f" milestone)" --body "$body"
done
