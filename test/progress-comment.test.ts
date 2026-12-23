import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFinishBody, buildProgressBody } from "../src/progress-comment.ts";
import { PROGRESS_MARKER } from "../src/progress.ts";

test("progress body matches the format scripts/progress-comment.sh built", () => {
  assert.equal(
    buildProgressBody({ scope: "full", diffBytes: "1234", runUrl: "https://example.com/run" }),
    `${PROGRESS_MARKER}\n## FixBrief AI review in progress\n\n`
    + "The review is running. It will update this comment as batches complete and replace it with the final status.\n\n"
    + "- Scope: `full`\n- Diff sent for review: `1234` bytes\n\n[View workflow run](https://example.com/run)",
  );
});

test("progress body without a run URL keeps the trailing blank line and no link", () => {
  const body = buildProgressBody({ scope: "incremental", diffBytes: "0" });
  assert.ok(body.endsWith("- Diff sent for review: `0` bytes\n\n"));
  assert.ok(!body.includes("View workflow run"));
});

test("progress body appends the preserved checklist section without its trailing newlines", () => {
  // The base body ends with "bytes\n\n" (no run URL) and the old script appended "\n\n" + $(cat file).
  const body = buildProgressBody({ scope: "full", diffBytes: "1", checklist: "### Checklist\n\n- [ ] item\n\n" });
  assert.ok(body.endsWith("bytes\n\n\n\n### Checklist\n\n- [ ] item"));
});

test("finish body: success and failure formats match the action's finish step", () => {
  assert.equal(
    buildFinishBody({ jobStatus: "success", runUrl: "https://x" }),
    `${PROGRESS_MARKER}\n## FixBrief AI review complete\n\n`
    + "The review finished. See the review above and the workflow run for details.\n\n[View workflow run](https://x)",
  );
  assert.equal(
    buildFinishBody({ jobStatus: "failure", runUrl: "https://x" }),
    `${PROGRESS_MARKER}\n## FixBrief AI review failed\n\n`
    + "The review workflow finished with status `failure`. Check the logs for details.\n\n[View workflow run](https://x)",
  );
});
