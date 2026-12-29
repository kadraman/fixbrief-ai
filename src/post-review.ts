#!/usr/bin/env node
/**
 * Post the review payload in OUT as review threads, file comments, and the review
 * whose body carries the overview. Restructured to the Copilot-style layout: the
 * overview lives in the review body and no summary comment is posted. A checklist-only
 * comment is created on demand when findings could not be attached to a review thread,
 * so fix-brief report-back keeps an editable surface.
 *
 * CLI: node --experimental-strip-types src/post-review.ts OUT_DIR
 * Env: REPO, PR_NUMBER (required), HEAD_SHA, PR_ACTION (opened|synchronize|reopened), GH_TOKEN.
 * Writes OUT/post-result.env (posted, pending, fallback, overview, review_id),
 * posted-comments.json, previous-body.md (the previous round's review body), and
 * checklist-comment.json when unplaceable findings need an editable checklist comment;
 * appends the same five outputs to $GITHUB_OUTPUT inside Actions.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchPreviousReviewBody, isUnifiedChecklistComment, readExistingReview, type ExistingReviewFile,
} from "./github-threads.ts";
import { absorb, fallback, overview, plan } from "./post-plan.ts";
import { postFallbackComment } from "./post-flow.ts";
import { appendOutput, readJsonFile, runGh, SilentExit, writeJsonFile } from "./shell.ts";
import { postUsageComment, usageCommentEnabled } from "./usage-comment.ts";

export interface PostReviewOptions {
  outDir: string;
  repo: string;
  prNumber: string;
  headSha?: string;
  prAction?: string;
}

export interface PostResult {
  posted: boolean;
  pending: boolean;
  fallback: boolean;
  overview: boolean;
  reviewId: string;
}

interface PostedCommentRow {
  id?: number;
  body: string;
  path?: string;
  line?: number | null;
}

interface FileCommentJob {
  request: unknown;
  fallback: unknown;
}

function readPostedComments(path: string): PostedCommentRow[] {
  return existsSync(path) ? readJsonFile<PostedCommentRow[]>(path) : [];
}

/**
 * posted-comments.json: the pending review's comments, the posted file comments, and the
 * reused threads, deduplicated by id. Missing inputs count as empty, as in the old script.
 */
export function mergePostedComments(outDir: string): void {
  const outPath = join(outDir, "posted-comments.json");
  try {
    const rows = [
      ...readPostedComments(join(outDir, "review-comments.json")),
      ...readPostedComments(join(outDir, "file-posted.json")),
      ...readPostedComments(join(outDir, "reused-comments.json")),
    ];
    const seen = new Set<number>();
    const unique: PostedCommentRow[] = [];
    for (const row of rows) {
      if (!row || row.id === undefined || seen.has(row.id)) continue;
      seen.add(row.id);
      unique.push({ id: row.id, body: row.body || "", path: row.path, line: row.line ?? null });
    }
    writeJsonFile(outPath, unique);
  } catch {
    writeFileSync(outPath, "[]\n");
  }
}

/** Save the pending review's own comments (review-comments.json) for the overview and attach steps. */
function saveReviewComments(outDir: string, repo: string, prNumber: string, reviewId: string): void {
  // No --slurp (gh < 2.48.0 lacks it): --jq runs per page on every gh version,
  // so each comment arrives as one compact JSON object per line.
  const listed = runGh([
    "api", "--paginate", `repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/comments`, "--jq", ".[]",
  ]);
  if (listed.status !== 0) return;
  const rows: PostedCommentRow[] = [];
  for (const line of listed.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const comment = JSON.parse(trimmed) as { id?: number; body?: string; path?: string; line?: number | null };
      rows.push({ id: comment.id, body: comment.body || "", path: comment.path, line: comment.line ?? null });
    } catch { /* skip unparseable line */ }
  }
  writeJsonFile(join(outDir, "review-comments.json"), rows);
}

/** Post each file comment in file-comment-jobs.json; rejected ones fall back to the checklist. */
function postFileComments(outDir: string, repo: string, prNumber: string): number {
  const jobs = readJsonFile<FileCommentJob[]>(join(outDir, "file-comment-jobs.json"));
  const posted: PostedCommentRow[] = [];
  const failures: unknown[] = [];
  const postedPath = join(outDir, "file-posted.json");
  const failuresPath = join(outDir, "file-comment-failures.json");
  const requestPath = join(outDir, "one-request.json");
  for (const job of jobs) {
    writeFileSync(requestPath, JSON.stringify(job.request));
    const response = runGh([
      "api", "--method", "POST", `repos/${repo}/pulls/${prNumber}/comments`, "--input", requestPath,
    ]);
    if (response.status === 0) {
      const comment = JSON.parse(response.stdout) as { id?: number; body?: string; path?: string; line?: number | null };
      posted.push({ id: comment.id, body: comment.body || "", path: comment.path, line: comment.line ?? null });
      writeJsonFile(postedPath, posted);
    } else {
      console.log("::warning::File comment was rejected; it will be added to the checklist.");
      failures.push(job.fallback);
      writeJsonFile(failuresPath, failures);
    }
  }
  return failures.length;
}

