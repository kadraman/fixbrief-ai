#!/usr/bin/env bash
#
# Run fixbrief-ai against an existing pull request from your own machine.
# Nothing is posted to GitHub unless you pass --post.
#
# Usage:
#   scripts/review-pr.sh <PR number | PR URL> [options]
#
# Options:
#   --repo OWNER/NAME     repository (not needed inside a clone, or with a PR URL)
#   --dry-run             show how the diff would be split; make no LLM calls
#   --post                post the review as a PR review; uploads fix-brief.md as a
#                         secret gist and links it from the review body when present
#   --out DIR             output directory (default: ./fixbrief-ai-out/pr-<N>)
#   --provider NAME       openai | anthropic   (overrides LLM_PROVIDER)
#   --model NAME          model name           (overrides LLM_MODEL)
#   --base-url URL        API root             (overrides LLM_BASE_URL)
#   -h, --help            show this help
#
# Configuration comes from environment variables or a .env file next to this
# repo's root (or in the current directory). See .env.example.
#
# Requires: gh (authenticated), Node.js 22+, and for non-dry runs LLM_API_KEY + LLM_MODEL.

set -euo pipefail

usage() { sed -n '3,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "error: $*" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"

PR="" REPO="" POST=0 DRY=0 OUT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --repo)      REPO="${2:?--repo needs a value}"; shift 2 ;;
    --dry-run)   DRY=1; shift ;;
    --post)      POST=1; shift ;;
    --out)       OUT="${2:?--out needs a value}"; shift 2 ;;
    --provider)  export LLM_PROVIDER="${2:?--provider needs a value}"; shift 2 ;;
    --model)     export LLM_MODEL="${2:?--model needs a value}"; shift 2 ;;
    --base-url)  export LLM_BASE_URL="${2:?--base-url needs a value}"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    -*)          die "unknown option: $1 (try --help)" ;;
    *)           [ -z "$PR" ] || die "unexpected argument: $1"; PR="$1"; shift ;;
  esac
done

[ -n "$PR" ] || { usage; exit 1; }

# Accept a full PR URL
if [[ "$PR" =~ github\.com/([^/]+/[^/]+)/pull/([0-9]+) ]]; then
  REPO="${BASH_REMATCH[1]}"
  PR="${BASH_REMATCH[2]}"
fi
[[ "$PR" =~ ^[0-9]+$ ]] || die "PR must be a number or a GitHub PR URL"

command -v gh >/dev/null 2>&1 || die "GitHub CLI (gh) not found: https://cli.github.com"
command -v node >/dev/null 2>&1 || die "Node.js 22+ not found"
NODE_VERSION="$(node -p 'process.versions.node.split(".").map(Number)[0] * 10000 + process.versions.node.split(".").map(Number)[1]')"
[ "$NODE_VERSION" -ge 220006 ] || die "Node.js 22.6+ is required for the TypeScript runtime"

# Load .env files without overriding variables that are already set
load_env() {
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    line="${line#export }"
    key="${line%%=*}"
    val="${line#*=}"
    val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [ -z "${!key:-}" ]; then export "$key=$val"; fi
  done < "$1"
}
load_env "$PWD/.env"
load_env "$ROOT/.env"

if [ "$DRY" -eq 0 ]; then
  [ -n "${LLM_API_KEY:-}" ] || die "LLM_API_KEY is not set (put it in .env or export it)"
  [ -n "${LLM_MODEL:-}" ]   || die "LLM_MODEL is not set (put it in .env, export it, or use --model)"
fi

# The ${arr[@]+...} idiom keeps empty arrays safe under 'set -u' on macOS bash 3.2
GH_REPO=()
[ -z "$REPO" ] || GH_REPO=(--repo "$REPO")

echo "Fetching PR #$PR ..."
META="$(gh pr view "$PR" ${GH_REPO[@]+"${GH_REPO[@]}"} --json number,title,body,headRefName,baseRefName,headRefOid,url)" \
  || die "could not read PR #$PR (check the number, --repo, and 'gh auth status')"

