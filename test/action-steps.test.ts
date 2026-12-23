import { test } from "node:test";
import assert from "node:assert/strict";
import { computeReviewScope } from "../src/action-steps.ts";

test("computeReviewScope: incremental push names the short SHA", () => {
  assert.equal(
    computeReviewScope({
      scope: "incremental", beforeSha: "abcdef1234567890", baseRef: "main", shorten: () => "abcdef1",
    }),
    "Reviewed changes since abcdef1 (incremental push), not the full pull request.",
  );
});

test("computeReviewScope: full review names the base branch", () => {
  assert.equal(
    computeReviewScope({ scope: "full", baseRef: "main", shorten: () => "x" }),
    "Reviewed the full pull request diff against origin/main.",
  );
});

test("computeReviewScope: incremental without a before SHA falls back to the full text", () => {
  assert.equal(
    computeReviewScope({ scope: "incremental", baseRef: "main", shorten: () => "x" }),
    "Reviewed the full pull request diff against origin/main.",
  );
});
