import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOverview, resolveCommentIdFile, resolvePayloadPath } from "../src/post-flow.ts";
import { PROGRESS_MARKER } from "../src/progress.ts";

function withOutDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "post-flow-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function writeCommonFixtures(dir: string): void {
  writeFileSync(join(dir, "existing-review.json"), JSON.stringify({ threads: [], checklist: null, actor: "fixbrief-bot" }));
  writeFileSync(join(dir, "posted-comments.json"), "[]");
  writeFileSync(join(dir, "progress-comment-id"), "777\n");
}

test("resolvePayloadPath prefers deduped-payload.json", () => {
  withOutDir((dir) => {
    const fallback = join(dir, "review-payload.json");
    assert.equal(resolvePayloadPath(dir, fallback), fallback);
    writeFileSync(join(dir, "deduped-payload.json"), "{}");
    assert.equal(resolvePayloadPath(dir, fallback), join(dir, "deduped-payload.json"));
  });
});

test("resolveCommentIdFile prefers pr-comment-id", () => {
  withOutDir((dir) => {
    assert.equal(resolveCommentIdFile(dir), join(dir, "progress-comment-id"));
    writeFileSync(join(dir, "pr-comment-id"), "42\n");
    assert.equal(resolveCommentIdFile(dir), join(dir, "pr-comment-id"));
  });
});

test("buildOverview assembles overview-comment.json from the payload and checklist plan", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    const payloadPath = join(dir, "review-payload.json");
    writeFileSync(payloadPath, JSON.stringify({
      body: "Overview body\n\n---\n\n_Reviewed 1 diff piece._\n",
      comments: [],
      fileComments: [],
    }));
    writeFileSync(join(dir, "checklist-plan.json"), JSON.stringify({
      body: "### Checklist\n\n- [ ] item", includeInBrief: true,
    }));
    buildOverview({
      outDir: dir,
      repo: "owner/repo",
      pr: "5",
      reviewId: "999",
      briefUrl: "",
      payloadPath,
      commentIdFile: join(dir, "progress-comment-id"),
    });
    const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8")) as { id?: number; body: string };
    assert.equal(row.id, 777);
    assert.ok(row.body.startsWith(`${PROGRESS_MARKER}\n`));
    assert.ok(row.body.includes("Overview body"));
    assert.ok(row.body.includes("### Checklist"));
  });
});

test("buildOverview uses comment.md directly when create-review failed", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    writeFileSync(join(dir, "comment.md"), "Fallback overview body\n");
    buildOverview({
      outDir: dir,
      repo: "owner/repo",
      pr: "5",
      reviewId: "",
      briefUrl: "",
      payloadPath: join(dir, "review-payload.json"),
      commentIdFile: join(dir, "progress-comment-id"),
    });
    const row = JSON.parse(readFileSync(join(dir, "overview-comment.json"), "utf8")) as { id?: number; body: string };
    assert.equal(row.id, 777);
    assert.ok(row.body.startsWith(`${PROGRESS_MARKER}\n`));
    assert.ok(row.body.includes("Fallback overview body"));
  });
});
