import { test } from "node:test";
import assert from "node:assert/strict";
import { parseThreadPage, pickChecklistComment } from "../src/github-threads.ts";

test("parseThreadPage keeps a null current line and the original line", () => {
  const parsed = parseThreadPage({
    data: {
      viewer: { login: "github-actions" },
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [{
              isResolved: false,
              comments: { nodes: [{ databaseId: 1, body: "x", path: "a.py", line: null, originalLine: 10, author: { login: "github-actions" } }] },
            }],
          },
        },
      },
    },
  });
  assert.equal(parsed.threads[0].line, null);
  assert.equal(parsed.threads[0].originalLine, 10);
  assert.equal(parsed.actor, "github-actions");
});

test("pickChecklistComment prefers the unified comment over a legacy checklist comment", () => {
  const legacy = { id: 11, body: "<!-- fixbrief-ai-checklist --> old items" };
  const unified = {
    id: 7,
    body: "<!-- fixbrief-ai-progress -->\noverview\n<!-- fixbrief-ai-checklist --> items",
  };
  const plain = { id: 12, body: "a human comment" };
  assert.deepEqual(pickChecklistComment([legacy, plain, unified]), unified);
  assert.deepEqual(pickChecklistComment([plain, legacy]), legacy);
  assert.deepEqual(pickChecklistComment([legacy, { id: 13, body: "another human comment" }]), legacy);
  assert.equal(pickChecklistComment([plain]), null);
  assert.equal(pickChecklistComment([]), null);
});
