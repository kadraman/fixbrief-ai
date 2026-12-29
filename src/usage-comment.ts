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
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { USAGE_MARKER } from "./findings.ts";
import { runGh, readJsonFile, writeJsonFile, type RunResult } from "./shell.ts";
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

/**
 * `gh api --paginate` output varies by gh version: older gh prints one JSON array
 * per page with no separator, newer gh merges all pages into a single array.
 * Scanning top-level arrays parses both formats (same approach as github-threads.ts).
 */
function parseJsonArrays<T>(text: string): T[] {
  const rows: T[] = [];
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
        start = -1;
      }
    }
  }
  return rows;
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

function fetchUsageComment(repo: string, prNumber: string, gh: GhRunner): { id: number; body: string } | null {
  const raw = gh(["api", "--paginate", `repos/${repo}/issues/${prNumber}/comments`]);
  if (raw.status !== 0) return null;
  return findUsageComment(parseJsonArrays<IssueCommentRow>(raw.stdout));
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

/**
 * Create or update the opt-in usage comment for a quiet synchronize run.
 * Returns true when a comment was created or updated, false on failure.
 * The comment ID is persisted to usage-comment-id so later runs can PATCH it
 * directly without re-scanning; the marker scan is the fallback when the file
 * is missing (e.g. a fresh runner).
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

  const reviewScope = findings.reviewScope
    ?? process.env.REVIEW_SCOPE
    ?? "Reviewed the pull request diff.";
  const body = USAGE_MARKER + "\n" + formatUsageCommentBody({
    summary: usage,
    provider: findings.provider ?? process.env.LLM_PROVIDER ?? "unknown",
    model: findings.model ?? process.env.LLM_MODEL ?? "unknown",
    reviewScope,
    workflowRunUrl: workflowRunUrl(),
  });

  const idPath = join(outDir, "usage-comment-id");
  let existingId = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";

  // Fall back to a marker scan when no persisted ID (fresh runner, first run).
  if (!existingId) {
    const found = fetchUsageComment(repo, prNumber, gh);
    if (found) existingId = String(found.id);
  }

  if (existingId) {
    const patched = gh([
      "api", "--method", "PATCH", `repos/${repo}/issues/comments/${existingId}`, "-f", `body=${body}`,
    ]);
    if (patched.status === 0) {
      console.log(`Updated the usage comment ${existingId}.`);
      return true;
    }
    console.log(`::warning::Could not update usage comment ${existingId}; posting a new one instead.`);
  }

  const created = gh([
    "api", "--method", "POST", `repos/${repo}/issues/${prNumber}/comments`,
    "-f", `body=${body}`, "--jq", ".id",
  ]);
  if (created.status !== 0) {
    console.log("::warning::Could not create the usage comment.");
    return false;
  }
  const id = created.stdout.trim();
  if (id) writeFileSync(idPath, `${id}\n`);
  console.log(`Posted the usage comment ${id}.`);
  return true;
}

/** True when the usage-comment opt-in is enabled via env (Action input or local flag). */
export function usageCommentEnabled(): boolean {
  return process.env.USAGE_COMMENT === "true";
}
