#!/usr/bin/env node
/**
 * Opt-in usage comment for quiet synchronize runs (#30).
 *
 * When `usage-comment` is enabled and a synchronize run would otherwise be quiet
 * (no new findings, no checklist change), one issue comment carries the run's
 * approximate token usage, provider/model, review scope, and workflow run link.
 * The comment is matched by the stable `<!-- fixbrief-ai-usage -->` marker: the
 * first opted-in quiet run creates it, later quiet runs PATCH the same comment.
 * Runs with findings never create a usage comment; the default (opt-out) leaves
 * quiet posting untouched.
 *
 * Failure and concurrency rules:
 * - Every run scans PR issue comments for the marker (Actions runners are fresh
 *   per run, so no local state is trusted). A failed scan means the existing
 *   state is unknown: the run skips publishing rather than risk a duplicate.
 * - Inside Actions the body embeds `<!-- fixbrief-ai-usage-run: N -->` with the
 *   workflow run id. When the existing comment belongs to a newer run, the
 *   update is skipped so an older run finishing late cannot overwrite newer
 *   usage data in the usual sequential case.
 * - A failed PATCH never falls back to POST (that could duplicate the comment);
 *   only an HTTP 404 (the comment was deleted since the scan) leads to a fresh
 *   POST.
 * - Ordering is best-effort, not guaranteed: the run-id check and the PATCH are
 *   not atomic (the GitHub API has no conditional update), so two runs that scan
 *   before either updates can still race, and simultaneous first-time runs can
 *   both create the comment. A per-PR `concurrency` group is NOT the remedy:
 *   GitHub cancels pending runs in a group when a new run queues (even with
 *   cancel-in-progress: false), and a canceled synchronize run's incremental
 *   range would never be reviewed. See docs/usage.md and AGENTS.md.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { USAGE_MARKER } from "./findings.ts";
import { runGh, readJsonFile, type RunResult } from "./shell.ts";
import { formatUsageCommentBody, type UsageSummary } from "./usage.ts";

export type GhRunner = (args: string[], options?: { input?: string }) => RunResult;

export interface UsageCommentOptions {
  outDir: string;
  repo: string;
  prNumber: string;
  /** Injectable for portable tests; defaults to runGh. */
  gh?: GhRunner;
}

interface IssueCommentRow {
  id?: number;
  body?: string;
}

/** Prefix of the hidden run-ordering marker embedded in the usage comment body. */
export const USAGE_RUN_MARKER_PREFIX = "<!-- fixbrief-ai-usage-run:";

const USAGE_RUN_MARKER_PATTERN = /<!-- fixbrief-ai-usage-run:\s*(\d+)\s*-->/;

/**
 * `gh api --paginate` output varies by gh version: older gh prints one JSON array
 * per page with no separator, newer gh merges all pages into a single array.
 * Scanning top-level arrays parses both formats (same approach as github-threads.ts).
 * Returns the rows plus how many top-level arrays were found; a successful
 * `gh api --paginate` listing always prints at least one array (an empty page
 * is `[]`), so zero arrays means the output cannot be trusted.
 */
function parseJsonArrays<T>(text: string): { rows: T[]; arraysFound: number } {
  const rows: T[] = [];
  let arraysFound = 0;
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "[") { if (depth === 0) start = i; depth++; }
    else if (ch === "]") {
      depth--;
      if (depth === 0 && start >= 0) {
        const page = JSON.parse(text.slice(start, i + 1)) as T[];
        rows.push(...page);
        arraysFound++;
        start = -1;
      }
    }
  }
  return { rows, arraysFound };
}

/** Find the existing usage comment by scanning PR issue comments for the marker. */
export function findUsageComment(rows: IssueCommentRow[]): { id: number; body: string } | null {
  let found: { id: number; body: string } | null = null;
  for (const row of rows) {
    if (!row.id || !row.body?.includes(USAGE_MARKER)) continue;
    if (!found || row.id > found.id) found = { id: row.id, body: row.body };
  }
  return found;
}

/** The run id embedded in a usage comment body, or null when absent/invalid. */
export function usageCommentRunId(body: string): number | null {
  const match = USAGE_RUN_MARKER_PATTERN.exec(body);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isFinite(id) ? id : null;
}

export type UsageCommentScan =
  | { status: "error" }
  | { status: "ok"; comment: { id: number; body: string } | null };

