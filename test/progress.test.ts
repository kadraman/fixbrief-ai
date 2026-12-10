import { test } from "node:test";
import assert from "node:assert/strict";
import { PROGRESS_MARKER, progressBody } from "../src/progress.ts";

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
