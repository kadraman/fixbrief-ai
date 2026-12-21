#!/usr/bin/env node
/** Turn a review payload plus existing threads into the files the poster uploads. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checklistSectionOf, createReviewRequest, fileCommentRequest, mergeChecklistBody,
  type ChecklistItem, type GitHubReviewPayload,
} from "./findings.ts";
import { absorbFileCommentFailures, dedupeThreads, type DedupeResult, type ExistingChecklist, type ExistingThread } from "./thread-dedupe.ts";
import { PROGRESS_MARKER } from "./progress.ts";
import { appendBriefDownloadLink } from "./attach-replies.ts";

interface ExistingReview {
  threads?: ExistingThread[];
  checklist?: { id?: number; body?: string } | null;
  actor?: string | null;
}

interface FileCommentJob {
  request: ReturnType<typeof fileCommentRequest>;
  fallback: ChecklistItem;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function arg(name: string, args: string[]): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

function requireArg(name: string, args: string[]): string {
  const value = arg(name, args);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function writePlan(outDir: string, result: DedupeResult, head: string, pending: boolean, writeReused = true,
  progressId?: number,
): void {
  const review = createReviewRequest(result.payload, pending);
  const jobs: FileCommentJob[] = result.payload.fileComments.map((comment) => ({
    request: fileCommentRequest(comment, head),
    fallback: comment.fallback,
  }));
  writeFileSync(join(outDir, "deduped-payload.json"), JSON.stringify(result.payload, null, 2));
  writeFileSync(join(outDir, "review-create.json"), JSON.stringify(review, null, 2));
  writeFileSync(join(outDir, "file-comment-jobs.json"), JSON.stringify(jobs, null, 2));
  writeFileSync(join(outDir, "checklist-plan.json"), JSON.stringify({
    action: result.checklistAction,
    commentId: progressId ?? result.checklistCommentId ?? null,
    body: result.checklistBody,
    includeInBrief: result.includeChecklist,
  }, null, 2));
  if (writeReused) {
    writeFileSync(join(outDir, "reused-comments.json"), JSON.stringify(
      result.reused.map((item) => ({ id: item.id, body: item.body })), null, 2,
    ));
  }
  writeFileSync(join(outDir, "post-plan.json"), JSON.stringify({
    quietReview: result.quietReview,
    checklistAction: result.checklistAction,
    includeChecklist: result.includeChecklist,
    lineCount: result.payload.comments.length,
    fileCount: result.payload.fileComments.length,
    reusedCount: result.reused.length,
  }, null, 2));
}

/** The checklist section of an existing comment, so a rebuilt overview keeps agent notes. */
function existingChecklistSection(checklist: ExistingChecklist | null | undefined): ExistingChecklist | undefined {
  if (!checklist) return undefined;
  return { id: checklist.id, body: checklistSectionOf(checklist.body) };
}

