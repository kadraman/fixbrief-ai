import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_MARKER } from "../src/findings.ts";
import { buildOverview, resolvePayloadPath } from "../src/post-flow.ts";

function withOutDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "post-flow-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function writeCommonFixtures(dir: string): void {
  writeFileSync(join(dir, "existing-review.json"), JSON.stringify({ threads: [], checklist: null, actor: "fixbrief-bot" }));
  writeFileSync(join(dir, "posted-comments.json"), "[]");
}

function writePayload(dir: string, body = "Overview body\n\n---\n\n_Reviewed 1 diff piece._\n"): string {
  const payloadPath = join(dir, "review-payload.json");
  writeFileSync(payloadPath, JSON.stringify({ body, comments: [], fileComments: [] }));
  return payloadPath;
}

function readOverview(dir: string): { body: string } {
  return JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8")) as { body: string };
}

const CHECKLIST_SECTION = "### FixBrief findings without a review thread\n\n<!-- fixbrief-ai-checklist -->\n\nitem";

test("resolvePayloadPath prefers deduped-payload.json", () => {
  withOutDir((dir) => {
    const fallback = join(dir, "review-payload.json");
    assert.equal(resolvePayloadPath(dir, fallback), fallback);
    writeFileSync(join(dir, "deduped-payload.json"), "{}");
    assert.equal(resolvePayloadPath(dir, fallback), join(dir, "deduped-payload.json"));
  });
});

test("buildOverview assembles the review body under the review marker", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    const payloadPath = writePayload(dir);
    buildOverview({ outDir: dir, repo: "owner/repo", pr: "5", reviewId: "999", briefUrl: "", payloadPath });
    const row = readOverview(dir);
    assert.ok(row.body.startsWith(`${REVIEW_MARKER}\n`));
    assert.ok(row.body.includes("Overview body"));
  });
});

test("buildOverview links the checklist comment instead of embedding the section", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    const payloadPath = writePayload(dir, "Overview.\n");
    writeFileSync(join(dir, "checklist-plan.json"), JSON.stringify({ body: CHECKLIST_SECTION, includeInBrief: true }));
    writeFileSync(join(dir, "checklist-comment.json"), JSON.stringify({ id: 42, body: CHECKLIST_SECTION }));
    buildOverview({ outDir: dir, repo: "owner/repo", pr: "5", reviewId: "999", briefUrl: "", payloadPath });
    const row = readOverview(dir);
    assert.match(row.body, /\[the checklist comment\]\(https:\/\/github\.com\/owner\/repo\/pull\/5#issuecomment-42\)/);
    assert.ok(!row.body.includes("### FixBrief findings"), "the section itself is not embedded in the review body");
  });
});

test("buildOverview embeds the checklist section in fallback (embedChecklist) mode", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    const payloadPath = writePayload(dir, "Overview.\n");
    writeFileSync(join(dir, "checklist-plan.json"), JSON.stringify({ body: CHECKLIST_SECTION, includeInBrief: true }));
    writeFileSync(join(dir, "checklist-comment.json"), JSON.stringify({ id: 42, body: CHECKLIST_SECTION }));
    buildOverview({ outDir: dir, repo: "owner/repo", pr: "5", reviewId: "999", briefUrl: "", payloadPath, embedChecklist: true });
    const row = readOverview(dir);
    assert.match(row.body, /### FixBrief findings without a review thread/);
    assert.ok(!row.body.includes("the checklist comment]("), "no checklist link in embed mode");
  });
});

test("buildOverview uses comment.md directly when create-review failed", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    writeFileSync(join(dir, "comment.md"), "Fallback overview body\n");
    buildOverview({
      outDir: dir, repo: "owner/repo", pr: "5", reviewId: "", briefUrl: "",
      payloadPath: join(dir, "review-payload.json"),
    });
    const row = readOverview(dir);
    assert.ok(row.body.startsWith(`${REVIEW_MARKER}\n`));
    assert.ok(row.body.includes("Fallback overview body"));
  });
});
