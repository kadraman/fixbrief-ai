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

test("pickChecklistComment prefers checklist-only comments over legacy unified comments", () => {
  const checklist = { id: 11, body: "<!-- fixbrief-ai-checklist --> old items" };
  const newerChecklist = { id: 12, body: "<!-- fixbrief-ai-checklist --> agent updates" };
  const unified = {
    id: 7,
    body: "<!-- fixbrief-ai-progress -->\noverview\n<!-- fixbrief-ai-checklist --> items",
  };
  const plain = { id: 13, body: "a human comment" };
  assert.deepEqual(pickChecklistComment([checklist, plain, unified]), checklist);
  assert.deepEqual(pickChecklistComment([unified, plain, checklist]), checklist, "order does not restore the legacy preference");
  assert.deepEqual(pickChecklistComment([checklist, newerChecklist, unified]), newerChecklist, "the newest checklist-only comment wins");
  assert.deepEqual(pickChecklistComment([plain, unified]), unified, "unified is the fallback when no checklist-only comment exists");
  assert.deepEqual(pickChecklistComment([plain, checklist]), checklist);
  assert.deepEqual(pickChecklistComment([checklist, { id: 14, body: "another human comment" }]), checklist);
  assert.equal(pickChecklistComment([plain]), null);
  assert.equal(pickChecklistComment([]), null);
});

test("pickChecklistComment keeps review-marker fallback overviews out of the checklist-only class", () => {
  const fallback = {
    id: 20,
    body: "<!-- fixbrief-ai-review -->\nfallback overview\n<!-- fixbrief-ai-checklist --> embedded items",
  };
  const checklist = { id: 21, body: "<!-- fixbrief-ai-checklist --> editable items" };
  assert.equal(isUnifiedChecklistComment(fallback.body), true);
  assert.equal(isUnifiedChecklistComment(checklist.body), false);
  assert.deepEqual(pickChecklistComment([fallback, checklist]), checklist);
  assert.deepEqual(pickChecklistComment([checklist, fallback]), checklist);
  assert.deepEqual(pickChecklistComment([fallback]), fallback, "a unified fallback remains the last-resort checklist source");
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
