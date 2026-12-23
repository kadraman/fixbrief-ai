#!/usr/bin/env bash
# Post the review payload in OUT as review threads, file comments, and one PR comment.
# The single PR comment (the progress comment) later carries the overview and the
# checklist section; the review itself is submitted with inline threads only.
# Usage: scripts/post-review.sh OUT_DIR ROOT
# Env: REPO, PR_NUMBER, HEAD_SHA, GH_TOKEN, and optional PR_ACTION (opened|synchronize|reopened).
# Writes OUT/post-result.env (posted, pending, overview, review_id), posted-comments.json, and
# checklist-comment.json when the brief should update the single PR comment.

set -euo pipefail

OUT="${1:?output directory}"
ROOT="${2:?repository root}"
PR_ACTION="${PR_ACTION:-opened}"
HEAD_SHA="${HEAD_SHA:-}"
: "${REPO:?REPO is required}"
: "${PR_NUMBER:?PR_NUMBER is required}"

NODE=(node --experimental-strip-types)
POSTED=false
PENDING=false
REVIEW_ID=""
FALLBACK=false

echo "[]" > "$OUT/posted-comments.json"
echo "[]" > "$OUT/file-comment-failures.json"
rm -f "$OUT/checklist-comment.json"

PROGRESS_ID=""
if [ -f "$OUT/progress-comment-id" ]; then
  PROGRESS_ID="$(cat "$OUT/progress-comment-id")"
fi

if ! "${NODE[@]}" "$ROOT/src/github-threads.ts" --repo "$REPO" --pr "$PR_NUMBER" --out "$OUT/existing-review.json"; then
  echo "::warning::Could not read existing review threads; posting without dedupe."
  printf '%s\n' '{"threads":[],"checklist":null}' > "$OUT/existing-review.json"
fi

"${NODE[@]}" "$ROOT/src/post-plan.ts" plan \
  --payload "$OUT/review-payload.json" \
  --existing "$OUT/existing-review.json" \
  --out-dir "$OUT" \
  --head "$HEAD_SHA" \
  --repo "$REPO" \
  --pr "$PR_NUMBER" \
  --progress-id "$OUT/progress-comment-id" \
  --pending true

plan_get() {
  node -e 'const plan=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const value=plan[process.argv[2]]; process.stdout.write(value===undefined||value===null?"":String(value))' "$OUT/post-plan.json" "$1"
}
QUIET="$(plan_get quietReview)"
LINE_COUNT="$(plan_get lineCount)"
FILE_COUNT="$(plan_get fileCount)"
CHECKLIST_BODY="$(node -e 'const fs=require("fs"); const plan=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(plan.body || "")' "$OUT/checklist-plan.json")"
INCLUDE_CHECKLIST="$(node -e 'const fs=require("fs"); const plan=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(plan.includeInBrief ? "true" : "false")' "$OUT/checklist-plan.json")"