interface ChecklistCommentRef {
  id?: number;
  body: string;
}

/**
 * Create or update the checklist-only comment for findings that could not be attached
 * to a review thread, and write checklist-comment.json (the report-back commands edit
 * this comment in place). An existing checklist-only comment is PATCHed with the merged
 * body (agent notes preserved by the dedupe merge); a unified overview comment (legacy
 * progress or review-marker fallback) is left untouched as history and a fresh
 * checklist-only comment is posted instead.
 */
function ensureChecklistComment(
  outDir: string, repo: string, prNumber: string, existing: ExistingReviewFile, body: string,
): ChecklistCommentRef {
  const prior = existing.checklist;
  const unified = !!prior && isUnifiedChecklistComment(prior.body);
  if (prior && !unified) {
    const patched = runGh([
      "api", "--method", "PATCH", `repos/${repo}/issues/comments/${prior.id}`, "-f", `body=${body}`,
    ]);
    if (patched.status === 0) {
      const ref = { id: prior.id, body };
      writeJsonFile(join(outDir, "checklist-comment.json"), ref);
      console.log(`Updated the checklist comment ${prior.id}.`);
      return ref;
    }
    console.log(`::warning::Could not update checklist comment ${prior.id}; posting a new one instead.`);
  }
  const created = runGh([
    "api", "--method", "POST", `repos/${repo}/issues/${prNumber}/comments`, "-f", `body=${body}`, "--jq", ".id",
  ]);
  if (created.status !== 0) {
    console.log("::warning::Could not create the checklist comment; the checklist report-back will post its own comment.");
    return { body };
  }
  const id = Number(created.stdout.trim());
  const ref: ChecklistCommentRef = { ...(Number.isFinite(id) && id > 0 ? { id } : {}), body };
  writeJsonFile(join(outDir, "checklist-comment.json"), ref);
  console.log(ref.id ? `Posted the checklist comment ${ref.id}.` : "Posted the checklist comment.");
  return ref;
}

/**
 * Run the posting flow. Throws (or raises SilentExit) where the old script would have
 * exited non-zero under set -e; post-result.env is only written on success, as before.
 */