/** The progress comment id, when the progress step managed to create or reuse one. */
function readProgressId(path: string | undefined): number | undefined {
  if (!path || !existsSync(path)) return undefined;
  const id = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

function plan(args: string[]): void {
  const outDir = requireArg("--out-dir", args);
  const payload = readJson<GitHubReviewPayload>(requireArg("--payload", args));
  payload.fileComments ??= [];
  payload.checklist ??= [];
  const existingPath = arg("--existing", args);
  const existing = existingPath ? readJson<ExistingReview>(existingPath) : {};
  const pending = arg("--pending", args) !== "false";
  const result = dedupeThreads(
    payload,
    existing.threads ?? [],
    existingChecklistSection(existing.checklist),
    { repo: arg("--repo", args), pr: arg("--pr", args), actor: existing.actor ?? undefined },
  );
  writePlan(outDir, result, arg("--head", args) ?? "", pending, true, readProgressId(arg("--progress-id", args)));
}

function absorb(args: string[]): void {
  const outDir = requireArg("--out-dir", args);
  const payload = readJson<GitHubReviewPayload>(join(outDir, "deduped-payload.json"));
  const planFile = readJson<{
    action: DedupeResult["checklistAction"]; commentId: number | null; body: string; includeInBrief: boolean;
  }>(join(outDir, "checklist-plan.json"));
  const failures = readJson<ChecklistItem[]>(requireArg("--failures", args));
  const posted = readJson<{ quietReview?: boolean }>(join(outDir, "post-plan.json"));
  const current: DedupeResult = {
    payload,
    reused: [],
    checklistAction: planFile.action,
    checklistBody: planFile.body,
    checklistCommentId: planFile.commentId ?? undefined,
    quietReview: posted.quietReview === true,
    includeChecklist: planFile.includeInBrief,
  };
  const existingPath = arg("--existing", args);
  const existing = existingPath ? readJson<ExistingReview>(existingPath) : {};
  const result = absorbFileCommentFailures(current, failures, existingChecklistSection(existing.checklist));
  // The review was already created before failures were known. quietReview stays about
  // whether that create should have been skipped: no remaining threads and no checklist change.
  result.quietReview = result.payload.comments.length === 0
    && result.payload.fileComments.length === 0
    && result.checklistAction === "skip";
  writePlan(outDir, result, arg("--head", args) ?? "", arg("--pending", args) !== "false", false,
    readProgressId(arg("--progress-id", args)));
}

/**
 * One issue comment used when create-review fails. Items merge into the existing
 * checklist section (when known) so earlier entries and agent notes survive.
 */
export function fallbackIssueBody(payload: GitHubReviewPayload, checklistSection?: string): string {
  const items: ChecklistItem[] = [
    ...payload.comments.map((comment) => comment.fallback).filter((item): item is ChecklistItem => !!item),
    ...payload.fileComments.map((comment) => comment.fallback),
    ...payload.checklist,
  ];
  const checklist = items.length
    ? mergeChecklistBody(checklistSection, items)
    : checklistSection ?? "";
  return `${[payload.body.trimEnd(), checklist].filter(Boolean).join("\n\n")}\n`;
}

function fallback(args: string[]): void {
  const payload = readJson<GitHubReviewPayload>(requireArg("--payload", args));
  payload.fileComments ??= [];
  payload.checklist ??= [];
  const checklistPath = arg("--checklist", args);
  const section = checklistPath ? readJson<{ body?: string }>(checklistPath).body : undefined;
  writeFileSync(requireArg("--out", args), fallbackIssueBody(payload, section));
}

/** One inline finding, appended to the overview when the review itself could not carry it. */
export interface InlineFinding {
  path: string;
  line?: number | null;
  body: string;
}

/**
 * Body of the single PR comment that carries the overview (and the checklist section).
 * Starts with the progress marker so the next run reuses this comment. `inline`
 * findings are appended verbatim so a failed review submit does not lose them.
 */
export function overviewCommentBody(input: {
  body: string;
  inline?: InlineFinding[];
  checklist?: string;
  briefUrl?: string;
}): string {
  let full = `${PROGRESS_MARKER}\n${input.body.trimEnd()}`;
  for (const finding of input.inline ?? []) {
    const at = typeof finding.line === "number" ? `${finding.path}:${finding.line}` : finding.path;
    full += `\n\n---\n\n**\`${at}\`**\n\n${finding.body.trim()}`;
  }
  if (input.checklist?.trim()) full += `\n\n${input.checklist.trim()}`;
  if (input.briefUrl) full = appendBriefDownloadLink(full, input.briefUrl).trimEnd();
  return `${full}\n`;
}

/**
 * Assemble overview-comment.json: the progress comment id (when known) plus the
 * body the poster PATCHes into it (or posts as a new comment when the id is missing).
 * `--with-inline` appends the payload's line and file findings verbatim.
 */
function overview(args: string[]): void {
  const bodyPath = arg("--body", args);
  const payloadPath = arg("--payload", args);
  if (!bodyPath && !payloadPath) throw new Error("overview requires --payload or --body");
  const payload = payloadPath ? readJson<GitHubReviewPayload>(payloadPath!) : undefined;
  const rawBody = bodyPath ? readFileSync(bodyPath, "utf8") : payload!.body;
  const checklistPath = arg("--checklist", args);
  const checklistBody = checklistPath ? readJson<{ body?: string }>(checklistPath).body ?? "" : "";
  const inline: InlineFinding[] = args.includes("--with-inline") && payload
    ? [
      ...payload.comments.map((comment) => ({ path: comment.path, line: comment.line, body: comment.body })),
      ...(payload.fileComments ?? []).map((comment) => ({ path: comment.path, line: null, body: comment.body })),
    ]
    : [];
  const body = overviewCommentBody({
    body: rawBody,
    inline,
    checklist: checklistBody,
    briefUrl: arg("--brief-url", args),
  });
  const id = readProgressId(arg("--progress-id", args));
  writeFileSync(requireArg("--out", args), JSON.stringify({ ...(id ? { id } : {}), body }, null, 2));
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === "plan") plan(args.slice(1));
  else if (command === "absorb") absorb(args.slice(1));
  else if (command === "fallback") fallback(args.slice(1));
  else if (command === "overview") overview(args.slice(1));
  else throw new Error("usage: post-plan.ts plan|absorb|fallback|overview ...");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
