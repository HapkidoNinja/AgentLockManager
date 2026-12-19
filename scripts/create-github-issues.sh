#!/usr/bin/env bash
# Creates labels, milestones and issues on GitHub from docs/issues/*.md,
# using only the GitHub REST API (gh api).
# Safe to re-run: an issue whose exact title already exists is skipped.
#
#   scripts/create-github-issues.sh --repo owner/name [--dry-run]
#
# Requires the GitHub CLI (gh), authenticated with access to the repository.
set -euo pipefail

DRY_RUN=0
REPO=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --repo) REPO="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$REPO" ]] || { echo "usage: $0 --repo owner/name [--dry-run]" >&2; exit 2; }

cd "$(dirname "$0")/.."
REPO=$(gh api "repos/$REPO" -q .full_name)
echo "Repository: $REPO"

run() { if [[ $DRY_RUN == 1 ]]; then echo "+ $*" | cut -c1-160; else "$@"; fi; }

field() { # field <file> <name>: value of a front-matter scalar
  sed -n '2,/^---$/p' "$1" | sed -n "s/^$2: *//p" | head -1 | sed -E 's/^"(.*)"$/\1/'
}
labels_of() { # one label per line from `labels: [a, b]`
  field "$1" labels | tr -d '[]' | tr ',' '\n' | sed 's/^ *//; s/ *$//' | sed '/^$/d'
}
body_of() { awk 'n>=2{print} /^---$/{n++}' "$1"; }

declare -A COLORS=(
  [type:feature]=1d76db [type:bug]=d73a4a [type:test]=0e8a16 [type:docs]=0075ca
  [type:chore]=cfd3d7 [type:security]=b60205
)

echo "== labels"
existing_labels=$(gh api --paginate "repos/$REPO/labels?per_page=100" -q '.[].name')
for f in docs/issues/*.md; do labels_of "$f"; done | sort -u | while read -r l; do
  grep -qxF "$l" <<<"$existing_labels" && continue
  run gh api "repos/$REPO/labels" -f name="$l" -f color="${COLORS[$l]:-c5def5}" --silent
done

echo "== milestones"
existing_ms=$(gh api "repos/$REPO/milestones?state=all&per_page=100" -q '.[].title')
for f in docs/issues/*.md; do field "$f" milestone; done | sort -u | while read -r m; do
  grep -qxF "$m" <<<"$existing_ms" && continue
  run gh api "repos/$REPO/milestones" -f title="$m" --silent
done
milestone_number() {
  gh api "repos/$REPO/milestones?state=all&per_page=100" -q ".[] | select(.title == \"$1\") | .number"
}

echo "== issues"
existing=$(gh api --paginate "repos/$REPO/issues?state=all&per_page=100" -q '.[] | select(.pull_request | not) | .title')
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
for f in docs/issues/*.md; do
  title=$(field "$f" title)
  if grep -qxF "$title" <<<"$existing"; then echo "skip (exists): $title"; continue; fi
  { body_of "$f"; printf '\n_Source: `%s`_\n' "$f"; } > "$tmp"
  args=(-f title="$title" -F body=@"$tmp")
  while read -r l; do args+=(-f "labels[]=$l"); done < <(labels_of "$f")
  ms=$(field "$f" milestone)
  if [[ $DRY_RUN == 1 ]]; then
    echo "+ issue: $title [$(labels_of "$f" | paste -sd,)] ($ms)"
  else
    args+=(-F milestone="$(milestone_number "$ms")")
    gh api "repos/$REPO/issues" "${args[@]}" -q '"#\(.number) \(.title)"'
  fi
done
