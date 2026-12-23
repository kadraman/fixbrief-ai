#!/usr/bin/env node
/** Read unresolved review threads and the FixBrief checklist comment from a pull request. */

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKLIST_MARKER, REVIEW_MARKER } from "./findings.ts";
import { PROGRESS_MARKER } from "./progress.ts";
import type { ExistingThread } from "./thread-dedupe.ts";

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          comments(first: 1) { nodes { databaseId body path line originalLine author { login } } }
        }
      }
    }
  }
}`;

interface ThreadPage {
  data?: {
    viewer?: { login?: string };
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<{
            isResolved?: boolean;
            comments?: { nodes?: Array<{ databaseId?: number; body?: string; path?: string; line?: number | null; originalLine?: number | null; author?: { login?: string } | null }> };
          }>;
        };
      };
    };
  };
  errors?: Array<{ message?: string }>;
}

export function parseThreadPage(page: ThreadPage): { threads: ExistingThread[]; next?: string; actor?: string } {
  if (page.errors?.length) {
    throw new Error(page.errors.map((error) => error.message || "GraphQL error").join("; "));
  }
  const connection = page.data?.repository?.pullRequest?.reviewThreads;
  const threads: ExistingThread[] = [];
  for (const node of connection?.nodes ?? []) {
    const comment = node.comments?.nodes?.[0];
    if (!comment?.databaseId) continue;
    const author = comment.author?.login;
    threads.push({
      commentId: comment.databaseId,
      body: comment.body ?? "",
      resolved: node.isResolved === true,
      ...(author ? { author } : {}),
      ...(comment.path ? { path: comment.path } : {}),
      ...(typeof comment.line === "number" || comment.line === null ? { line: comment.line ?? null } : {}),
      ...(typeof comment.originalLine === "number" ? { originalLine: comment.originalLine } : {}),
    });
  }
  const next = connection?.pageInfo?.hasNextPage ? connection.pageInfo.endCursor ?? undefined : undefined;
  return { threads, next, actor: page.data?.viewer?.login };
}

function gh(args: string[], input?: string): string {
  const result = spawnSync("gh", args, { input, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || "gh failed").trim());
  }
  return result.stdout;
}

function fetchThreads(owner: string, name: string, pr: number): { threads: ExistingThread[]; actor?: string } {
  const threads: ExistingThread[] = [];
  let actor: string | undefined;
  let cursor: string | null = null;
  do {
    const page = JSON.parse(gh(["api", "graphql", "--input", "-"], JSON.stringify({
      query: THREADS_QUERY,
      variables: { owner, name, number: pr, cursor },
    }))) as ThreadPage;
    const parsed = parseThreadPage(page);
    threads.push(...parsed.threads);
    actor ??= parsed.actor;
    cursor = parsed.next ?? null;
  } while (cursor);
  return { threads, actor };
}

/**
 * `gh api --paginate` output varies by gh version: older gh prints one JSON array
 * per page with no separator, newer gh merges all pages into a single array.
 * Scanning top-level arrays parses both formats.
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

/** True for an overview comment with an embedded checklist, not a checklist-only comment. */
export function isUnifiedChecklistComment(body: string): boolean {
  return body.includes(PROGRESS_MARKER) || body.includes(REVIEW_MARKER);
}

/**
 * Pick the comment that carries the checklist. A checklist-only comment is the
 * post-migration editable surface and wins over a unified overview comment (legacy
 * progress or new review-marker fallback); the unified comment is used only when no
 * checklist-only comment exists. Within each class, the last comment wins, as before.
 */
export function pickChecklistComment(rows: Array<{ id?: number; body?: string }>): { id: number; body: string } | null {
  let checklistOnly: { id: number; body: string } | null = null;
  let unified: { id: number; body: string } | null = null;
  for (const comment of rows) {
    const body = comment.body ?? "";
    if (!comment.id || !body.includes(CHECKLIST_MARKER)) continue;
    const row = { id: comment.id, body };
    if (isUnifiedChecklistComment(body)) unified = row;
    else checklistOnly = row;
  }
  return checklistOnly ?? unified;
}

function fetchChecklist(repo: string, pr: number): { id: number; body: string } | null {
  const raw = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`]);
  return pickChecklistComment(parseJsonArrays<{ id?: number; body?: string }>(raw));
}

interface ReviewRow {
  id?: number;
  body?: string;
  submitted_at?: string;
  user?: { login?: string } | null;
}

/**
 * The body of the most recent FixBrief review by this actor, or null. Reviews are
 * immutable and each round posts a new one, so the previous round's body is the
 * history later runs read for the resolved-since-last-review section. The reviews
 * list is chronological, so the last match is the latest.
 */
export function pickPreviousReviewBody(rows: ReviewRow[], actor?: string): string | null {
  const mine = rows.filter((row) => {
    if (!row.body?.includes(REVIEW_MARKER)) return false;
    if (!actor) return true;
    const login = row.user?.login;
    return !!login && login.trim().toLowerCase() === actor.trim().toLowerCase();
  });
  if (!mine.length) return null;
  return mine[mine.length - 1].body ?? null;
}

/** Fetch the previous FixBrief review's body (best effort; null when there is none). */
export function fetchPreviousReviewBody(repo: string, pr: number, actor?: string): string | null {
  const raw = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/reviews`]);
  return pickPreviousReviewBody(parseJsonArrays<ReviewRow>(raw), actor);
}

export interface ExistingReviewFile {
  threads: ExistingThread[];
  checklist: { id: number; body: string } | null;
  actor: string | null;
}

/** Read the PR's review threads and checklist comment (what github-threads.ts writes to --out). */
export function readExistingReview(repo: string, pr: number): ExistingReviewFile {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`repo must be OWNER/NAME, got ${repo}`);
  const { threads, actor } = fetchThreads(owner, name, pr);
  if (!actor) console.warn("Could not read the authenticated login; existing threads will not be reused.");
  const checklist = fetchChecklist(repo, pr);
  return { threads, checklist, actor: actor ?? null };
}

function main(): void {
  const args = process.argv.slice(2);
  const repo = args[args.indexOf("--repo") + 1];
  const pr = args[args.indexOf("--pr") + 1];
  const out = args[args.indexOf("--out") + 1];
  if (!repo || !pr || !out || repo.startsWith("--") || pr.startsWith("--")) {
    throw new Error("usage: github-threads.ts --repo OWNER/NAME --pr N --out FILE");
  }
  const review = readExistingReview(repo, Number(pr));
  writeFileSync(out, JSON.stringify(review, null, 2));
  console.log(`Fetched ${review.threads.length} review thread(s)${review.checklist ? ` and checklist comment ${review.checklist.id}` : ""}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
