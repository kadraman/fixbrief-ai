import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UsageCollector, formatUsageCommentBody, formatUsageFooter, normalizeUsage, summarizeUsage,
  type TokenUsage, type UsageKind, type UsageStatus,
} from "../src/usage.ts";

function add(
  collector: UsageCollector, id: string, kind: UsageKind, attempt: number,
  usage: TokenUsage | null, status: UsageStatus = "ok", provider = "openai",
): void {
  collector.record(
    { collector, id, kind, run: 1, batch: "1/1:a.py", depth: 0 },
    { provider, model: "mock-model", attempt, status, httpStatus: status === "ok" ? 200 : 500, usage },
  );
}

test("normalizeUsage handles OpenAI, Anthropic, derived totals, and malformed data", () => {
  assert.deepEqual(normalizeUsage("openai", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }), {
    inputTokens: 10, outputTokens: 4, totalTokens: 14,
  });
  assert.deepEqual(normalizeUsage("anthropic", { input_tokens: 8, output_tokens: 3 }), {
    inputTokens: 8, outputTokens: 3, totalTokens: 11,
    inputBreakdown: { uncachedInputTokens: 8, cacheCreationInputTokens: null, cacheReadInputTokens: null },
  });
  assert.deepEqual(normalizeUsage("openai", { prompt_tokens: 2 }), {
    inputTokens: 2, outputTokens: null, totalTokens: null,
  });
  assert.equal(normalizeUsage("openai", { prompt_tokens: "10", completion_tokens: null }), null);
  assert.equal(normalizeUsage("openai", null), null);
});

test("normalizeUsage includes Anthropic cache tokens and preserves their exact breakdown", () => {
  const usage = normalizeUsage("anthropic", {
    input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: 20, cache_read_input_tokens: 30,
  });
  assert.deepEqual(usage, {
    inputTokens: 60, outputTokens: 4, totalTokens: 64,
    inputBreakdown: { uncachedInputTokens: 10, cacheCreationInputTokens: 20, cacheReadInputTokens: 30 },
  });

  const collector = new UsageCollector();
  add(collector, "cached", "review", 1, usage, "ok", "anthropic");
  const summary = collector.snapshot();
  assert.equal(summary.totals.inputTokens, 60);
  assert.equal(summary.totals.totalTokens, 64);
  assert.deepEqual(summary.totals.inputBreakdown, {
    uncachedInputTokens: 10, cacheCreationInputTokens: 20, cacheReadInputTokens: 30,
  });
  assert.equal(summary.totals.partialUsageCalls, 0);
  assert.equal(summary.totals.complete, true);
});

test("summarizeUsage marks missing Anthropic cache components as partial", () => {
  const collector = new UsageCollector();
  const usage = normalizeUsage("anthropic", { input_tokens: 8, output_tokens: 3 });
  add(collector, "partial", "review", 1, usage, "ok", "anthropic");
  const summary = collector.snapshot();
  assert.equal(summary.totals.partialUsageCalls, 1);
  assert.equal(summary.totals.complete, false);
  assert.deepEqual(summary.totals.inputBreakdown, {
    uncachedInputTokens: 8, cacheCreationInputTokens: null, cacheReadInputTokens: null,
  });
  assert.match(formatUsageFooter(summary), /partial data: 0 missing, 1 incomplete/);
});

test("summarizeUsage sorts calls and preserves unknown and partial totals", () => {
  const collector = new UsageCollector();
  add(collector, "b", "consistency", 1, { inputTokens: 5, outputTokens: 2, totalTokens: 7 });
  add(collector, "a", "review", 2, null, "http-error");
  add(collector, "a", "review", 1, { inputTokens: 1, outputTokens: null, totalTokens: null });
  const summary = collector.snapshot();
  assert.deepEqual(summary.calls.map((call) => [call.id, call.attempt]), [["a", 1], ["a", 2], ["b", 1]]);
  assert.deepEqual(Object.keys(summary.byKind), ["consistency", "review"]);
  assert.equal(summary.totals.calls, 3);
  assert.equal(summary.totals.reportedCalls, 2);
  assert.equal(summary.totals.missingUsageCalls, 1);
  assert.equal(summary.totals.partialUsageCalls, 1);
  assert.equal(summary.totals.inputTokens, 6);
  assert.equal(summary.totals.outputTokens, 2);
  assert.equal(summary.totals.totalTokens, 7);
  assert.equal(summary.totals.complete, false);
  assert.match(formatUsageFooter(summary), /7 tokens \(6 input \/ 2 output\) across 3 calls/);
  assert.match(formatUsageFooter(summary), /partial data: 1 missing, 1 incomplete/);
});

