import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubReviewPayload, renderChecklistBody, checklistItemFromFinding } from "../src/findings.ts";
import { overviewCommentBody } from "../src/post-plan.ts";

const PROGRESS_MARKER = "<!-- fixbrief-ai-progress -->";
const BRIEF_HEADING = "**Fix brief for an AI assistant:**";

const sig = (o: any) => ({
  id: "RB1", category: "quality", severity: "medium", confidence: 0.9, file: "a.py", line: 4,
  title: "Channel layout", description: "Even-length mono buffers were treated as stereo.", ...o,
});

test("overviewCommentBody puts the marker first, then the checklist section and the brief link", () => {
  const body = overviewCommentBody({
    body: "## FixBrief AI review\n\nOverview text.\n",
    checklist: "### FixBrief findings without a review thread\n\nitem",
    briefUrl: "http://artifact",
  });
  assert.ok(body.startsWith(`${PROGRESS_MARKER}\n## FixBrief AI review`));
  assert.match(body, /Overview text\./);
  assert.match(body, /### FixBrief findings without a review thread/);
  assert.ok(body.indexOf("Overview text.") < body.indexOf("### FixBrief findings"));
  assert.match(body, /\[download fix-brief\.md\]\(http:\/\/artifact\)/);
  assert.ok(body.endsWith("\n"));
});

test("overviewCommentBody skips the empty checklist and the missing brief link", () => {
  const body = overviewCommentBody({ body: "Overview.\n", checklist: "  ", briefUrl: "" });
  assert.equal(body, `${PROGRESS_MARKER}\nOverview.\n`);
});

test("plan reuses the progress comment and keeps only the checklist section of the old comment", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-plan-"));
  const payload = githubReviewPayload(
    [], 0.85, Number.POSITIVE_INFINITY, undefined, [sig({ id: "RB2", title: "Off diff" }) as any],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  assert.equal(payload.checklist.length, 1);
  const oldItem = checklistItemFromFinding(sig({ id: "RB0", title: "Old item", line: 9 }) as any);
  const oldSection = renderChecklistBody([oldItem]).replace(
    "<what you fixed, or why you skipped this finding>", "fixed in 0e1f2e3",
  );
  const oldComment = [
    PROGRESS_MARKER,
    "## FixBrief AI review",
    "",
    "Stale overview from the previous run.",
    "",
    oldSection.trimEnd(),
    "",
    `${BRIEF_HEADING} [download fix-brief.md](http://old-artifact)`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  writeFileSync(join(dir, "existing-review.json"), JSON.stringify({
    threads: [], checklist: { id: 4242, body: oldComment }, actor: "github-actions",
  }));
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "plan",
    "--payload", join(dir, "review-payload.json"),
    "--existing", join(dir, "existing-review.json"),
    "--out-dir", dir,
    "--repo", "acme/app",
    "--pr", "7",
    "--progress-id", join(dir, "progress-comment-id"),
    "--pending", "true",
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const plan = JSON.parse(readFileSync(join(dir, "checklist-plan.json"), "utf8"));
  assert.equal(plan.action, "update");
  assert.equal(plan.commentId, 777);
  assert.match(plan.body, /Old item/);
  assert.match(plan.body, /fixed in 0e1f2e3/);
  assert.match(plan.body, /Off diff/);
  assert.ok(!plan.body.includes("Stale overview"), "the old overview must not leak into the checklist section");
  assert.ok(!plan.body.includes(BRIEF_HEADING), "the old brief block must not leak into the checklist section");
  assert.ok(plan.body.includes("<!-- fixbrief-ai-checklist -->"));
});

test("overview assembles the single PR comment from the payload, the checklist plan, and the progress id", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-overview-"));
  const payload = githubReviewPayload(
    [], 0.85, Number.POSITIVE_INFINITY, undefined, [sig({ id: "RB2", title: "Off diff" }) as any],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  writeFileSync(join(dir, "existing-review.json"), JSON.stringify({ threads: [], checklist: null }));
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
  const plan = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "plan",
    "--payload", join(dir, "review-payload.json"),
    "--existing", join(dir, "existing-review.json"),
    "--out-dir", dir,
    "--progress-id", join(dir, "progress-comment-id"),
    "--pending", "true",
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  const overview = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "overview",
    "--payload", join(dir, "deduped-payload.json"),
    "--checklist", join(dir, "checklist-plan.json"),
    "--brief-url", "http://artifact",
    "--progress-id", join(dir, "progress-comment-id"),
    "--out", join(dir, "overview-comment.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(overview.status, 0, overview.stderr);
  const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8"));
  assert.equal(row.id, 777);
  assert.ok(row.body.startsWith(`${PROGRESS_MARKER}\n`));
  assert.ok(row.body.includes(payload.body.trim()), "the overview body is carried over");
  assert.match(row.body, /Off diff/);
  assert.match(row.body, /\[download fix-brief\.md\]\(http:\/\/artifact\)/);
  assert.ok(row.body.indexOf(payload.body.trim()) < row.body.indexOf("Off diff"));
});

test("overview omits the id when no progress comment exists and republishes a fallback body verbatim", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-overview-noid-"));
  writeFileSync(join(dir, "comment.md"), "Overview with inline findings.\n");
  const overview = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "overview",
    "--body", join(dir, "comment.md"),
    "--out", join(dir, "overview-comment.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(overview.status, 0, overview.stderr);
  const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8"));
  assert.equal(row.id, undefined);
  assert.equal(row.body, `${PROGRESS_MARKER}\nOverview with inline findings.\n`);
});