save_review_comments() {
  local id="$1"
  if [ -z "$id" ]; then return; fi
  # No --slurp (gh < 2.48.0 lacks it): --jq runs per page on every gh version,
  # so each comment arrives as one compact JSON object per line.
  if RAW="$(gh api --paginate "repos/$REPO/pulls/$PR_NUMBER/reviews/$id/comments" --jq '.[]')"; then
    printf '%s\n' "$RAW" | node --input-type=module -e '
      import { readFileSync, writeFileSync } from "node:fs";
      const rows = [];
      for (const line of readFileSync(0, "utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { rows.push(JSON.parse(trimmed)); } catch { /* skip unparseable line */ }
      }
      writeFileSync(process.argv[1], JSON.stringify(rows.map((comment) => ({
        id: comment.id, body: comment.body || "", path: comment.path, line: comment.line ?? null,
      })), null, 2));
    ' "$OUT/review-comments.json"
  fi
}

append_json() {
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const file = process.argv[1];
    const row = JSON.parse(process.argv[2]);
    const rows = JSON.parse(readFileSync(file, "utf8"));
    rows.push(row);
    writeFileSync(file, JSON.stringify(rows, null, 2));
  ' "$1" "$2"
}

post_file_comments() {
  local count
  count="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).length))' "$OUT/file-comment-jobs.json")"
  local i=0
  while [ "$i" -lt "$count" ]; do
    node --input-type=module -e '
      import { readFileSync, writeFileSync } from "node:fs";
      const jobs = JSON.parse(readFileSync(process.argv[1], "utf8"));
      const job = jobs[Number(process.argv[2])];
      writeFileSync(process.argv[3], JSON.stringify(job.request));
      writeFileSync(process.argv[4], JSON.stringify(job.fallback));
    ' "$OUT/file-comment-jobs.json" "$i" "$OUT/one-request.json" "$OUT/one-fallback.json"
    if RESP="$(gh api --method POST "repos/$REPO/pulls/$PR_NUMBER/comments" --input "$OUT/one-request.json")"; then
      printf '%s' "$RESP" > "$OUT/one-response.json"
      node --input-type=module -e '
        import { readFileSync, writeFileSync } from "node:fs";
        const response = JSON.parse(readFileSync(process.argv[1], "utf8"));
        const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
        rows.push({ id: response.id, body: response.body || "", path: response.path, line: response.line ?? null });
        writeFileSync(process.argv[2], JSON.stringify(rows, null, 2));
      ' "$OUT/one-response.json" "$OUT/file-posted.json"
    else
      echo "::warning::File comment was rejected; it will be added to the checklist."
      FALLBACK_JSON="$(node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"))' "$OUT/one-fallback.json")"
      append_json "$OUT/file-comment-failures.json" "$FALLBACK_JSON"
    fi
    i=$((i + 1))
  done
}

write_checklist_file() {
  local id="$1"
  local body_file="$2"
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const body = readFileSync(process.argv[2], "utf8");
    const id = Number(process.argv[1]);
    writeFileSync(process.argv[3], JSON.stringify({ id: Number.isFinite(id) && id > 0 ? id : undefined, body }, null, 2));
  ' "$id" "$body_file" "$OUT/checklist-comment.json"
}

# Publish a body into the single PR comment: PATCH the progress comment when it
# exists, otherwise create one (already marked) so later steps can reuse it.
publish_pr_comment() {
  local body_file="$1"
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    writeFileSync(process.argv[2], JSON.stringify({ body: readFileSync(process.argv[1], "utf8") }));
  ' "$body_file" "$OUT/issue-comment.json"
  if [ -n "$PROGRESS_ID" ]; then
    if gh api --method PATCH "repos/$REPO/issues/comments/$PROGRESS_ID" --input "$OUT/issue-comment.json" >/dev/null; then
      printf '%s\n' "$PROGRESS_ID" > "$OUT/pr-comment-id"
      return 0
    fi
    echo "::warning::Could not update PR comment $PROGRESS_ID."
    return 1
  fi
  local new_id
  if new_id="$(gh api --method POST "repos/$REPO/issues/$PR_NUMBER/comments" --input "$OUT/issue-comment.json" --jq .id)"; then
    PROGRESS_ID="$new_id"
    printf '%s\n' "$PROGRESS_ID" > "$OUT/progress-comment-id"
    printf '%s\n' "$PROGRESS_ID" > "$OUT/pr-comment-id"
    return 0
  fi
  echo "::warning::Could not create the PR comment."
  return 1
}

if [ "$QUIET" = "true" ] && [ "$PR_ACTION" = "synchronize" ]; then
  echo "Nothing new to post on this push; leaving the earlier review in place."