test("summarizeUsage is independent of record insertion order", () => {
  const first = new UsageCollector();
  const second = new UsageCollector();
  add(first, "a", "review", 1, { inputTokens: 1, outputTokens: 2, totalTokens: 3 });
  add(first, "b", "repair", 1, { inputTokens: 4, outputTokens: 5, totalTokens: 9 });
  add(second, "b", "repair", 1, { inputTokens: 4, outputTokens: 5, totalTokens: 9 });
  add(second, "a", "review", 1, { inputTokens: 1, outputTokens: 2, totalTokens: 3 });
  assert.deepEqual(first.snapshot(), second.snapshot());
  assert.deepEqual(summarizeUsage(first.snapshot().calls), first.snapshot());
});

test("formatUsageFooter keeps small values exact and approximates large summaries", () => {
  const large = new UsageCollector();
  add(large, "large", "review", 1, { inputTokens: 4000, outputTokens: 600, totalTokens: 4600 });
  assert.equal(large.snapshot().totals.totalTokens, 4600);
  assert.equal(formatUsageFooter(large.snapshot()),
    "_LLM usage: ~4.6k tokens (4.0k input / 0.6k output) across 1 call._");

  const skewed = new UsageCollector();
  add(skewed, "skewed", "review", 1, { inputTokens: 1000, outputTokens: 21, totalTokens: 1021 });
  assert.equal(formatUsageFooter(skewed.snapshot()),
    "_LLM usage: ~1.0k tokens (1.0k input / 21 output) across 1 call._");

  const small = new UsageCollector();
  add(small, "small", "review", 1, { inputTokens: 40, outputTokens: 6, totalTokens: 46 });
  assert.equal(formatUsageFooter(small.snapshot()),
    "_LLM usage: 46 tokens (40 input / 6 output) across 1 call._");
});

test("formatUsageFooter describes a zero-call run without inventing tokens", () => {
  const summary = new UsageCollector().snapshot();
  assert.equal(summary.totals.calls, 0);
  assert.equal(summary.totals.inputTokens, null);
  assert.equal(summary.totals.complete, true);
  assert.equal(formatUsageFooter(summary), "_LLM usage: no API calls._");
});

test("formatUsageCommentBody renders the quiet-run usage comment", () => {
  const collector = new UsageCollector();
  add(collector, "a", "review", 1, { inputTokens: 4000, outputTokens: 600, totalTokens: 4600 });
  const body = formatUsageCommentBody({
    summary: collector.snapshot(),
    provider: "openai",
    model: "gpt-test",
    reviewScope: "Reviewed changes since abc1234 (incremental push), not the full pull request.",
    workflowRunUrl: "https://github.com/owner/repo/actions/runs/123",
  });
  assert.match(body, /^No additional findings in this push\./);
  assert.match(body, /~4\.6k tokens \(4\.0k input \/ 0\.6k output\) across 1 call/);
  assert.match(body, /Provider: openai · Model: gpt-test/);
  assert.match(body, /Reviewed changes since abc1234 \(incremental push\)/);
  assert.match(body, /\[Workflow run\]\(https:\/\/github\.com\/owner\/repo\/actions\/runs\/123\)/);
});

test("formatUsageCommentBody omits the workflow link when not in Actions", () => {
  const collector = new UsageCollector();
  add(collector, "a", "review", 1, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  const body = formatUsageCommentBody({
    summary: collector.snapshot(),
    provider: "anthropic",
    model: "claude-test",
    reviewScope: "Reviewed the full pull request diff against origin/main.",
  });
  assert.ok(!body.includes("Workflow run"));
  assert.match(body, /Provider: anthropic · Model: claude-test/);
});

test("formatUsageCommentBody includes the cost footer when provided", () => {
  const collector = new UsageCollector();
  add(collector, "a", "review", 1, { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 });
  const body = formatUsageCommentBody({
    summary: collector.snapshot(),
    provider: "openai",
    model: "gpt-test",
    reviewScope: "Reviewed the full pull request diff.",
    costFooter: "_Estimated cost: ~$0.02._",
  });
  assert.match(body, /Estimated cost: ~\$0\.02/);
});

test("formatUsageCommentBody joins lines with real newlines, not literal backslash-n", () => {
  const collector = new UsageCollector();
  add(collector, "a", "review", 1, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  const body = formatUsageCommentBody({
    summary: collector.snapshot(),
    provider: "openai",
    model: "gpt-test",
    reviewScope: "Reviewed the full pull request diff.",
  });
  assert.ok(body.includes("\n"), "body contains real line breaks");
  assert.ok(!body.includes("\\n"), "body contains no literal backslash-n text");
  const lines = body.split("\n");
  assert.equal(lines[0], "No additional findings in this push.");
  assert.ok(lines.length > 3, "body spans multiple lines");
});
