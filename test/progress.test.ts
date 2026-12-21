import { test } from "node:test";
import assert from "node:assert/strict";
import { PROGRESS_MARKER, progressBody, ProgressReporter } from "../src/progress.ts";

test("progress comment has a stable hidden marker and workflow link", () => {
  const body = progressBody({
    state: "running",
    message: "Completed 2 of 10 review batches.",
    runUrl: "https://github.com/owner/repo/actions/runs/42",
  });
  assert.match(body, new RegExp(`^${PROGRESS_MARKER}`));
  assert.match(body, /Completed 2 of 10 review batches/);
  assert.match(body, /\[View workflow run\]\(https:\/\/github\.com\/owner\/repo\/actions\/runs\/42\)/);
});

test("progress body changes its heading when the workflow finishes", () => {
  assert.match(progressBody({ state: "complete", message: "Done." }), /review complete/);
  assert.match(progressBody({ state: "failed", message: "Check logs." }), /review failed/);
});

test("progress body keeps the checklist section when one is given", () => {
  const section = "### FixBrief findings without a review thread\n\n<!-- fixbrief-ai-checklist -->\n\n- [ ] **t** (`a.py:3`) — agent note";
  const body = progressBody({ state: "running", message: "Working.", checklist: section });
  assert.match(body, /fixbrief-ai-checklist/);
  assert.match(body, /agent note/);
  assert.ok(body.indexOf("Working.") < body.indexOf("### FixBrief"), "the section comes after the message");
  assert.ok(!progressBody({ state: "running", message: "Working.", checklist: "  " }).includes("fixbrief-ai-checklist"), "whitespace-only sections are dropped");
});

test("ProgressReporter fetches the comment once and keeps its checklist in every update", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  let fetched = 0;
  const commentBody = "<!-- fixbrief-ai-progress -->\n## FixBrief AI review\n\nOverview.\n\n### FixBrief findings without a review thread\n\n<!-- fixbrief-ai-checklist -->\n\n- [ ] **t** (`a.py:3`) — agent note\n";
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).includes("/issues/comments/")) {
      if (init?.method === "PATCH") {
        bodies.push(JSON.parse(init.body).body);
        return new Response("{}", { status: 200 });
      }
      fetched++;
      return new Response(JSON.stringify({ body: commentBody }), { status: 200 });
    }
    return originalFetch(url, init);
  }) as any;
  try {
    const reporter = new ProgressReporter({
      id: "777", repo: "acme/app", pr: "7", token: "t", totalBatches: 1, runs: 1,
    });
    reporter.update("Starting.");
    reporter.batchComplete(1);
    await reporter.flush();
    assert.equal(fetched, 1, "the comment is fetched once, not per update");
    assert.equal(bodies.length, 2);
    for (const body of bodies) {
      assert.match(body, /fixbrief-ai-checklist/, "every update keeps the checklist section");
      assert.match(body, /agent note/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
