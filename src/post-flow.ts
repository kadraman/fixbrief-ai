#!/usr/bin/env node
/**
 * The overview and review-submit flow, shared by the composite action
 * (src/action-steps.ts publish) and the local driver (scripts/review-pr.ts --post).
 *
 * Copilot-style layout: the overview lives in the submitted review's body and no
 * summary comment is posted. Issue comments appear only as fallbacks (create-review
 * or submit failure) or as the on-demand checklist comment that src/post-review.ts
 * creates for findings that could not be attached to a review thread.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { overview as runOverviewPlan } from "./post-plan.ts";
import { readJsonFile, runGh, writeJsonFile } from "./shell.ts";

export type GhRunner = typeof runGh;

export interface FlowOptions {
  outDir: string;
  repo: string;
  pr: string;
  /** The pending review id; empty when no pending review exists (no line comments, or create-review failed). */
  reviewId: string;
  briefUrl?: string;
  /** The payload to build the overview from (deduped-payload.json when present). */
  payloadPath: string;
  /** Embed the checklist section (editable fallback comment) instead of linking to the checklist comment. */
  embedChecklist?: boolean;
  /** Optional GitHub CLI runner, injectable for portable tests; defaults to runGh. */
  gh?: GhRunner;
}

/** The payload the overview is built from: the deduped one when present. */
export function resolvePayloadPath(outDir: string, fallbackPayloadPath: string): string {
  const deduped = join(outDir, "deduped-payload.json");
  return existsSync(deduped) ? deduped : fallbackPayloadPath;
}

/** The checklist comment URL, when post-review created or reused a checklist comment. */
function checklistUrl(outDir: string, repo: string, pr: string): string | undefined {
  const path = join(outDir, "checklist-comment.json");
  if (!existsSync(path)) return undefined;
  const ref = readJsonFile<{ id?: number }>(path);
  return ref.id ? `https://github.com/${repo}/pull/${pr}#issuecomment-${ref.id}` : undefined;
}

function readOverviewBody(outDir: string): string {
  return readJsonFile<{ body?: string }>(join(outDir, "overview-comment.json")).body ?? "";
}

/**
 * Assemble overview-comment.json via post-plan's overview command. When create-review
 * failed (no reviewId, fallback mode) and comment.md exists, that body is used directly;
 * otherwise the payload is used. withInline appends the pending review's own findings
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
    "--out", join(outDir, "overview-comment.json"),
  ];
  // previous-body.md holds the previous round's review body (written by post-review),
  // so resolved findings can be told apart from unlisted ones.
  const previousBody = join(outDir, "previous-body.md");
  if (existsSync(previousBody)) args.push("--previous-body", previousBody);
  if (!reviewId && options.embedChecklist && existsSync(join(outDir, "comment.md"))) {
    // create-review failed; comment.md already holds the overview and the checklist.
    // Do not append either checklist form again when republishing this body. Requiring
    // fallback mode also keeps a stale comment.md from overriding a later body-only run.
    runOverviewPlan(["--body", join(outDir, "comment.md"), ...args]);
    return;
  }
  if (options.embedChecklist) {
    args.push("--checklist", join(outDir, "checklist-plan.json"));
  } else {
    const url = checklistUrl(outDir, repo, pr);
    if (url) args.push("--checklist-url", url);
  }
  if (options.withInline) {
    // The pending review's own comments are appended verbatim; exclude them from the
    // open-findings list because the review is deleted afterwards.
    args.push("--with-inline", "--drop-posted", join(outDir, "review-comments.json"));
  }
  runOverviewPlan(["--payload", options.payloadPath, ...args]);
}

/**
 * Post or update the single fallback issue comment (create-review or submit failure).
 * Issue comments are editable, so the publish step can add the fix-brief link later.
 */
