#!/usr/bin/env node
/**
 * Create, update, and finish the single marked PR comment that shows review progress.
 * TypeScript port of scripts/progress-comment.sh and the composite action's
 * "Finish review progress" step, so every surface shares one implementation.
 *
 * CLI (environment-driven, used by action.yml):
 *   node --experimental-strip-types src/progress-comment.ts start
 *     env: REPO, PR_NUMBER, OUT_DIR (required), RUN_URL (optional)
 *     Exit 1 when a GitHub call failed, so the action can warn and continue.
 *   node --experimental-strip-types src/progress-comment.ts finish
 *     env: REPO, PR_NUMBER, OUT_DIR, RUN_URL, JOB_STATUS (required)
 *     Never fails the step: early exits and a ::warning:: on a failed PATCH, as before.
 */

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checklistSection } from "./post-plan.ts";
import { PROGRESS_MARKER } from "./progress.ts";
import { runGh } from "./shell.ts";

export interface ProgressCommentOptions {
  repo: string;
  prNumber: string;
  outDir: string;
  runUrl?: string;
  /**
   * Where non-fatal warnings go. Defaults to stderr; the local driver silences it,
   * matching the old script being run with 2>/dev/null.
   */
  warn?: (message: string) => void;
}

/** The progress body, in the exact format scripts/progress-comment.sh built. */
export function buildProgressBody(input: {
  scope: string;
  diffBytes: string;
  runUrl?: string;
  /** The previous comment's checklist section, appended like the old script's $(cat ...) did. */
  checklist?: string;
}): string {
  let body = `${PROGRESS_MARKER}\n## FixBrief AI review in progress\n\n`
    + "The review is running. It will update this comment as batches complete and replace it with the final status.\n\n"
    + `- Scope: \`${input.scope}\`\n`
    + `- Diff sent for review: \`${input.diffBytes}\` bytes\n\n`
    + (input.runUrl ? `[View workflow run](${input.runUrl})` : "");
  if (input.checklist !== undefined && input.checklist.length > 0) {
    // Command substitution stripped the checklist file's trailing newlines.
    body = `${body}\n\n${input.checklist.replace(/\n+$/, "")}`;
  }
  return body;
}

/**
 * Create or update the marked progress comment. Returns the comment id, or null when a
 * GitHub call failed (the old script exited non-zero in exactly those cases). When the
 * previous body or its checklist section cannot be read, the comment is left unchanged
 * but the id is still returned, matching the old script's warning paths.
 */