/**
 * Scan PR issue comments for the usage marker. "error" is distinct from "no
 * match": when the listing fails or is unparseable the existing state is
 * unknown, and publishing anyway could duplicate an existing comment.
 */
function scanUsageComment(repo: string, prNumber: string, gh: GhRunner): UsageCommentScan {
  const raw = gh(["api", "--paginate", `repos/${repo}/issues/${prNumber}/comments`]);
  if (raw.status !== 0) return { status: "error" };
  try {
    const parsed = parseJsonArrays<IssueCommentRow>(raw.stdout);
    if (parsed.arraysFound === 0) return { status: "error" };
    return { status: "ok", comment: findUsageComment(parsed.rows) };
  } catch {
    return { status: "error" };
  }
}

interface FindingsFile {
  provider?: string;
  model?: string;
  reviewScope?: string | null;
  usage?: UsageSummary;
  cost?: { totalCost?: number | null; complete?: boolean } | null;
}

function readFindings(outDir: string): FindingsFile {
  const path = join(outDir, "findings.json");
  if (!existsSync(path)) return {};
  try {
    return readJsonFile<FindingsFile>(path);
  } catch {
    return {};
  }
}

function workflowRunUrl(): string | undefined {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  if (!server || !repo || !runId) return undefined;
  return `${server}/${repo}/actions/runs/${runId}`;
}

/** The current Actions workflow run id, or null outside Actions / when invalid. */
function currentRunId(): number | null {
  const raw = process.env.GITHUB_RUN_ID;
  if (!raw) return null;
  const id = Number(raw);
  return Number.isFinite(id) ? id : null;
}

function isHttp404(result: RunResult): boolean {
  return /HTTP 404/.test(result.stderr);
}

/**
 * Create or update the opt-in usage comment for a quiet synchronize run.
 * Returns false only on failure; true when the comment was created, updated,
 * or already reflects a newer run. See the header comment for the failure and
 * concurrency rules.
 */
export function postUsageComment(options: UsageCommentOptions): boolean {
  const { outDir, repo, prNumber } = options;
  const gh = options.gh ?? runGh;

  const findings = readFindings(outDir);
  const usage = findings.usage;
  if (!usage) {
    console.log("::warning::No usage data in findings.json; skipping usage comment.");
    return false;
  }

  const runId = currentRunId();
  const runMarker = runId === null ? "" : `${USAGE_RUN_MARKER_PREFIX} ${runId} -->\n`;
  const reviewScope = findings.reviewScope
    ?? process.env.REVIEW_SCOPE
    ?? "Reviewed the pull request diff.";
  const body = USAGE_MARKER + "\n" + runMarker + formatUsageCommentBody({
    summary: usage,
    provider: findings.provider ?? process.env.LLM_PROVIDER ?? "unknown",
    model: findings.model ?? process.env.LLM_MODEL ?? "unknown",
    reviewScope,
    workflowRunUrl: workflowRunUrl(),
  });

  const scan = scanUsageComment(repo, prNumber, gh);
  if (scan.status === "error") {
    console.log("::warning::Could not list PR comments; skipping the usage comment rather than risk a duplicate.");
    return false;
  }

  const existing = scan.comment;
  if (existing) {
    const existingRunId = usageCommentRunId(existing.body);
    if (runId !== null && existingRunId !== null && existingRunId > runId) {
      console.log(`Usage comment ${existing.id} already reflects a newer run (${existingRunId}); leaving it unchanged.`);
      return true;
    }
    const patched = gh([
      "api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "-f", `body=${body}`,
    ]);
    if (patched.status === 0) {
      console.log(`Updated the usage comment ${existing.id}.`);
      return true;
    }
    if (!isHttp404(patched)) {
      console.log(`::warning::Could not update usage comment ${existing.id}; leaving it unchanged.`);
      return false;
    }
    console.log(`Usage comment ${existing.id} was deleted since the scan; posting a new one.`);
  }

  const created = gh([
    "api", "--method", "POST", `repos/${repo}/issues/${prNumber}/comments`,
    "-f", `body=${body}`, "--jq", ".id",
  ]);
  if (created.status !== 0) {
    console.log("::warning::Could not create the usage comment.");
    return false;
  }
  console.log(`Posted the usage comment ${created.stdout.trim()}.`);
  return true;
}

/** True when the usage-comment opt-in is enabled via env (Action input or local flag). */
export function usageCommentEnabled(): boolean {
  return process.env.USAGE_COMMENT === "true";
}