export function postFallbackComment(
  outDir: string, repo: string, pr: string, body: string, gh: GhRunner = runGh,
): boolean {
  const idPath = join(outDir, "pr-comment-id");
  const existing = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";
  if (existing) {
    const patched = gh(["api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing}`, "-f", `body=${body}`]);
    if (patched.status === 0) {
      console.log(`Updated the review comment ${existing}.`);
      return true;
    }
    console.log(`::warning::Could not update review comment ${existing}; posting a new comment instead.`);
  }
  const created = gh([
    "api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`, "--jq", ".id",
  ]);
  if (created.status !== 0) return false;
  const id = created.stdout.trim();
  writeFileSync(idPath, `${id}\n`);
  console.log(`Posted the review comment ${id}.`);
  return true;
}

export type SubmitStatus = "submitted" | "moved" | "error";

/**
 * Submit the pending review with its inline threads and the overview body. When the
 * submit fails, the review's inline findings are moved into one fallback issue comment
 * and the review is deleted; "error" means that fallback publish failed too, so the
 * pending review was kept. Callers only invoke this with a reviewId.
 */
export function submitReview(options: FlowOptions): SubmitStatus {
  const { outDir, repo, pr, reviewId } = options;
  const gh = options.gh ?? runGh;
  writeJsonFile(join(outDir, "review-submit.json"), { event: "COMMENT", body: readOverviewBody(outDir) });
  const submitted = gh([
    "api", "--method", "POST", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`,
    "--input", join(outDir, "review-submit.json"),
  ]);
  writeFileSync(join(outDir, "submit.out"), submitted.stdout);
  writeFileSync(join(outDir, "submit.err"), submitted.stderr);
  if (submitted.status === 0) {
    console.log(`Submitted review ${reviewId} with its inline threads and overview body.`);
    return "submitted";
  }
  const detail = submitted.stderr.replace(/\n/g, " ").trim();
  console.log(`::warning::Could not submit the pending review${detail ? ` (${detail})` : ""}; moving its inline findings into one issue comment`);
  try {
    buildOverview({ ...options, withInline: true, embedChecklist: true });
  } catch {
    return "error";
  }
  if (!postFallbackComment(outDir, repo, pr, readOverviewBody(outDir), gh)) return "error";
  gh(["api", "--method", "DELETE", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`]);
  return "moved";
}

/**
 * Create and submit a review that carries only the overview body — rounds with no line
 * comments still get a review, like Copilot's "no open issues" reviews. GitHub requires
 * a non-empty body on COMMENT reviews, which the overview provides. Returns the new
 * review id, or null on failure.
 */
export function createReviewWithBody(options: FlowOptions): string | null {
  const { outDir, repo, pr } = options;
  const gh = options.gh ?? runGh;
  const requestPath = join(outDir, "review-create-body.json");
  writeJsonFile(requestPath, { event: "COMMENT", body: readOverviewBody(outDir) });
  const created = gh(["api", "--method", "POST", `repos/${repo}/pulls/${pr}/reviews`, "--input", requestPath]);
  writeFileSync(join(outDir, "submit.out"), created.stdout);
  writeFileSync(join(outDir, "submit.err"), created.stderr);
  if (created.status !== 0) {
    const detail = created.stderr.replace(/\n/g, " ").trim();
    console.log(`::warning::Could not create the review with its overview body${detail ? ` (${detail})` : ""}`);
    return null;
  }
  const response = JSON.parse(created.stdout) as { id?: number };
  const id = response.id ? String(response.id) : "";
  if (!id) return null;
  console.log(`Submitted review ${id} with its overview body.`);
  return id;
}

/**
 * Publish a round with no line comments. If direct review creation fails, post the
 * already assembled overview as one editable issue comment. In particular, do not
 * rebuild it with an embedded checklist: report-back may already target the linked
 * checklist comment, and copying the section would leave two competing surfaces.
 * Returns true when either the review or the fallback comment was published.
 */
export function publishBodyOnlyReview(options: FlowOptions): boolean {
  if (createReviewWithBody(options)) return true;
  return postFallbackComment(options.outDir, options.repo, options.pr, readOverviewBody(options.outDir), options.gh);
}