export function postReview(options: PostReviewOptions): PostResult {
  const { outDir, repo, prNumber } = options;
  const headSha = options.headSha ?? "";
  const prAction = options.prAction || "opened";
  const checklistPlanPath = join(outDir, "checklist-plan.json");
  const existingPath = join(outDir, "existing-review.json");
  const previousBodyPath = join(outDir, "previous-body.md");

  let posted = false;
  let pending = false;
  let reviewId = "";
  let fallbackMode = false;

  writeFileSync(join(outDir, "posted-comments.json"), "[]\n");
  writeFileSync(join(outDir, "file-comment-failures.json"), "[]\n");
  rmSync(join(outDir, "checklist-comment.json"), { force: true });

  let existing: ExistingReviewFile = { threads: [], checklist: null, actor: null };
  try {
    existing = readExistingReview(repo, Number(prNumber));
    writeJsonFile(existingPath, existing);
    console.log(`Fetched ${existing.threads.length} review thread(s)${existing.checklist ? ` and checklist comment ${existing.checklist.id}` : ""}.`);
  } catch {
    console.log("::warning::Could not read existing review threads; posting without dedupe.");
    writeFileSync(existingPath, '{"threads":[],"checklist":null}\n');
  }

  // The previous round's review body drives the resolved-since-last-review section.
  // Reviews are immutable, so each round posts a new one and this body is the history.
  try {
    const previousBody = fetchPreviousReviewBody(repo, Number(prNumber), existing.actor ?? undefined);
    if (previousBody) writeFileSync(previousBodyPath, previousBody);
    else rmSync(previousBodyPath, { force: true });
  } catch {
    rmSync(previousBodyPath, { force: true });
  }

  plan([
    "--payload", join(outDir, "review-payload.json"),
    "--existing", existingPath,
    "--out-dir", outDir,
    "--head", headSha,
    "--repo", repo,
    "--pr", prNumber,
    "--pending", "true",
  ]);

  const postPlan = readJsonFile<{ quietReview?: boolean; lineCount?: number; fileCount?: number }>(
    join(outDir, "post-plan.json"),
  );
  const quiet = postPlan.quietReview === true;
  const lineCount = postPlan.lineCount ?? 0;
  const fileCount = postPlan.fileCount ?? 0;
  let checklistBody = readJsonFile<{ body?: string }>(checklistPlanPath).body ?? "";
  let includeChecklist = readJsonFile<{ includeInBrief?: boolean }>(checklistPlanPath).includeInBrief === true;

  const quietSkip = quiet && prAction === "synchronize";
  if (quietSkip) {
    console.log("Nothing new to post on this push; leaving the earlier review in place.");
    if (usageCommentEnabled()) {
      postUsageComment({ outDir, repo, prNumber });
    }
  } else {
    writeFileSync(join(outDir, "file-posted.json"), "[]\n");
    if (lineCount !== 0) {
      const createErrPath = join(outDir, "create-review.err");
      const created = runGh([
        "api", "--method", "POST", `repos/${repo}/pulls/${prNumber}/reviews`,
        "--input", join(outDir, "review-create.json"),
      ]);
      writeFileSync(createErrPath, created.stderr);
      if (created.status === 0) {
        const response = JSON.parse(created.stdout) as { id?: number };
        reviewId = response.id ? String(response.id) : "";
        posted = true;
        pending = true;
        console.log(`Created pending review ${reviewId} with ${lineCount} line comment(s) and ${fileCount} file comment(s) to add.`);
        saveReviewComments(outDir, repo, prNumber, reviewId);
      } else {
        const errText = readFileSync(createErrPath, "utf8");
        const detail = errText.length > 0 ? errText.replace(/\n/g, " ") : "";
        console.log(`::warning::create-review failed${detail ? `: ${detail}` : ""}. Posting the overview as one issue comment instead.`);
        fallback([
          "--payload", join(outDir, "deduped-payload.json"),
          "--checklist", checklistPlanPath,
          "--out", join(outDir, "comment.md"),
        ]);
        fallbackMode = true;
      }
    } else {
      console.log("No line comments to post; the overview will be submitted as the review body.");
    }
    if (!fallbackMode && fileCount !== 0) {
      const failureCount = postFileComments(outDir, repo, prNumber);
      if (failureCount !== 0) {
        absorb([
          "--out-dir", outDir,
          "--failures", join(outDir, "file-comment-failures.json"),
          "--existing", existingPath,
          "--head", headSha,
          "--pending", "true",
        ]);
        checklistBody = readJsonFile<{ body?: string }>(checklistPlanPath).body ?? "";
        includeChecklist = readJsonFile<{ includeInBrief?: boolean }>(checklistPlanPath).includeInBrief === true;
      }
    }
    if (fallbackMode) {
      // Fallback: the overview goes into one editable issue comment with the checklist
      // section embedded, so report-back keeps an editable surface. comment.md already
      // contains that section; do not append the checklist plan a second time. The
      // publish step PATCHes this comment later with the final body (fix-brief link included).
      overview([
        "--body", join(outDir, "comment.md"),
        "--repo", repo,
        "--pr", prNumber,
        "--threads", existingPath,
        "--posted", join(outDir, "posted-comments.json"),
        ...(existsSync(previousBodyPath) ? ["--previous-body", previousBodyPath] : []),
        "--out", join(outDir, "overview-comment.json"),
      ]);
      const row = readJsonFile<{ body?: string }>(join(outDir, "overview-comment.json"));
      if (!postFallbackComment(outDir, repo, prNumber, row.body ?? "")) throw new SilentExit();
      const idPath = join(outDir, "pr-comment-id");
      const id = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";
      writeJsonFile(join(outDir, "checklist-comment.json"), {
        ...(id ? { id: Number(id) } : {}),
        body: readFileSync(join(outDir, "comment.md"), "utf8"),
      });
      console.log(`Published the overview as one issue comment ${id}.`);
    } else if (includeChecklist && checklistBody !== "") {
      ensureChecklistComment(outDir, repo, prNumber, existing, checklistBody);
    }
  }

  mergePostedComments(outDir);

  const result: PostResult = { posted, pending, fallback: fallbackMode, overview: !quietSkip, reviewId };
  writeFileSync(join(outDir, "post-result.env"), [
    `posted=${result.posted}`,
    `pending=${result.pending}`,
    `fallback=${result.fallback}`,
    `overview=${result.overview}`,
    `review_id=${result.reviewId}`,
    "",
  ].join("\n"));
  console.log(`Post step finished (posted=${posted} pending=${pending} review=${reviewId}).`);
  return result;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function main(): number {
  const outDir = process.argv[2];
  if (!outDir) {
    throw new Error("usage: post-review.ts OUT_DIR (env: REPO, PR_NUMBER, HEAD_SHA, PR_ACTION, GH_TOKEN)");
  }
  const result = postReview({
    outDir,
    repo: env("REPO"),
    prNumber: env("PR_NUMBER"),
    headSha: process.env.HEAD_SHA ?? "",
    prAction: process.env.PR_ACTION || "opened",
  });
  if (process.env.GITHUB_OUTPUT) {
    appendOutput("posted", String(result.posted));
    appendOutput("pending", String(result.pending));
    appendOutput("fallback", String(result.fallback));
    appendOutput("overview", String(result.overview));
    appendOutput("review_id", result.reviewId);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) {
    if (error instanceof SilentExit) {
      process.exitCode = error.code;
    } else {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
