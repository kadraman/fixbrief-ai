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

export function plan(args: string[]): void {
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

export function absorb(args: string[]): void {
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

export function fallback(args: string[]): void {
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
 * Remove the per-run "Still open" block that dedupeThreads inserts before the
 * footer. The published comment replaces it with the cumulative findings list.
 */
export function stripStillOpenBlock(body: string): string {
  const start = body.indexOf("### Still open\n");
  if (start === -1) return body;
  const footer = body.indexOf("\n\n---\n", start);
  if (footer === -1) return `${body.slice(0, start).trimEnd()}\n`;
  return `${body.slice(0, start).trimEnd()}${body.slice(footer)}`;
}

interface ThreadRef {
  id?: number;
  commentId?: number;
  body?: string;
  resolved?: boolean;
  author?: string | { login?: string } | null;
  path?: string;
  line?: number | null;
  originalLine?: number;
}

interface PostedRef {
  id: number;
  body: string;
  path?: string;
  line?: number | null;
}

function threadTitleOf(body: string): string {
  return /\*\*([^*]+)\*\*/.exec(body)?.[1]?.trim() || "Finding";
}

function threadSeverityOf(body: string): string {
  return /<b>([A-Za-z]+)<\/b>/.exec(body)?.[1] ?? "";
}

function threadLocationOf(thread: ThreadRef): string {
  if (!thread.path) return "";
  const line = typeof thread.line === "number" ? thread.line : thread.originalLine;
  return line !== undefined && line !== null ? `${thread.path}:${line}` : thread.path;
}

function threadLinkRow(thread: ThreadRef, id: number, repo?: string, pr?: string): string {
  const severity = threadSeverityOf(thread.body ?? "");
  const lead = severity ? `**${severity}** · ` : "";
  const location = threadLocationOf(thread);
  const where = location ? ` (\`${location}\`)` : "";
  const link = repo && pr
    ? `[review thread](https://github.com/${repo}/pull/${pr}#discussion_r${id})`
    : `review thread \`${id}\``;
  return `- ${lead}**${threadTitleOf(thread.body ?? "")}**${where} — ${link}`;
}

function loginKey(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/, "");
}

function trustedThread(thread: ThreadRef, actor: string | undefined): boolean {
  const author = typeof thread.author === "string" ? thread.author : thread.author?.login;
  if (!actor || !author) return false;
  return loginKey(author) === loginKey(actor);
}

/**
 * Copilot-style cumulative findings list for the single review comment:
 * every unresolved FixBrief thread on the PR (earlier runs' included), plus
 * what resolved since the previous overview. Findings posted this run come
 * in via `posted`; earlier threads via `threads`.
 */
export function openFindingsSections(input: {
  threads?: ThreadRef[];
  posted?: PostedRef[];
  actor?: string;
  repo?: string;
  pr?: string;
  previousBody?: string;
}): string {
  const sections: string[] = [];
  const seen = new Set<number>();
  const open: Array<{ thread: ThreadRef; id: number; isNew: boolean }> = [];
  for (const thread of input.threads ?? []) {
    const id = thread.commentId ?? thread.id;
    if (!id || seen.has(id)) continue;
    if (thread.resolved || !trustedThread(thread, input.actor)) continue;
    seen.add(id);
    open.push({ thread, id, isNew: false });
  }
  for (const row of input.posted ?? []) {
    if (!row?.id || seen.has(row.id) || !row.body?.trim()) continue;
    seen.add(row.id);
    open.push({ thread: { body: row.body, path: row.path, line: row.line }, id: row.id, isNew: true });
  }
  if (open.length) {
    sections.push([
      "### Open findings",
      "",
      `_FixBrief AI's current assessment of this pull request: ${open.length} unresolved finding${open.length === 1 ? "" : "s"}. Reply on a thread after fixing it._`,
      "",
      ...open.map(({ thread, id, isNew }) => `${threadLinkRow(thread, id, input.repo, input.pr)}${isNew ? " · _new_" : ""}`),
    ].join("\n"));
  }
  const previouslyListed = new Set(
    [...((input.previousBody ?? "").matchAll(/#discussion_r(\d+)/g))].map((match) => Number(match[1])),
  );
  const resolved = (input.threads ?? []).filter((thread) => {
    const id = thread.commentId ?? thread.id;
    return id && thread.resolved && trustedThread(thread, input.actor) && previouslyListed.has(id);
  });
  if (resolved.length) {
    sections.push([
      "### Resolved since the last review",
      "",
      ...resolved.map((thread) => threadLinkRow(thread, thread.commentId ?? thread.id!, input.repo, input.pr)),
    ].join("\n"));
  }
  return sections.join("\n\n");
}

/** Insert a block before the overview footer, or append when there is no footer. */
function insertBeforeFooter(body: string, block: string): string {
  const marker = "\n\n---\n";
  const index = body.indexOf(marker);
  if (index === -1) return `${body.trimEnd()}\n\n${block}\n`;
  return `${body.slice(0, index).trimEnd()}\n\n${block}${body.slice(index)}`;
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
export function overview(args: string[]): void {
  const bodyPath = arg("--body", args);
  const payloadPath = arg("--payload", args);
  if (!bodyPath && !payloadPath) throw new Error("overview requires --payload or --body");
  const payload = payloadPath ? readJson<GitHubReviewPayload>(payloadPath!) : undefined;
  const rawBody = bodyPath ? readFileSync(bodyPath, "utf8") : payload!.body;
  const checklistPath = arg("--checklist", args);
  const checklistBody = checklistPath ? readJson<{ body?: string }>(checklistPath).body ?? "" : "";
  const threadsPath = arg("--threads", args);
  const threadsFile = threadsPath ? readJson<{ threads?: ThreadRef[]; actor?: string | null }>(threadsPath) : undefined;
  const postedPath = arg("--posted", args);
  let posted = postedPath && existsSync(postedPath) ? readJson<PostedRef[]>(postedPath) : undefined;
  // With --with-inline the pending review is about to be deleted; its comments are
  // appended verbatim instead, so they must not stay in the open-findings list.
  const dropPath = arg("--drop-posted", args);
  if (posted && dropPath && existsSync(dropPath)) {
    const dropped = new Set(
      readJson<Array<{ id?: number }>>(dropPath).map((row) => row.id).filter((id): id is number => !!id),
    );
    posted = posted.filter((row) => !dropped.has(row.id));
  }
  const previousBodyPath = arg("--previous-body", args);
  const previousBody = previousBodyPath && existsSync(previousBodyPath) ? readFileSync(previousBodyPath, "utf8") : undefined;
  const repo = arg("--repo", args);
  const pr = arg("--pr", args);
  const sections = openFindingsSections({
    threads: threadsFile?.threads,
    posted,
    actor: threadsFile?.actor ?? undefined,
    repo,
    pr,
    previousBody,
  });
  const inline: InlineFinding[] = args.includes("--with-inline") && payload
    ? [
      ...payload.comments.map((comment) => ({ path: comment.path, line: comment.line, body: comment.body })),
      ...(payload.fileComments ?? []).map((comment) => ({ path: comment.path, line: null, body: comment.body })),
    ]
    : [];
  let overviewBody = stripStillOpenBlock(rawBody);
  if (sections) overviewBody = insertBeforeFooter(overviewBody, sections);
  const body = overviewCommentBody({
    body: overviewBody,
    inline,
    checklist: checklistBody,
    briefUrl: arg("--brief-url", args),
  });
  const id = readProgressId(arg("--progress-id", args));
  writeFileSync(requireArg("--out", args), JSON.stringify({ ...(id ? { id } : {}), body }, null, 2));
}

/**
 * Remove one "### heading" section (up to the next heading or the footer) from an
 * overview body. Used by the review body, whose findings-without-a-thread sections
 * live in the checklist section of the cumulative comment instead.
 */
function dropOverviewSection(body: string, heading: string): string {
  const headingStart = body.indexOf(`\n### ${heading}`);
  if (headingStart === -1) return body;
  const rest = body.slice(headingStart + 1);
  const next = rest.search(/\n### |\n\n---\n/);
  if (next === -1) return `${body.slice(0, headingStart).trimEnd()}\n`;
  return `${body.slice(0, headingStart)}${rest.slice(next)}`.replace("\n\n\n---\n", "\n\n---\n");
}

/**
 * Body of the submitted review: only what is scoped to this run — what it
 * reviewed, its reused-thread notes, the fix-brief link, and a pointer to the
 * cumulative comment. The PR overview and the findings-without-a-thread sections
 * are not repeated here; the single review comment is the only summary, the way
 * GitHub Copilot keeps its walkthrough in the refreshed overview comment.
 */
export function reviewSubmitBody(payload: GitHubReviewPayload, commentUrl?: string, briefUrl?: string): string {
  const full = payload.body;
  const coverage = full.indexOf("**Reviewed changes**");
  const runScoped = coverage === -1
    ? full
    : dropOverviewSection(dropOverviewSection(full.slice(coverage), "Could not place on a changed file"), "Over the inline cap");
  let body = `## FixBrief AI review\n\n${runScoped.trimEnd()}`;
  if (commentUrl) body += `\n\n_Current status of every finding: [the FixBrief AI review comment](${commentUrl})._`;
  if (briefUrl) body = appendBriefDownloadLink(body, briefUrl).trimEnd();
  return `${body}\n`;
}

export function reviewBody(args: string[]): void {
  const payload = readJson<GitHubReviewPayload>(requireArg("--payload", args));
  const body = reviewSubmitBody(payload, arg("--comment-url", args), arg("--brief-url", args));
  writeFileSync(requireArg("--out", args), JSON.stringify({ event: "COMMENT", body }, null, 2));
}

/**
 * The checklist section of a previous comment body, or an empty string, so the
 * progress comment can carry it (and its agent notes) while the review runs.
 */
export function checklistSection(args: string[]): void {
  const body = readFileSync(requireArg("--body", args), "utf8");
  writeFileSync(requireArg("--out", args), checklistSectionOf(body));
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === "plan") plan(args.slice(1));
  else if (command === "absorb") absorb(args.slice(1));
  else if (command === "fallback") fallback(args.slice(1));
  else if (command === "overview") overview(args.slice(1));
  else if (command === "review-body") reviewBody(args.slice(1));
  else if (command === "checklist-section") checklistSection(args.slice(1));
  else throw new Error("usage: post-plan.ts plan|absorb|fallback|overview|review-body|checklist-section ...");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
