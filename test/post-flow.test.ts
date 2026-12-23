import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { REVIEW_MARKER } from "../src/findings.ts";
import { buildOverview, publishBodyOnlyReview, resolvePayloadPath } from "../src/post-flow.ts";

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

test("buildOverview republishes comment.md without duplicating its checklist", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    writeFileSync(join(dir, "comment.md"), `Fallback overview body\n\n${CHECKLIST_SECTION}\n`);
    writeFileSync(join(dir, "checklist-plan.json"), JSON.stringify({ body: CHECKLIST_SECTION, includeInBrief: true }));
    writeFileSync(join(dir, "checklist-comment.json"), JSON.stringify({ id: 42, body: CHECKLIST_SECTION }));
    buildOverview({
      outDir: dir, repo: "owner/repo", pr: "5", reviewId: "", briefUrl: "http://artifact",
      payloadPath: join(dir, "review-payload.json"), embedChecklist: true,
    });
    const row = readOverview(dir);
    assert.ok(row.body.startsWith(`${REVIEW_MARKER}\n`));
    assert.ok(row.body.includes("Fallback overview body"));
    assert.equal(row.body.split("<!-- fixbrief-ai-checklist -->").length - 1, 1);
    assert.equal(row.body.split("### FixBrief findings without a review thread").length - 1, 1);
    assert.ok(!row.body.includes("the checklist comment]("), "the already embedded checklist is not linked again");
    assert.match(row.body, /\[download fix-brief\.md\]\(http:\/\/artifact\)/);
  });
});

test("buildOverview ignores a stale comment.md outside fallback mode", () => {
  withOutDir((dir) => {
    writeCommonFixtures(dir);
    const payloadPath = writePayload(dir, "Current body-only overview\n");
    writeFileSync(join(dir, "comment.md"), "Stale fallback overview\n");
    buildOverview({
      outDir: dir, repo: "owner/repo", pr: "5", reviewId: "", briefUrl: "", payloadPath,
      embedChecklist: false,
    });
    const row = readOverview(dir);
    assert.match(row.body, /Current body-only overview/);
    assert.ok(!row.body.includes("Stale fallback overview"));
  });
});

function installFakeGh(dir: string): { bin: string; log: string; body: string } {
  const bin = join(dir, "bin");
  const script = join(dir, "fake-gh.mjs");
  const log = join(dir, "gh-log.jsonl");
  const body = join(dir, "fallback-body.md");
  mkdirSync(bin);
  writeFileSync(script, `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] === "--method" && args[2] === "POST") {
  if (args[3].endsWith("/reviews")) {
    console.error("forced review failure");
    process.exit(1);
  }
  if (args[3].includes("/issues/") && args[3].endsWith("/comments")) {
    const value = args.find((arg) => arg.startsWith("body="));
    fs.writeFileSync(process.env.FAKE_GH_BODY, value ? value.slice(5) : "");
    console.log("12345");
    process.exit(0);
  }
}
console.log("{}");
`);
  if (process.platform === "win32") {
    writeFileSync(join(bin, "gh.cmd"), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const launcher = join(bin, "gh");
    writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(launcher, 0o755);
  }
  return { bin, log, body };
}

test("publishBodyOnlyReview posts the assembled overview unchanged when review creation fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "post-flow-fallback-"));
  const keys = ["PATH", "FAKE_GH_LOG", "FAKE_GH_BODY"] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    const fake = installFakeGh(dir);
    process.env.PATH = `${fake.bin}${delimiter}${process.env.PATH ?? ""}`;
    process.env.FAKE_GH_LOG = fake.log;
    process.env.FAKE_GH_BODY = fake.body;
    const prebuilt = `${REVIEW_MARKER}\nOverview body\n\n_Findings without a review thread: [the checklist comment](https://github.com/owner/repo/pull/5#issuecomment-42)._\n`;
    writeFileSync(join(dir, "overview-comment.json"), JSON.stringify({ body: prebuilt }));
    writeFileSync(join(dir, "checklist-comment.json"), JSON.stringify({ id: 42, body: CHECKLIST_SECTION }));

    const published = publishBodyOnlyReview({
      outDir: dir, repo: "owner/repo", pr: "5", reviewId: "", payloadPath: join(dir, "unused.json"),
    });

    assert.equal(published, true);
    const calls = readFileSync(fake.log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(calls.map((call) => call.slice(0, 4)), [
      ["api", "--method", "POST", "repos/owner/repo/pulls/5/reviews"],
      ["api", "--method", "POST", "repos/owner/repo/issues/5/comments"],
    ]);
    const body = readFileSync(fake.body, "utf8");
    assert.equal(body, prebuilt, "the fallback must not rebuild or copy the linked checklist");
    assert.match(body, /#issuecomment-42/);
    assert.equal(body.includes("<!-- fixbrief-ai-checklist -->"), false);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "checklist-comment.json"), "utf8")), { id: 42, body: CHECKLIST_SECTION });
    assert.equal(readFileSync(join(dir, "pr-comment-id"), "utf8"), "12345\n");
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
