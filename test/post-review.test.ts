import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergePostedComments } from "../src/post-review.ts";

function withOutDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "post-review-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("mergePostedComments dedupes by id across the three sources and skips rows without id", () => {
  withOutDir((dir) => {
    writeFileSync(join(dir, "review-comments.json"), JSON.stringify([
      { id: 1, body: "a", path: "x.ts", line: 3 },
      { id: 2, body: "b" },
    ]));
    writeFileSync(join(dir, "file-posted.json"), JSON.stringify([
      { id: 2, body: "b duplicate" },
      { id: 3, body: "c", path: "y.ts", line: null },
      { body: "no id" },
    ]));
    writeFileSync(join(dir, "reused-comments.json"), JSON.stringify([{ id: 4, body: "d" }]));
    mergePostedComments(dir);
    // path is dropped when undefined; line is always present (null when unknown), as in the old script.
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "posted-comments.json"), "utf8")), [
      { id: 1, body: "a", path: "x.ts", line: 3 },
      { id: 2, body: "b", line: null },
      { id: 3, body: "c", path: "y.ts", line: null },
      { id: 4, body: "d", line: null },
    ]);
  });
});

test("mergePostedComments treats missing inputs as empty", () => {
  withOutDir((dir) => {
    mergePostedComments(dir);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "posted-comments.json"), "utf8")), []);
  });
});

test("mergePostedComments falls back to [] when an input is unparseable", () => {
  withOutDir((dir) => {
    writeFileSync(join(dir, "review-comments.json"), "not json");
    mergePostedComments(dir);
    assert.equal(readFileSync(join(dir, "posted-comments.json"), "utf8"), "[]\n");
  });
});