else
  echo "[]" > "$OUT/file-posted.json"
  if [ "$LINE_COUNT" != "0" ]; then
    if REVIEW_JSON="$(gh api --method POST "repos/$REPO/pulls/$PR_NUMBER/reviews" --input "$OUT/review-create.json" 2>"$OUT/create-review.err")"; then
      REVIEW_ID="$(printf '%s' "$REVIEW_JSON" | node --input-type=module -e 'import { readFileSync } from "node:fs"; console.log(JSON.parse(readFileSync(0,"utf8")).id || "")')"
      POSTED=true
      PENDING=true
      echo "Created pending review ${REVIEW_ID} with ${LINE_COUNT} line comment(s) and ${FILE_COUNT} file comment(s) to add."
      save_review_comments "$REVIEW_ID"
    else
      detail=""
      if [ -s "$OUT/create-review.err" ]; then detail="$(tr '\n' ' ' < "$OUT/create-review.err")"; fi
      echo "::warning::create-review failed${detail:+: $detail}. Posting the overview as the single PR comment instead."
      "${NODE[@]}" "$ROOT/src/post-plan.ts" fallback \
        --payload "$OUT/deduped-payload.json" --checklist "$OUT/checklist-plan.json" --out "$OUT/comment.md"
      FALLBACK=true
    fi
  else
    echo "No line comments to post; the overview will be published as the single PR comment."
  fi
  if [ "$FALLBACK" != "true" ] && [ "$FILE_COUNT" != "0" ]; then
    post_file_comments
    if [ "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).length))' "$OUT/file-comment-failures.json")" != "0" ]; then
      "${NODE[@]}" "$ROOT/src/post-plan.ts" absorb \
        --out-dir "$OUT" \
        --failures "$OUT/file-comment-failures.json" \
        --existing "$OUT/existing-review.json" \
        --head "$HEAD_SHA" \
        --progress-id "$OUT/progress-comment-id" \
        --pending true
      CHECKLIST_BODY="$(node -e 'const fs=require("fs"); const plan=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(plan.body || "")' "$OUT/checklist-plan.json")"
      INCLUDE_CHECKLIST="$(node -e 'const fs=require("fs"); const plan=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(plan.includeInBrief ? "true" : "false")' "$OUT/checklist-plan.json")"
    fi
  fi
  if [ "$FALLBACK" = "true" ]; then
    # The overview comment also carries the checklist; attach-replies edits this comment.
    "${NODE[@]}" "$ROOT/src/post-plan.ts" overview --body "$OUT/comment.md" \
      --progress-id "$OUT/progress-comment-id" --out "$OUT/overview-comment.json"
    node -e 'const fs=require("fs"); const row=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2], row.body)' "$OUT/overview-comment.json" "$OUT/fallback-body.md"
    publish_pr_comment "$OUT/fallback-body.md"
    write_checklist_file "$PROGRESS_ID" "$OUT/comment.md"
    echo "Published the overview as the single PR comment ${PROGRESS_ID}."
  elif [ "$INCLUDE_CHECKLIST" = "true" ] && [ -n "$CHECKLIST_BODY" ]; then
    if [ -z "$PROGRESS_ID" ]; then
      # The progress comment was never created; publish the single PR comment now so
      # the report-back brief can target it by id (the submit step updates it later).
      "${NODE[@]}" "$ROOT/src/post-plan.ts" overview \
        --payload "$OUT/deduped-payload.json" --checklist "$OUT/checklist-plan.json" \
        --progress-id "$OUT/progress-comment-id" --out "$OUT/overview-comment.json"
      node -e 'const fs=require("fs"); const row=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2], row.body)' "$OUT/overview-comment.json" "$OUT/overview-early.md"
      publish_pr_comment "$OUT/overview-early.md" \
        || echo "::warning::Could not create the PR comment; the checklist report-back will post its own comment."
    fi
    printf '%s' "$CHECKLIST_BODY" > "$OUT/checklist-body.md"
    write_checklist_file "$PROGRESS_ID" "$OUT/checklist-body.md"
  fi
fi

node --input-type=module -e '
  import { readFileSync, writeFileSync, existsSync } from "node:fs";
  const read = (path) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  const rows = [...read(process.argv[1]), ...read(process.argv[2]), ...read(process.argv[3])];
  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    if (!row || row.id === undefined || seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push({ id: row.id, body: row.body || "", path: row.path, line: row.line ?? null });
  }
  writeFileSync(process.argv[4], JSON.stringify(unique, null, 2));
' "$OUT/review-comments.json" "$OUT/file-posted.json" "$OUT/reused-comments.json" "$OUT/posted-comments.json" || echo "[]" > "$OUT/posted-comments.json"

{
  echo "posted=$POSTED"
  echo "pending=$PENDING"
  echo "fallback=$FALLBACK"
  echo "overview=true"
  echo "review_id=$REVIEW_ID"
} > "$OUT/post-result.env"
echo "Post step finished (posted=$POSTED pending=$PENDING review=$REVIEW_ID)."
