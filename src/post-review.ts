#!/usr/bin/env node
/**
 * Post the review payload in OUT as review threads, file comments, and one PR comment.
 * TypeScript port of scripts/post-review.sh; the composite action (via this CLI) and
 * scripts/review-pr.ts (via postReview()) share this single implementation.
 *
 * The single PR comment (the progress comment) later carries the overview and the
 * checklist section; the review itself is submitted with inline threads only.
 *
 * CLI: node --experimental-strip-types src/post-review.ts OUT_DIR
 * Env: REPO, PR_NUMBER (required), HEAD_SHA, PR_ACTION (opened|synchronize|reopened), GH_TOKEN.
 * Writes OUT/post-result.env (posted, pending, fallback, overview, review_id),
 * posted-comments.json, and checklist-comment.json when the brief should update the
 * single PR comment; appends the same five outputs to $GITHUB_OUTPUT inside Actions.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readExistingReview } from "./github-threads.ts";
import { absorb, fallback, overview, plan } from "./post-plan.ts";
import { appendOutput, readJsonFile, runGh, SilentExit, writeJsonFile } from "./shell.ts";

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

/** checklist-comment.json: the single checklist issue comment the report-back brief edits. */
function writeChecklistFile(outDir: string, id: string, bodyFile: string): void {
  const body = readFileSync(bodyFile, "utf8");
  const numeric = Number(id);
  writeJsonFile(join(outDir, "checklist-comment.json"), {
    ...(Number.isFinite(numeric) && numeric > 0 ? { id: numeric } : {}),
    body,
  });
}

interface PublishPrCommentResult {
  ok: boolean;
  progressId: string;
}

/**
 * Publish a body into the single PR comment: PATCH the progress comment when it
 * exists, otherwise create one (already marked) so later steps can reuse it.
 */
