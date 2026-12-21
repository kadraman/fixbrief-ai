#!/usr/bin/env bash
# Create or update the single visible PR comment used to show review progress.
set -euo pipefail

: "${REPO:?REPO is required}" "${PR_NUMBER:?PR_NUMBER is required}" "${OUT_DIR:?OUT_DIR is required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKER='<!-- fixbrief-ai-progress -->'
RUN_URL="${RUN_URL:-}"
SCOPE="$(cat "$OUT_DIR/scope.txt" 2>/dev/null || echo full)"
DIFF_BYTES="$(wc -c < "$OUT_DIR/pr.diff" 2>/dev/null | tr -d ' ' || echo 0)"
BODY="$MARKER
## FixBrief AI review in progress

The review is running. It will update this comment as batches complete and replace it with the final status.

- Scope: \`$SCOPE\`
- Diff sent for review: \`${DIFF_BYTES}\` bytes

${RUN_URL:+[View workflow run]($RUN_URL)}"

existing="$(gh api --paginate "repos/$REPO/issues/$PR_NUMBER/comments" \
  --jq ".[] | select(.body | contains(\"$MARKER\")) | .id" | tail -n 1 || true)"
if [ -n "$existing" ]; then
  # Save the previous overview before this run's progress replaces it, so the
  # final comment can tell which listed findings resolved since the last review.
  if gh api "repos/$REPO/issues/comments/$existing" --jq .body > "$OUT_DIR/previous-body.md" 2>/dev/null; then
    # Keep the previous checklist section (with any agent notes) in the progress
    # body, so an interrupted or failed run does not lose it. When preservation
    # fails, leave the comment unchanged rather than dropping the checklist.
    if node --experimental-strip-types "$ROOT/src/post-plan.ts" checklist-section \
        --body "$OUT_DIR/previous-body.md" --out "$OUT_DIR/progress-checklist.md" 2>/dev/null; then
      if [ -s "$OUT_DIR/progress-checklist.md" ]; then
        BODY="$BODY

$(cat "$OUT_DIR/progress-checklist.md")"
      fi
      gh api --method PATCH "repos/$REPO/issues/comments/$existing" -f body="$BODY" >/dev/null
    else
      echo "warning: could not extract the previous checklist; leaving the comment unchanged." >&2
    fi
  else
    rm -f "$OUT_DIR/previous-body.md"
    echo "warning: could not read the previous comment; leaving it unchanged." >&2
  fi
else
  rm -f "$OUT_DIR/previous-body.md"
  existing="$(gh api --method POST "repos/$REPO/issues/$PR_NUMBER/comments" -f body="$BODY" --jq .id)"
fi
printf '%s\n' "$existing" > "$OUT_DIR/progress-comment-id"
echo "Progress comment: $existing"
