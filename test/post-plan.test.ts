import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubReviewPayload, renderChecklistBody, checklistItemFromFinding } from "../src/findings.ts";
import { fallbackIssueBody, openFindingsSections, overviewCommentBody, reviewSubmitBody, stripStillOpenBlock } from "../src/post-plan.ts";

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

test("overviewCommentBody appends inline findings before the checklist section", () => {
  const body = overviewCommentBody({
    body: "Overview.\n",
    inline: [
      { path: "a.py", line: 4, body: "Line finding." },
      { path: "b.py", line: null, body: "File finding." },
    ],
    checklist: "### FixBrief findings without a review thread\n\nitem",
    briefUrl: "http://artifact",
  });
  assert.ok(body.startsWith(`${PROGRESS_MARKER}\nOverview.`));
  assert.match(body, /---\n\n\*\*`a\.py:4`\*\*\n\nLine finding\./);
  assert.match(body, /---\n\n\*\*`b\.py`\*\*\n\nFile finding\./);
  const inlineAt = body.indexOf("**`a.py:4`**");
  const checklistAt = body.indexOf("### FixBrief findings");
  const briefAt = body.indexOf("[download fix-brief.md]");
  assert.ok(inlineAt > -1 && inlineAt < checklistAt && checklistAt < briefAt);
});

test("fallbackIssueBody merges items into the existing checklist section and keeps agent notes", () => {
  const payload = githubReviewPayload(
    [], 0.85, Number.POSITIVE_INFINITY, undefined, [sig({ id: "RB2", title: "Off diff" }) as any],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  const oldItem = checklistItemFromFinding(sig({ id: "RB0", title: "Old item", line: 9 }) as any);
  const oldSection = renderChecklistBody([oldItem]).replace(
    "<what you fixed, or why you skipped this finding>", "fixed in 0e1f2e3",
  );
  const body = fallbackIssueBody(payload, oldSection);
  assert.match(body, /Old item/);
  assert.match(body, /fixed in 0e1f2e3/, "agent notes survive the fallback");
  assert.match(body, /Off diff/, "the new item is appended");
  assert.equal(body.split("<!-- fixbrief-ai-checklist -->").length, 2);
});

test("fallback CLI merges the checklist plan section into the fallback body", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-fallback-"));
  const payload = githubReviewPayload(
    [], 0.85, Number.POSITIVE_INFINITY, undefined, [sig({ id: "RB2", title: "Off diff" }) as any],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  writeFileSync(join(dir, "checklist-plan.json"), JSON.stringify({
    action: "update", commentId: 777,
    body: `### FixBrief findings without a review thread\n\n<!-- fixbrief-ai-checklist -->\n\nkept`,
    includeInBrief: true,
  }));
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "fallback",
    "--payload", join(dir, "review-payload.json"),
    "--checklist", join(dir, "checklist-plan.json"),
    "--out", join(dir, "comment.md"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const text = readFileSync(join(dir, "comment.md"), "utf8");
  assert.match(text, /kept/);
  assert.match(text, /Off diff/);
});

test("overview CLI --with-inline appends the payload's line and file findings", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-inline-"));
  const payload = githubReviewPayload(
    [sig({ id: "RB1", title: "inline one" }) as any], 0.85, Number.POSITIVE_INFINITY, undefined, [],
    false, { title: "t", body: "b", files: [] }, 0.75, [sig({ id: "RB3", title: "file one", line: 80 }) as any],
  );
  assert.equal(payload.comments.length, 1);
  assert.equal(payload.fileComments.length, 1);
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "overview",
    "--payload", join(dir, "review-payload.json"),
    "--with-inline",
    "--progress-id", join(dir, "progress-comment-id"),
    "--out", join(dir, "overview-comment.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8"));
  assert.equal(row.id, 777);
  assert.match(row.body, /---\n\n\*\*`a\.py:4`\*\*\n\n/);
  assert.match(row.body, /---\n\n\*\*`a\.py`\*\*\n\n/);
  assert.ok(row.body.indexOf("`a.py:4`") < row.body.indexOf("**`a.py`**"), "line findings come first");
});

