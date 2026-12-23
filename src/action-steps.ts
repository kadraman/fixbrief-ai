#!/usr/bin/env node
/**
 * Glue for the composite action's steps that used to be inline bash in action.yml:
 *   run-review  compute REVIEW_SCOPE, run the engine, write the step outputs
 *   attach      attach the fix-brief report-back commands
 *   publish     build the overview and submit it as the review body (or fallback comment)
 * All environment-driven, so action.yml keeps only one-line node invocations.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAttachReplies } from "./attach-replies.ts";
import {
  buildOverview, postFallbackComment, publishBodyOnlyReview, submitReview,
} from "./post-flow.ts";
import { appendOutput, readJsonFile, run, runNodeScript } from "./shell.ts";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ENGINE = join(MODULE_DIR, "fixbrief-ai.ts");

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function outDir(): string {
  return join(env("RUNNER_TEMP"), "fixbrief-ai");
}

/**
 * The REVIEW_SCOPE footer line. `shorten` maps a full SHA to its short form
 * (git rev-parse --short, falling back to the first 7 characters).
 */
export function computeReviewScope(input: {
  scope: string;
  beforeSha?: string;
  baseRef: string;
  shorten: (sha: string) => string;
}): string {
  if (input.scope === "incremental" && input.beforeSha) {
    return `Reviewed changes since ${input.shorten(input.beforeSha)} (incremental push), not the full pull request.`;
  }
  return `Reviewed the full pull request diff against origin/${input.baseRef}.`;
}

function gitShortSha(sha: string): string {
  const result = run("git", ["rev-parse", "--short", sha]);
  const short = result.stdout.trim();
  return result.status === 0 && short ? short : sha.slice(0, 7);
}

/** The action's "Run review" step. */
function runReview(): number {
  const out = outDir();
  const scopePath = join(out, "scope.txt");
  const scope = existsSync(scopePath) ? readFileSync(scopePath, "utf8").trim() : "full";
  // Use the PR head commit's relation to the base, never HEAD: on pull_request events
  // HEAD is GitHub's synthetic merge of the PR into the base.
  process.env.REVIEW_SCOPE = computeReviewScope({
    scope,
    beforeSha: process.env.BEFORE_SHA,
    baseRef: env("BASE_REF"),
    shorten: gitShortSha,
  });
  const code = runNodeScript(ENGINE, ["--diff", join(out, "pr.diff"), "--out-dir", out]);
  if (code !== 0) return code;
  appendOutput("review_path", join(out, "review.md"));
  const briefPath = join(out, "fix-brief.md");
  if (existsSync(briefPath)) {
    appendOutput("has_brief", "true");
    appendOutput("brief_path", briefPath);
  }
  appendOutput("review_payload_path", join(out, "review-payload.json"));
  return 0;
}

/** The action's "Attach fix-brief report-back" step. */
function attach(): number {
  const out = outDir();
  const targets = join(out, "fix-brief-targets.json");
  const comments = join(out, "posted-comments.json");
  if (!existsSync(comments)) writeFileSync(comments, "[]\n");
  if (!existsSync(targets)) {
    console.log("No fix-brief-targets.json; skipping report-back attach.");
    return 0;
  }
  const args: Record<string, string> = { brief: env("BRIEF_PATH"), targets, comments };
  const checklist = join(out, "checklist-comment.json");
  if (existsSync(checklist)) args.checklist = checklist;
  return runAttachReplies(args);
}

/**
 * The action's "Submit the review with its overview body" step. The overview lives in
 * the review body (Copilot-style); issue comments appear only as fallbacks. Three cases:
 * a pending review to submit, a fallback issue comment to update, or a review to create
 * directly with the overview body (rounds with no line comments).
 */
function publish(): number {
  const out = outDir();
  const reviewId = process.env.REVIEW_ID ?? "";
  const fallbackMode = process.env.FALLBACK === "true";
  // PAYLOAD falls back to REVIEW_PAYLOAD only when the deduped payload is missing,
  // so REVIEW_PAYLOAD is read lazily, like the old step's set -u reference.
  const dedupedPath = join(out, "deduped-payload.json");
  const options = {
    outDir: out,
    repo: env("REPO"),
    pr: env("PR_NUMBER"),
    reviewId,
    briefUrl: process.env.BRIEF_URL ?? "",
    payloadPath: existsSync(dedupedPath) ? dedupedPath : env("REVIEW_PAYLOAD"),
    embedChecklist: fallbackMode,
  };
  buildOverview(options);
  if (reviewId) {
    const status = submitReview(options);
    if (status === "error") return 1;
    return 0;
  }
  const body = readJsonFile<{ body?: string }>(join(out, "overview-comment.json")).body ?? "";
  if (fallbackMode) {
    // PATCH the fallback comment with the final overview (fix-brief link included).
    if (!postFallbackComment(out, options.repo, options.pr, body)) return 1;
    return 0;
  }
  if (!publishBodyOnlyReview(options)) return 1;
  return 0;
}

function main(): number {
  const command = process.argv[2];
  if (command === "run-review") return runReview();
  if (command === "attach") return attach();
  if (command === "publish") return publish();
  throw new Error("usage: action-steps.ts run-review|attach|publish");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