meta_get() { node -e 'const value=JSON.parse(process.argv[1])[process.argv[2]]; if (value) process.stdout.write(value)' "$META" "$1"; }
TITLE="$(meta_get title)"
BODY="$(meta_get body)"
HEAD="$(meta_get headRefName)"
HEAD_SHA="$(meta_get headRefOid)"
BASE="$(meta_get baseRefName)"
URL="$(meta_get url)"
[ -n "$REPO" ] || REPO="$(printf '%s' "$URL" | sed -E 's#https?://[^/]+/([^/]+/[^/]+)/pull/.*#\1#')"

OUT="${OUT:-$PWD/fixbrief-ai-out/pr-$PR}"
mkdir -p "$OUT"

echo "  $REPO #$PR: $TITLE"
echo "  $HEAD -> $BASE"

# Fetch the diff. 'gh pr diff' is limited by GitHub's API (about 300 files /
# 20k lines); fall back to a local git diff when you're inside a clone.
if ! gh pr diff "$PR" ${GH_REPO[@]+"${GH_REPO[@]}"} > "$OUT/pr.diff" 2> "$OUT/gh-diff.err"; then
  echo "  gh pr diff failed: $(head -c 200 "$OUT/gh-diff.err")"
  if git rev-parse --git-dir >/dev/null 2>&1; then
    echo "  falling back to a local git diff (needs 'origin' to be this repo) ..."
    git fetch --quiet origin "pull/$PR/head:refs/fixbrief-ai/pr-$PR" \
      || die "git fetch of the PR head failed"
    git fetch --quiet origin "$BASE" || die "git fetch of base branch '$BASE' failed"
    git diff --no-color "origin/$BASE...refs/fixbrief-ai/pr-$PR" > "$OUT/pr.diff"
  else
    die "could not fetch the diff; run this inside a clone of $REPO to enable the git fallback"
  fi
fi
echo "  diff: $(wc -c < "$OUT/pr.diff" | tr -d ' ') bytes"

# --post keeps one marked PR comment (progress while running, then the review
# overview), exactly like the GitHub Action.
if [ "$POST" -eq 1 ] && [ "$DRY" -eq 0 ]; then
  if [ -z "${GH_TOKEN:-}" ]; then
    GH_TOKEN="$(gh auth token 2>/dev/null || true)"
    export GH_TOKEN
  fi
  if REPO="$REPO" PR_NUMBER="$PR" OUT_DIR="$OUT" RUN_URL="" \
    bash "$ROOT/scripts/progress-comment.sh" 2>/dev/null; then
    export FIXBRIEF_PROGRESS_COMMENT_FILE="$OUT/progress-comment-id"
  else
    echo "  warning: could not create the progress comment; the overview will be posted as a new comment"
  fi
fi

ARGS=(--diff "$OUT/pr.diff" --out-dir "$OUT"
      --title "$TITLE" --body "$BODY" --pr "$PR" --repo "$REPO" --head "$HEAD" --base "$BASE")
[ "$DRY" -eq 0 ] || ARGS+=(--dry-run)

echo
rc=0
node --experimental-strip-types "$ROOT/src/fixbrief-ai.ts" "${ARGS[@]}" || rc=$?
[ "$rc" -eq 0 ] || die "review failed (exit $rc); see output above"

if [ "$DRY" -eq 1 ]; then
  exit 0
fi

echo
echo "================ review ================"
cat "$OUT/review.md"
echo "========================================"
echo
echo "Review:     $OUT/review.md"
[ ! -f "$OUT/fix-brief.md" ] || echo "Fix brief:  $OUT/fix-brief.md"