function publishPrComment(
  outDir: string, repo: string, prNumber: string, progressId: string, bodyFile: string,
): PublishPrCommentResult {
  const issueCommentPath = join(outDir, "issue-comment.json");
  writeFileSync(issueCommentPath, JSON.stringify({ body: readFileSync(bodyFile, "utf8") }));
  if (progressId) {
    const patched = runGh([
      "api", "--method", "PATCH", `repos/${repo}/issues/comments/${progressId}`, "--input", issueCommentPath,
    ]);
    if (patched.status === 0) {
      writeFileSync(join(outDir, "pr-comment-id"), `${progressId}\n`);
      return { ok: true, progressId };
    }
    console.log(`::warning::Could not update PR comment ${progressId}.`);
    return { ok: false, progressId };
  }
  const created = runGh([
    "api", "--method", "POST", `repos/${repo}/issues/${prNumber}/comments`,
    "--input", issueCommentPath, "--jq", ".id",
  ]);
  if (created.status === 0) {
    const newId = created.stdout.trim();
    writeFileSync(join(outDir, "progress-comment-id"), `${newId}\n`);
    writeFileSync(join(outDir, "pr-comment-id"), `${newId}\n`);
    return { ok: true, progressId: newId };
  }
  console.log("::warning::Could not create the PR comment.");
  return { ok: false, progressId };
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

/**
 * Run the posting flow. Throws (or raises SilentExit) where the old script would have
 * exited non-zero under set -e; post-result.env is only written on success, as before.
 */
export function postReview(options: PostReviewOptions): PostResult {
  const { outDir, repo, prNumber } = options;
  const headSha = options.headSha ?? "";
  const prAction = options.prAction || "opened";
  const progressIdPath = join(outDir, "progress-comment-id");
  const checklistPlanPath = join(outDir, "checklist-plan.json");

  let posted = false;
  let pending = false;
  let reviewId = "";
  let fallbackMode = false;

  writeFileSync(join(outDir, "posted-comments.json"), "[]\n");
  writeFileSync(join(outDir, "file-comment-failures.json"), "[]\n");
  rmSync(join(outDir, "checklist-comment.json"), { force: true });

  let progressId = existsSync(progressIdPath) ? readFileSync(progressIdPath, "utf8").trim() : "";

  const existingPath = join(outDir, "existing-review.json");
  try {
    const review = readExistingReview(repo, Number(prNumber));
    writeJsonFile(existingPath, review);
    console.log(`Fetched ${review.threads.length} review thread(s)${review.checklist ? ` and checklist comment ${review.checklist.id}` : ""}.`);
  } catch {
    console.log("::warning::Could not read existing review threads; posting without dedupe.");
    writeFileSync(existingPath, '{"threads":[],"checklist":null}\n');
  }

  plan([
    "--payload", join(outDir, "review-payload.json"),
    "--existing", existingPath,
    "--out-dir", outDir,
    "--head", headSha,
    "--repo", repo,
    "--pr", prNumber,
    "--progress-id", progressIdPath,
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

  if (quiet && prAction === "synchronize") {
    console.log("Nothing new to post on this push; leaving the earlier review in place.");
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
        console.log(`::warning::create-review failed${detail ? `: ${detail}` : ""}. Posting the overview as the single PR comment instead.`);
        fallback([
          "--payload", join(outDir, "deduped-payload.json"),
          "--checklist", checklistPlanPath,
          "--out", join(outDir, "comment.md"),
        ]);
        fallbackMode = true;
      }
    } else {
      console.log("No line comments to post; the overview will be published as the single PR comment.");
    }
    if (!fallbackMode && fileCount !== 0) {
      const failureCount = postFileComments(outDir, repo, prNumber);
      if (failureCount !== 0) {
        absorb([
          "--out-dir", outDir,
          "--failures", join(outDir, "file-comment-failures.json"),
          "--existing", existingPath,
          "--head", headSha,
          "--progress-id", progressIdPath,
          "--pending", "true",
        ]);
        checklistBody = readJsonFile<{ body?: string }>(checklistPlanPath).body ?? "";
        includeChecklist = readJsonFile<{ includeInBrief?: boolean }>(checklistPlanPath).includeInBrief === true;
      }
    }
    if (fallbackMode) {
      // The overview comment also carries the checklist; attach-replies edits this comment.
      overview([
        "--body", join(outDir, "comment.md"),
        "--progress-id", progressIdPath,
        "--out", join(outDir, "overview-comment.json"),
      ]);
      const row = readJsonFile<{ body?: string }>(join(outDir, "overview-comment.json"));
      const fallbackBodyPath = join(outDir, "fallback-body.md");
      writeFileSync(fallbackBodyPath, row.body ?? "");
      const published = publishPrComment(outDir, repo, prNumber, progressId, fallbackBodyPath);
      if (!published.ok) throw new SilentExit();
      progressId = published.progressId;
      writeChecklistFile(outDir, progressId, join(outDir, "comment.md"));
      console.log(`Published the overview as the single PR comment ${progressId}.`);
    } else if (includeChecklist && checklistBody !== "") {
      if (!progressId) {
        // The progress comment was never created; publish the single PR comment now so
        // the report-back brief can target it by id (the submit step updates it later).
        overview([
          "--payload", join(outDir, "deduped-payload.json"),
          "--checklist", checklistPlanPath,
          "--progress-id", progressIdPath,
          "--out", join(outDir, "overview-comment.json"),
        ]);
        const row = readJsonFile<{ body?: string }>(join(outDir, "overview-comment.json"));
        const earlyPath = join(outDir, "overview-early.md");
        writeFileSync(earlyPath, row.body ?? "");
        const published = publishPrComment(outDir, repo, prNumber, progressId, earlyPath);
        progressId = published.progressId;
        if (!published.ok) {
          console.log("::warning::Could not create the PR comment; the checklist report-back will post its own comment.");
        }
      }
      const checklistBodyPath = join(outDir, "checklist-body.md");
      writeFileSync(checklistBodyPath, checklistBody);
      writeChecklistFile(outDir, progressId, checklistBodyPath);
    }
  }

  mergePostedComments(outDir);

  const result: PostResult = { posted, pending, fallback: fallbackMode, overview: true, reviewId };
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
