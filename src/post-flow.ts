#!/usr/bin/env node
/**
 * The single-comment overview and review-submit flow, shared by the composite action
 * (src/action-steps.ts publish) and the local driver (scripts/review-pr.ts --post).
 * Replaces the build_overview / publish_overview / submit blocks that used to be
 * duplicated inline in action.yml, scripts/review-pr.sh, and scripts/review-pr.ps1.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { overview as runOverviewPlan, reviewBody as runReviewBodyPlan } from "./post-plan.ts";
import { readJsonFile, runGh } from "./shell.ts";

export interface FlowOptions {
  outDir: string;
  repo: string;
  pr: string;
  /** The pending review id; empty when create-review failed or nothing was posted. */
  reviewId: string;
  briefUrl?: string;
  /** The payload to build the overview from (deduped-payload.json when present). */
  payloadPath: string;
  /** The file holding the single PR comment id (pr-comment-id, else progress-comment-id). */
  commentIdFile: string;
}

/** The payload the overview is built from: the deduped one when present. */
export function resolvePayloadPath(outDir: string, fallbackPayloadPath: string): string {
  const deduped = join(outDir, "deduped-payload.json");
  return existsSync(deduped) ? deduped : fallbackPayloadPath;
}

/** The comment-id file the overview targets: pr-comment-id when present, else the progress comment. */
export function resolveCommentIdFile(outDir: string): string {
  const prCommentId = join(outDir, "pr-comment-id");
  return existsSync(prCommentId) ? prCommentId : join(outDir, "progress-comment-id");
}

/**
 * Assemble overview-comment.json via post-plan's overview command. When create-review
 * failed (no reviewId) and comment.md exists, that body is used directly; otherwise the
 * payload plus checklist plan. withInline appends the pending review's own findings
 * verbatim (used when the review submit failed and the review is about to be deleted).
 */
export function buildOverview(options: FlowOptions & { withInline?: boolean }): void {
  const { outDir, repo, pr, reviewId } = options;
  const args = [
    "--brief-url", options.briefUrl ?? "",
    "--repo", repo,
    "--pr", pr,
    "--threads", join(outDir, "existing-review.json"),
    "--posted", join(outDir, "posted-comments.json"),
    "--progress-id", options.commentIdFile,
    "--out", join(outDir, "overview-comment.json"),
  ];
  // previous-body.md was saved by the progress step before this run replaced the
  // comment, so resolved findings can be told apart from unlisted ones.
  const previousBody = join(outDir, "previous-body.md");
  if (existsSync(previousBody)) args.push("--previous-body", previousBody);
  if (!reviewId && existsSync(join(outDir, "comment.md"))) {
    // create-review failed; comment.md already holds the overview and the checklist.
    runOverviewPlan(["--body", join(outDir, "comment.md"), ...args]);
    return;
  }
  if (options.withInline) {
    // The pending review's own comments are appended verbatim; exclude them from the
    // open-findings list because the review is deleted afterwards.
    args.push("--with-inline", "--drop-posted", join(outDir, "review-comments.json"));
  }
  runOverviewPlan([
    "--payload", options.payloadPath,
    "--checklist", join(outDir, "checklist-plan.json"),
    ...args,
  ]);
}

/**
 * PATCH the built overview into the single PR comment, or post a new comment when the
 * id is missing or the PATCH fails. Returns false when the comment could not be published.
 */
export function publishOverview(options: { outDir: string; repo: string; pr: string }): boolean {
  const { outDir, repo, pr } = options;
  const row = readJsonFile<{ id?: number; body?: string }>(join(outDir, "overview-comment.json"));
  const bodyPath = join(outDir, "overview-body.md");
  writeFileSync(bodyPath, row.body ?? "");
  const prCommentIdPath = join(outDir, "pr-comment-id");
  if (row.id) writeFileSync(prCommentIdPath, String(row.id));
  const issueCommentPath = join(outDir, "issue-comment.json");
  writeFileSync(issueCommentPath, JSON.stringify({ body: readFileSync(bodyPath, "utf8") }));
  const id = existsSync(prCommentIdPath) ? readFileSync(prCommentIdPath, "utf8").trim() : "";
  if (id) {
    const patched = runGh([
      "api", "--method", "PATCH", `repos/${repo}/issues/comments/${id}`, "--input", issueCommentPath,
    ]);
    if (patched.status === 0) {
      console.log(`Updated the review comment ${id}.`);
      return true;
    }
    console.log(`::warning::Could not update review comment ${id}; posting a new comment instead.`);
  }
  const created = runGh([
    "api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`,
    "--input", issueCommentPath, "--jq", ".id",
  ]);
  if (created.status !== 0) return false;
  const newId = created.stdout.trim();
  writeFileSync(prCommentIdPath, `${newId}\n`);
  console.log(`Posted the review comment ${newId}.`);
  return true;
}

export type SubmitStatus = "submitted" | "moved" | "error";

/**
 * Submit the pending review with its inline threads and a one-line pointer to the
 * single PR comment. GitHub requires a non-empty body on COMMENT reviews, so the
 * review cannot be bodyless; the marked comment carries the whole summary. When the
 * submit fails, the review's inline findings are moved into the review comment and
 * the review is deleted; "error" means that fallback publish failed too, so the
 * pending review was kept. Callers only invoke this with a reviewId.
 */
export function submitReview(options: FlowOptions): SubmitStatus {
  const { outDir, repo, pr, reviewId } = options;
  const prCommentIdPath = join(outDir, "pr-comment-id");
  const commentId = existsSync(prCommentIdPath) ? readFileSync(prCommentIdPath, "utf8").trim() : "";
  const submitArgs = ["--out", join(outDir, "review-submit.json")];
  if (commentId) {
    submitArgs.push("--comment-url", `https://github.com/${repo}/pull/${pr}#issuecomment-${commentId}`);
  }
  runReviewBodyPlan(submitArgs);
  const submitted = runGh([
    "api", "--method", "POST", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`,
    "--input", join(outDir, "review-submit.json"),
  ]);
  writeFileSync(join(outDir, "submit.out"), submitted.stdout);
  writeFileSync(join(outDir, "submit.err"), submitted.stderr);
  if (submitted.status === 0) {
    console.log(`Submitted review ${reviewId} with its inline threads.`);
    return "submitted";
  }
  const detail = submitted.stderr.replace(/\n/g, " ").trim();
  console.log(`::warning::Could not submit the pending review${detail ? ` (${detail})` : ""}; moving its inline findings into the review comment`);
  try {
    buildOverview({ ...options, withInline: true });
  } catch {
    return "error";
  }
  if (!publishOverview(options)) return "error";
  runGh(["api", "--method", "DELETE", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`]);
  return "moved";
}