if [ "$POST" -eq 1 ]; then
  [ -s "$OUT/review-payload.json" ] || die "review-payload.json is missing; cannot post"

  # Same posting path as the GitHub Action: threads, file comments, and the one
  # marked PR comment. opened (not synchronize) so an explicit --post still
  # publishes a review when every finding already has an open thread.
  echo "Posting the review..."
  REPO="$REPO" PR_NUMBER="$PR" PR_ACTION=opened HEAD_SHA="${HEAD_SHA:-}" \
    bash "$ROOT/scripts/post-review.sh" "$OUT" "$ROOT"
  set -a
  # shellcheck disable=SC1091
  source "$OUT/post-result.env"
  set +a
  REVIEW_ID="${review_id:-}"

  if [ -f "$OUT/fix-brief.md" ] && [ -f "$OUT/fix-brief-targets.json" ]; then
    CHECKLIST_ARGS=()
    if [ -f "$OUT/checklist-comment.json" ]; then
      CHECKLIST_ARGS=(--checklist "$OUT/checklist-comment.json")
    fi
    node --experimental-strip-types "$ROOT/src/attach-replies.ts" \
      --brief "$OUT/fix-brief.md" --targets "$OUT/fix-brief-targets.json" \
      --comments "$OUT/posted-comments.json" \
      ${CHECKLIST_ARGS[@]+"${CHECKLIST_ARGS[@]}"}
  fi

  # Secret gists are unlisted but reachable by anyone with the URL (same as artifact links).
  if [ -f "$OUT/fix-brief.md" ]; then
    echo "Uploading fix-brief.md as a secret gist..."
    BRIEF_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fixbrief-ai-gist.XXXXXX")" || die "mktemp failed"
    BRIEF_COPY="$BRIEF_DIR/fix-brief-pr-${PR}.md"
    cp "$OUT/fix-brief.md" "$BRIEF_COPY"
    GIST_OUT="$(gh gist create \
      --desc "FixBrief AI fix brief for ${REPO} PR #${PR}" \
      "$BRIEF_COPY")" \
      || { rm -rf "$BRIEF_DIR"; die "failed to create gist for fix-brief.md"; }
    rm -rf "$BRIEF_DIR"
    BRIEF_URL="$(printf '%s\n' "$GIST_OUT" | grep -E '^https://gist\.github\.com/' | tail -n1)"
    [ -n "$BRIEF_URL" ] || die "gh gist create did not print a gist URL (got: $GIST_OUT)"
    printf '%s\n' "$BRIEF_URL" > "$OUT/fix-brief-url.txt"
    echo "Fix brief gist: $BRIEF_URL"
  fi

  # Publish the single PR comment (cumulative overview + checklist + fix-brief
  # link), then submit the review with its inline threads and a one-line pointer
  # to that comment.
  PAYLOAD="$OUT/deduped-payload.json"
  [ -f "$PAYLOAD" ] || PAYLOAD="$OUT/review-payload.json"
  COMMENT_ID_FILE="$OUT/pr-comment-id"
  if [ ! -f "$COMMENT_ID_FILE" ]; then COMMENT_ID_FILE="$OUT/progress-comment-id"; fi

  # The comment body as it is right now, so this run can tell which listed
  # findings resolved since the previous overview.
  PREVIOUS_ID=""
  if [ -f "$COMMENT_ID_FILE" ]; then PREVIOUS_ID="$(cat "$COMMENT_ID_FILE")"; fi
  if [ -n "$PREVIOUS_ID" ] && gh api "repos/$REPO/issues/comments/$PREVIOUS_ID" --jq .body > "$OUT/previous-body.md" 2>/dev/null; then
    :
  else
    rm -f "$OUT/previous-body.md"
  fi

  build_overview() {
    local extra="${1:-}"
    local args=(--brief-url "${BRIEF_URL:-}" --repo "$REPO" --pr "$PR"
      --threads "$OUT/existing-review.json" --posted "$OUT/posted-comments.json"
      --progress-id "$COMMENT_ID_FILE" --out "$OUT/overview-comment.json")
    if [ -f "$OUT/previous-body.md" ]; then args+=(--previous-body "$OUT/previous-body.md"); fi
    if [ -z "$REVIEW_ID" ] && [ -f "$OUT/comment.md" ]; then
      # create-review failed; comment.md already holds the overview and the checklist.
      node --experimental-strip-types "$ROOT/src/post-plan.ts" overview \
        --body "$OUT/comment.md" "${args[@]}"
    else
      if [ "$extra" = "with-inline" ]; then args+=(--with-inline); fi
      node --experimental-strip-types "$ROOT/src/post-plan.ts" overview \
        --payload "$PAYLOAD" --checklist "$OUT/checklist-plan.json" "${args[@]}"
    fi
  }

  publish_overview() {
    node --input-type=module -e '
      import { readFileSync, writeFileSync } from "node:fs";
      const row = JSON.parse(readFileSync(process.argv[1], "utf8"));
      writeFileSync(process.argv[2], row.body);
      if (row.id) writeFileSync(process.argv[3], String(row.id));
    ' "$OUT/overview-comment.json" "$OUT/overview-body.md" "$OUT/pr-comment-id"
    node --input-type=module -e '
      import { readFileSync, writeFileSync } from "node:fs";
      writeFileSync(process.argv[2], JSON.stringify({ body: readFileSync(process.argv[1], "utf8") }));
    ' "$OUT/overview-body.md" "$OUT/issue-comment.json"
    local id=""
    if [ -f "$OUT/pr-comment-id" ]; then id="$(cat "$OUT/pr-comment-id")"; fi
    if [ -n "$id" ]; then
      if gh api --method PATCH "repos/$REPO/issues/comments/$id" --input "$OUT/issue-comment.json" >/dev/null; then
        echo "Updated the review comment $id."
        return 0
      fi
      echo "warning: could not update the review comment $id; posting a new comment instead."
    fi
    if id="$(gh api --method POST "repos/$REPO/issues/$PR/comments" --input "$OUT/issue-comment.json" --jq .id)"; then
      printf '%s\n' "$id" > "$OUT/pr-comment-id"
      echo "Posted the review comment $id."
      return 0
    fi
    return 1
  }

  build_overview
  if ! publish_overview; then
    if [ -n "$REVIEW_ID" ]; then
      die "could not publish the review comment; pending review $REVIEW_ID was kept (submit it on $URL)"
    fi
    die "could not publish the review comment"
  fi
  if [ -n "$REVIEW_ID" ]; then
    COMMENT_ID=""
    if [ -f "$OUT/pr-comment-id" ]; then COMMENT_ID="$(cat "$OUT/pr-comment-id")"; fi
    node --input-type=module -e '
      import { writeFileSync } from "node:fs";
      const url = `https://github.com/${process.argv[1]}/pull/${process.argv[2]}#issuecomment-${process.argv[3]}`;
      const body = `_Full overview and open findings: [the FixBrief AI review comment](${url})._`;
      writeFileSync(process.argv[4], JSON.stringify({ event: "COMMENT", body }));
    ' "$REPO" "$PR" "$COMMENT_ID" "$OUT/review-submit.json"
    if gh api --method POST "repos/$REPO/pulls/$PR/reviews/$REVIEW_ID/events" --input "$OUT/review-submit.json" >/dev/null; then
      echo "Submitted review $REVIEW_ID with its inline threads."
    else
      echo "warning: could not submit the pending review; moving its inline findings into the review comment"
      if build_overview with-inline && publish_overview; then
        gh api --method DELETE "repos/$REPO/pulls/$PR/reviews/$REVIEW_ID" >/dev/null || true
      else
        echo "warning: keeping pending review $REVIEW_ID (its findings are only visible to you)"
      fi
    fi
  fi
  echo "Posted the review to $URL"
else
  if [ -f "$OUT/fix-brief.md" ] && [ -f "$OUT/fix-brief-targets.json" ]; then
    echo "[]" > "$OUT/posted-comments.json"
    node --experimental-strip-types "$ROOT/src/attach-replies.ts" \
      --brief "$OUT/fix-brief.md" --targets "$OUT/fix-brief-targets.json" \
      --comments "$OUT/posted-comments.json"
  fi
  echo "Not posted (re-run with --post to publish the review)."
fi