export function ensureProgressComment(options: ProgressCommentOptions): string | null {
  const { repo, prNumber, outDir } = options;
  const runUrl = options.runUrl ?? "";
  const warn = options.warn ?? ((message: string) => console.error(message));
  const previousBodyPath = join(outDir, "previous-body.md");
  const checklistPath = join(outDir, "progress-checklist.md");
  const idPath = join(outDir, "progress-comment-id");

  const scopePath = join(outDir, "scope.txt");
  const scope = existsSync(scopePath) ? readFileSync(scopePath, "utf8").trim() : "full";
  // wc -c on a missing pr.diff printed nothing (the old pipeline's || echo 0 never
  // fired), so the body embedded an empty string; pr.diff exists on every real path.
  const diffPath = join(outDir, "pr.diff");
  const diffBytes = existsSync(diffPath) ? String(statSync(diffPath).size) : "";

  const base = { scope, diffBytes, runUrl };
  let body = buildProgressBody(base);

  // Last marked comment wins, as with the old --jq ... | tail -n 1 pipeline. A failed
  // listing meant "no existing comment" (the old pipeline ended in || true).
  const listed = runGh([
    "api", "--paginate", `repos/${repo}/issues/${prNumber}/comments`,
    "--jq", `.[] | select(.body | contains("${PROGRESS_MARKER}")) | .id`,
  ]);
  let existing = "";
  if (listed.status === 0) {
    const ids = listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    existing = ids.length ? ids[ids.length - 1] : "";
  }

  if (existing) {
    const previous = runGh(["api", `repos/${repo}/issues/comments/${existing}`, "--jq", ".body"]);
    if (previous.status === 0) {
      // Save the previous overview before this run's progress replaces it, so the
      // final comment can tell which listed findings resolved since the last review.
      writeFileSync(previousBodyPath, previous.stdout);
      let section: string | undefined;
      let extractFailed = false;
      try {
        checklistSection(["--body", previousBodyPath, "--out", checklistPath]);
        const raw = existsSync(checklistPath) ? readFileSync(checklistPath, "utf8") : "";
        if (raw.length > 0) section = raw;
      } catch {
        extractFailed = true;
      }
      if (extractFailed) {
        // Keep the previous checklist section (with any agent notes) in the progress
        // body, so an interrupted or failed run does not lose it. When preservation
        // fails, leave the comment unchanged rather than dropping the checklist.
        warn("warning: could not extract the previous checklist; leaving the comment unchanged.");
      } else {
        body = buildProgressBody({ ...base, checklist: section });
        const patched = runGh([
          "api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing}`, "-f", `body=${body}`,
        ]);
        if (patched.status !== 0) return null;
      }
    } else {
      rmSync(previousBodyPath, { force: true });
      warn("warning: could not read the previous comment; leaving it unchanged.");
    }
  } else {
    rmSync(previousBodyPath, { force: true });
    const created = runGh([
      "api", "--method", "POST", `repos/${repo}/issues/${prNumber}/comments`,
      "-f", `body=${body}`, "--jq", ".id",
    ]);
    if (created.status !== 0) return null;
    existing = created.stdout.trim();
  }

  writeFileSync(idPath, `${existing}\n`);
  console.log(`Progress comment: ${existing}`);
  return existing;
}

/** The final status body, in the exact format the action's finish step built. */
export function buildFinishBody(input: { jobStatus: string; runUrl?: string }): string {
  const runUrl = input.runUrl ?? "";
  if (input.jobStatus === "success") {
    return `${PROGRESS_MARKER}\n## FixBrief AI review complete\n\n`
      + "The review finished. See the review above and the workflow run for details.\n\n"
      + `[View workflow run](${runUrl})`;
  }
  return `${PROGRESS_MARKER}\n## FixBrief AI review failed\n\n`
    + `The review workflow finished with status \`${input.jobStatus}\`. Check the logs for details.\n\n`
    + `[View workflow run](${runUrl})`;
}

/**
 * Patch the progress comment with the final status. Never throws: the old step treated
 * every outcome as non-fatal (early exits, and a ::warning:: when the PATCH failed).
 */
export function finishProgressComment(options: ProgressCommentOptions & { jobStatus: string }): void {
  const { repo, outDir } = options;
  const idPath = join(outDir, "progress-comment-id");
  const id = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";
  if (!id) return;
  // The single PR comment already carries the full review; do not overwrite it.
  if (existsSync(join(outDir, "overview-posted"))) return;
  const body = buildFinishBody({ jobStatus: options.jobStatus, runUrl: options.runUrl });
  const patched = runGh(["api", "--method", "PATCH", `repos/${repo}/issues/comments/${id}`, "-f", `body=${body}`]);
  if (patched.status !== 0) console.log("::warning::Could not finish the review progress comment.");
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function main(): number {
  const command = process.argv[2];
  if (command === "start") {
    const id = ensureProgressComment({
      repo: env("REPO"),
      prNumber: env("PR_NUMBER"),
      outDir: env("OUT_DIR"),
      runUrl: process.env.RUN_URL ?? "",
    });
    return id === null ? 1 : 0;
  }
  if (command === "finish") {
    finishProgressComment({
      repo: env("REPO"),
      prNumber: env("PR_NUMBER"),
      outDir: env("OUT_DIR"),
      runUrl: env("RUN_URL"),
      jobStatus: env("JOB_STATUS"),
    });
    return 0;
  }
  throw new Error("usage: progress-comment.ts start|finish (env: REPO, PR_NUMBER, OUT_DIR, RUN_URL, JOB_STATUS)");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