const threadBody = (severity: string, title: string) =>
  `<div align="right"><b>${severity}</b></div>\n\n**${title}**\n\nDetails.\n<!-- fixbrief-ai-fp:abc -->`;

test("openFindingsSections lists all unresolved threads and this run's posted findings", () => {
  const sections = openFindingsSections({
    threads: [
      { commentId: 10, body: threadBody("High", "Old finding"), resolved: false, author: "github-actions[bot]", path: "a.py", line: 4 },
      { commentId: 11, body: threadBody("Medium", "Resolved finding"), resolved: true, author: "github-actions[bot]", path: "a.py", line: 9 },
      { commentId: 12, body: threadBody("High", "Human finding"), resolved: false, author: "someone-else", path: "a.py", line: 20 },
    ],
    posted: [
      { id: 10, body: threadBody("High", "Old finding") }, // reused: must not duplicate
      { id: 90, body: threadBody("Medium", "New finding"), path: "b.ts", line: 7 },
    ],
    actor: "github-actions",
    repo: "acme/app",
    pr: "7",
    previousBody: "### Open findings\n\n- **Medium** · **Resolved finding** — [review thread](https://github.com/acme/app/pull/7#discussion_r11)",
  });
  assert.match(sections, /### Open findings/);
  assert.match(sections, /2 unresolved findings/);
  assert.match(sections, /\*\*High\*\* · \*\*Old finding\*\* \(`a\.py:4`\) — \[review thread\]\(https:\/\/github\.com\/acme\/app\/pull\/7#discussion_r10\)/);
  assert.match(sections, /\*\*Medium\*\* · \*\*New finding\*\* \(`b\.ts:7`\) — \[review thread\]\(https:\/\/github\.com\/acme\/app\/pull\/7#discussion_r90\) · _new_/);
  assert.ok(!sections.includes("#discussion_r10) · _new_"), "threads from earlier runs are not labelled new");
  assert.ok(!sections.includes("Human finding"), "untrusted threads are not listed");
  assert.match(sections, /### Resolved since the last review/);
  assert.match(sections, /\*\*Medium\*\* · \*\*Resolved finding\*\*/);
  assert.equal(sections.split("discussion_r10").length, 2, "reused thread listed once");
});

test("openFindingsSections is empty without findings and skips unlisted resolved threads", () => {
  assert.equal(openFindingsSections({ threads: [], posted: [], actor: "github-actions" }), "");
  const onlyResolved = openFindingsSections({
    threads: [
      { commentId: 11, body: threadBody("Medium", "Resolved long ago"), resolved: true, author: "github-actions[bot]", path: "a.py", line: 9 },
    ],
    actor: "github-actions",
    previousBody: "",
  });
  assert.equal(onlyResolved, "", "resolved threads never listed before are not listed");
});

test("stripStillOpenBlock removes the per-run block but keeps the footer", () => {
  const body = [
    "## FixBrief AI review",
    "",
    "Overview.",
    "",
    "### Still open",
    "",
    "_1 finding already has an unresolved review thread._",
    "",
    "- **Shared** — review comment `55`",
    "",
    "---",
    "_Reviewed 3 diff pieces._",
  ].join("\n");
  const stripped = stripStillOpenBlock(body);
  assert.ok(!stripped.includes("Still open"), "the block is gone");
  assert.ok(!stripped.includes("Shared"), "the block's rows are gone");
  assert.match(stripped, /Overview\.\n\n---\n_Reviewed 3 diff pieces\._/);
  assert.equal(stripStillOpenBlock("No block here.\n"), "No block here.\n");
});

test("overview CLI inserts the cumulative sections before the footer and strips Still open", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-sections-"));
  const payload = githubReviewPayload(
    [sig({ id: "RB1", title: "inline one" }) as any], 0.85, Number.POSITIVE_INFINITY, undefined, [],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  // Mimic the body after the engine appended the footer and dedupeThreads
  // inserted its per-run "Still open" block before it.
  const withBlock = `${payload.body.trimEnd()}\n\n### Still open\n\n_1 finding already has an unresolved review thread._\n\n- **Shared** — review comment \`55\`\n\n---\n_Reviewed 3 diff pieces in 1 API call(s).\n`;
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify({ ...payload, body: withBlock }));
  writeFileSync(join(dir, "existing-review.json"), JSON.stringify({
    threads: [
      { commentId: 55, body: threadBody("High", "Old shared"), resolved: false, author: "github-actions[bot]", path: "a.py", line: 4 },
    ],
    actor: "github-actions",
  }));
  writeFileSync(join(dir, "posted-comments.json"), JSON.stringify([]));
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "overview",
    "--payload", join(dir, "review-payload.json"),
    "--repo", "acme/app", "--pr", "7",
    "--threads", join(dir, "existing-review.json"),
    "--posted", join(dir, "posted-comments.json"),
    "--progress-id", join(dir, "progress-comment-id"),
    "--out", join(dir, "overview-comment.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8"));
  assert.ok(!row.body.includes("Still open"), "the per-run block is stripped from the published comment");
  assert.match(row.body, /### Open findings/);
  assert.match(row.body, /\*\*High\*\* · \*\*Old shared\*\* \(`a\.py:4`\) — \[review thread\]\(https:\/\/github\.com\/acme\/app\/pull\/7#discussion_r55\)/);
  const sectionsAt = row.body.indexOf("### Open findings");
  const footerAt = row.body.indexOf("\n---\n");
  assert.ok(sectionsAt > -1 && sectionsAt < footerAt, "sections come before the footer");
});

test("reviewSubmitBody is run-scoped: coverage and still-open stay, PR overview and checklist-only sections drop", () => {
  const payload = githubReviewPayload(
    [], 0.85, Number.POSITIVE_INFINITY, undefined,
    [sig({ id: "RB4", file: "gone.py", title: "unplaceable" }) as any],
    false, { title: "PR title", body: "PR description", files: [] }, 0.75, [],
  );
  payload.body = payload.body.trimEnd()
    + "\n\n### Still open\n\n- **Shared** — review comment `55`\n\n---\n_Reviewed 3 diff pieces in 1 API call(s)._\n";
  const body = reviewSubmitBody(
    payload, "https://github.com/acme/app/pull/7#issuecomment-910", "http://artifact",
  );
  assert.ok(body.startsWith("## FixBrief AI review\n\n**Reviewed changes**"), "the review body starts with the run's coverage");
  assert.ok(body.includes("### Still open"), "the per-run block stays on the review");
  assert.ok(!body.includes("PR title") && !body.includes("PR description"), "the PR overview is not repeated on the review");
  assert.ok(!body.includes("Could not place on a changed file"), "checklist-only findings stay in the comment");
  assert.ok(!body.includes("unplaceable"), "the dropped section's findings are not duplicated");
  assert.ok(body.includes("_Reviewed 3 diff pieces"), "the run's footer (scope) stays");
  assert.match(body, /\[the FixBrief AI review comment\]\(https:\/\/github\.com\/acme\/app\/pull\/7#issuecomment-910\)/);
  assert.match(body, /\[download fix-brief\.md\]\(http:\/\/artifact\)/);
  const minimal = reviewSubmitBody(payload);
  assert.ok(!minimal.includes("the FixBrief AI review comment"), "no pointer without a comment url");
  assert.ok(!minimal.includes("download fix-brief.md"), "no brief link without a brief url");
});

test("review-body CLI writes a COMMENT event with the run-scoped summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-review-body-"));
  const payload = githubReviewPayload(
    [sig({ id: "RB1", title: "inline one" }) as any], 0.85, Number.POSITIVE_INFINITY, undefined, [],
    false, { title: "PR title", body: "PR description", files: [] }, 0.75, [],
  );
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "review-body",
    "--payload", join(dir, "review-payload.json"),
    "--comment-url", "https://github.com/acme/app/pull/7#issuecomment-910",
    "--brief-url", "http://artifact",
    "--out", join(dir, "review-submit.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const row = JSON.parse(readFileSync(join(dir, "review-submit.json"), "utf8"));
  assert.equal(row.event, "COMMENT");
  assert.ok(row.body.includes("**Reviewed changes**"), "the run's coverage is carried over");
  assert.ok(!row.body.includes("PR title") && !row.body.includes("PR description"), "the PR overview is not repeated");
  assert.match(row.body, /#issuecomment-910/);
  assert.match(row.body, /\[download fix-brief\.md\]\(http:\/\/artifact\)/);
});

test("overview --with-inline --drop-posted leaves the deleted review's comments out of open findings", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-drop-posted-"));
  const payload = githubReviewPayload(
    [sig({ id: "RB1", title: "inline one" }) as any], 0.85, Number.POSITIVE_INFINITY, undefined, [],
    false, { title: "t", body: "b", files: [] }, 0.75, [],
  );
  writeFileSync(join(dir, "review-payload.json"), JSON.stringify(payload));
  writeFileSync(join(dir, "posted-comments.json"), JSON.stringify([
    { id: 501, body: threadBody("High", "pending finding"), path: "a.py", line: 4 },
    { id: 502, body: threadBody("Medium", "file finding"), path: "b.py", line: 9 },
  ]));
  writeFileSync(join(dir, "review-comments.json"), JSON.stringify([
    { id: 501, body: threadBody("High", "pending finding"), path: "a.py", line: 4 },
  ]));
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "overview",
    "--payload", join(dir, "review-payload.json"),
    "--repo", "acme/app", "--pr", "7",
    "--posted", join(dir, "posted-comments.json"),
    "--drop-posted", join(dir, "review-comments.json"),
    "--with-inline",
    "--progress-id", join(dir, "progress-comment-id"),
    "--out", join(dir, "overview-comment.json"),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8"));
  assert.ok(!row.body.includes("discussion_r501"), "the deleted review's comment is not listed");
  assert.match(row.body, /discussion_r502/, "the surviving file comment stays listed");
  assert.match(row.body, /\*\*`a\.py:4`\*\*/, "the inline finding is appended verbatim");
});

test("checklist-section CLI extracts the section, or writes empty without one", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-section-"));
  const withSection = "## FixBrief AI review\n\nOverview.\n\n### FixBrief findings without a review thread\n\nEdit this comment.\n\n<!-- fixbrief-ai-checklist -->\n\n#### high: t\n\n- [ ] **t** (`a.py:3`)\n\n**Fix brief for an AI assistant:** [download fix-brief.md](http://artifact)\n";
  writeFileSync(join(dir, "previous.md"), withSection);
  writeFileSync(join(dir, "plain.md"), "## FixBrief AI review\n\nOverview without a checklist.\n");
  const run = (body: string, out: string) => spawnSync(process.execPath, [
    "--experimental-strip-types", "src/post-plan.ts", "checklist-section",
    "--body", join(dir, body), "--out", join(dir, out),
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  const withRun = run("previous.md", "section.md");
  assert.equal(withRun.status, 0, withRun.stderr);
  const section = readFileSync(join(dir, "section.md"), "utf8");
  assert.ok(section.startsWith("### FixBrief findings without a review thread"), "the section starts at its heading");
  assert.ok(section.includes("<!-- fixbrief-ai-checklist -->"), "the checklist marker is kept");
  assert.ok(!section.includes("download fix-brief.md"), "the brief block is not part of the section");
  const plainRun = run("plain.md", "empty.md");
  assert.equal(plainRun.status, 0, plainRun.stderr);
  assert.equal(readFileSync(join(dir, "empty.md"), "utf8"), "");
});
