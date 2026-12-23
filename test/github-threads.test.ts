import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isUnifiedChecklistComment, parseThreadPage, pickChecklistComment, pickPreviousReviewBody,
} from "../src/github-threads.ts";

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

test("pickChecklistComment selects the newest checklist state across comment forms", () => {
  const oldUnified = {
    id: 7,
    body: "<!-- fixbrief-ai-progress -->\nold overview\n<!-- fixbrief-ai-checklist --> old items",
  };
  const oldChecklist = { id: 11, body: "<!-- fixbrief-ai-checklist --> old standalone items" };
  const newChecklist = { id: 12, body: "<!-- fixbrief-ai-checklist --> newer standalone updates" };
  const newUnified = {
    id: 13,
    body: "<!-- fixbrief-ai-progress -->\nnew overview\n<!-- fixbrief-ai-checklist --> new unified agent updates",
  };
  const plain = { id: 14, body: "a human comment" };
  assert.deepEqual(pickChecklistComment([newChecklist, plain, oldUnified]), newChecklist);
  assert.deepEqual(pickChecklistComment([oldUnified, plain, newChecklist]), newChecklist, "array order does not override recency");
  assert.deepEqual(pickChecklistComment([oldChecklist, newUnified]), newUnified, "a newer unified comment preserves its newer agent updates");
  assert.deepEqual(pickChecklistComment([newUnified, oldChecklist]), newUnified, "a newer unified comment wins in either array order");
  assert.deepEqual(pickChecklistComment([newUnified, { id: 15, body: "<!-- fixbrief-ai-checklist --> newest standalone" }]), {
    id: 15, body: "<!-- fixbrief-ai-checklist --> newest standalone",
  });
  assert.deepEqual(pickChecklistComment([plain, oldUnified]), oldUnified);
  assert.deepEqual(pickChecklistComment([plain, newChecklist]), newChecklist);
  assert.deepEqual(pickChecklistComment([newChecklist, { id: 16, body: "another human comment" }]), newChecklist);
  assert.equal(pickChecklistComment([plain]), null);
  assert.equal(pickChecklistComment([]), null);
});

test("review-marker fallback overviews are unified and compete by recency", () => {
  const fallback = {
    id: 20,
    body: "<!-- fixbrief-ai-review -->\nfallback overview\n<!-- fixbrief-ai-checklist --> embedded items",
  };
  const checklist = { id: 21, body: "<!-- fixbrief-ai-checklist --> editable items" };
  const newerFallback = {
    id: 22,
    body: "<!-- fixbrief-ai-review -->\nnewer fallback\n<!-- fixbrief-ai-checklist --> newer embedded updates",
  };
  assert.equal(isUnifiedChecklistComment(fallback.body), true);
  assert.equal(isUnifiedChecklistComment(checklist.body), false);
  assert.deepEqual(pickChecklistComment([fallback, checklist]), checklist);
  assert.deepEqual(pickChecklistComment([checklist, newerFallback]), newerFallback);
  assert.deepEqual(pickChecklistComment([newerFallback, checklist]), newerFallback, "array order does not override recency");
  assert.deepEqual(pickChecklistComment([fallback]), fallback);
});

test("pickPreviousReviewBody returns the latest marked review by the actor", () => {
  const marker = "<!-- fixbrief-ai-review -->";
  const rows = [
    { id: 1, body: `${marker}\nfirst overview`, user: { login: "github-actions[bot]" } },
    { id: 2, body: "a human review", user: { login: "someone" } },
    { id: 3, body: `${marker}\nsecond overview`, user: { login: "github-actions[bot]" } },
    { id: 4, body: `${marker}\nother actor overview`, user: { login: "someone-else" } },
  ];
  assert.equal(pickPreviousReviewBody(rows, "github-actions[bot]"), `${marker}\nsecond overview`);
  assert.equal(pickPreviousReviewBody(rows, "GitHub-Actions[Bot]"), `${marker}\nsecond overview`, "login match is case-insensitive");
  assert.equal(pickPreviousReviewBody(rows, "nobody"), null);
  assert.equal(pickPreviousReviewBody(rows), `${marker}\nother actor overview`, "without an actor the last marked review wins");
  assert.equal(pickPreviousReviewBody([{ id: 5, body: "no marker here", user: { login: "github-actions[bot]" } }], "github-actions[bot]"), null);
  assert.equal(pickPreviousReviewBody([], "github-actions[bot]"), null);
});
