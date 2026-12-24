import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UsageCollector, formatUsageFooter, normalizeUsage, summarizeUsage,
  type TokenUsage, type UsageKind, type UsageStatus,
} from "../src/usage.ts";

function add(
  collector: UsageCollector, id: string, kind: UsageKind, attempt: number,
  usage: TokenUsage | null, status: UsageStatus = "ok",
): void {
  collector.record(
    { collector, id, kind, run: 1, batch: "1/1:a.py", depth: 0 },
    { provider: "openai", model: "mock-model", attempt, status, httpStatus: status === "ok" ? 200 : 500, usage },
  );
}

test("normalizeUsage handles OpenAI, Anthropic, derived totals, and malformed data", () => {
  assert.deepEqual(normalizeUsage("openai", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }), {
    inputTokens: 10, outputTokens: 4, totalTokens: 14,
  });
  assert.deepEqual(normalizeUsage("anthropic", { input_tokens: 8, output_tokens: 3 }), {
    inputTokens: 8, outputTokens: 3, totalTokens: 11,
  });
  assert.deepEqual(normalizeUsage("openai", { prompt_tokens: 2 }), {
    inputTokens: 2, outputTokens: null, totalTokens: null,
  });
  assert.equal(normalizeUsage("openai", { prompt_tokens: "10", completion_tokens: null }), null);
  assert.equal(normalizeUsage("openai", null), null);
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
  assert.match(formatUsageFooter(summary), /6 input, 2 output, 7 total tokens across 3 calls/);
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

test("formatUsageFooter describes a zero-call run without inventing tokens", () => {
  const summary = new UsageCollector().snapshot();
  assert.equal(summary.totals.calls, 0);
  assert.equal(summary.totals.inputTokens, null);
  assert.equal(summary.totals.complete, true);
  assert.equal(formatUsageFooter(summary), "_LLM usage: no API calls._");
});
