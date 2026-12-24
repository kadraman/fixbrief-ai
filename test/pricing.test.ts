import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  estimateDryRunCost, formatCostAmount, formatCostFooter, loadPricingConfig,
  parsePricingJson, priceUsageSummary,
  type CostSummary, type PricingConfig,
} from "../src/pricing.ts";
import { summarizeUsage, type TokenUsage, type UsageCall, type UsageKind } from "../src/usage.ts";

function config(providers: Record<string, unknown>, currency = "USD"): PricingConfig {
  return parsePricingJson(JSON.stringify({ currency, providers }));
}

function call(
  id: string, kind: UsageKind, provider: string, model: string,
  usage: TokenUsage | null, attempt = 1,
): UsageCall {
  return {
    id, kind, run: 1, batch: "batch", depth: 0, provider, model, attempt,
    status: "ok", httpStatus: 200, usage,
  };
}

function usage(inputTokens: number | null, outputTokens: number | null): TokenUsage {
  return {
    inputTokens, outputTokens,
    totalTokens: inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens,
  };
}

function closeTo(actual: number | null, expected: number): void {
  assert.notEqual(actual, null);
  assert.ok(Math.abs(actual! - expected) < 1e-12, `${actual} != ${expected}`);
}

const basicProviders = {
  openai: {
    "gpt-test": { inputPerMillion: 2, outputPerMillion: 4 },
  },
};

test("parsePricingJson normalizes currency, providers, and bare model ids", () => {
  const parsed = parsePricingJson(JSON.stringify({
    currency: "eur",
    providers: {
      " OpenAI ": {
        "Vendor/GPT-Test": { inputPerMillion: 1 },
        "*": { outputPerMillion: 2 },
      },
      "*": { "*": { inputPerMillion: 3 } },
    },
  }));
  assert.equal(parsed.currency, "EUR");
  assert.deepEqual(parsed.providers, {
    openai: {
      "*": { outputPerMillion: 2 },
      "gpt-test": { inputPerMillion: 1 },
    },
    "*": { "*": { inputPerMillion: 3 } },
  });
  assert.equal(parsePricingJson('{"providers":{"*":{"*":{"inputPerMillion":0}}}}').currency, "USD");
});

test("loadPricingConfig supports blank, inline, @file, and bare paths", () => {
  assert.equal(loadPricingConfig(), null);
  assert.equal(loadPricingConfig("  \n\t"), null);
  const inline = '  {"providers":{"openai":{"m":{"inputPerMillion":1}}}}  ';
  assert.deepEqual(loadPricingConfig(inline), parsePricingJson(inline));

  const directory = mkdtempSync(join(tmpdir(), "fixbrief-pricing-"));
  const path = join(directory, "pricing.json");
  try {
    writeFileSync(path, inline, "utf8");
    assert.deepEqual(loadPricingConfig(path), parsePricingJson(inline));
    assert.deepEqual(loadPricingConfig(`  @${path}  `), parsePricingJson(inline));
    assert.throws(() => loadPricingConfig(join(directory, "missing.json")), /unable to read pricing config/i);
    writeFileSync(path, "{not json", "utf8");
    assert.throws(() => loadPricingConfig(path), /invalid pricing json/i);
    writeFileSync(path, '{"providers":{}}', "utf8");
    assert.throws(() => loadPricingConfig(path), /invalid pricing schema/i);
    assert.throws(() => loadPricingConfig("@"), /path/i);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("example pricing file is schema-valid and covers the documented model snapshot", () => {
  const path = fileURLToPath(new URL("../examples/pricing.json", import.meta.url));
  const pricing = loadPricingConfig(path)!;
  assert.equal(pricing.currency, "USD");
  assert.deepEqual(Object.keys(pricing.providers.openai).sort(), [
    "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra",
  ]);
  assert.deepEqual(Object.keys(pricing.providers.anthropic).sort(), [
    "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6",
  ]);
  assert.deepEqual(pricing.providers.openai["gpt-6.1-terra"], {
    inputPerMillion: 1, outputPerMillion: 5,
  });
  assert.deepEqual(pricing.providers.anthropic["claude-opus-5-6"], {
    inputPerMillion: 4, outputPerMillion: 20, cacheCreationPerMillion: 5, cacheReadPerMillion: 0.2,
  });
});

test("parsePricingJson rejects malformed schema, rates, and unknown rate fields", () => {
  const invalid = [
    "null",
    "[]",
    "{}",
    '{"providers":{}}',
    '{"currency":"US","providers":{"*":{"*":{"inputPerMillion":1}}}}',
    '{"currency":123,"providers":{"*":{"*":{"inputPerMillion":1}}}}',
    '{"providers":{"openai":{}}}',
    '{"providers":{"openai":{"m":{}}}}',
    '{"providers":{"openai":{"m":{"inputPerMillion":-1}}}}',
    '{"providers":{"openai":{"m":{"inputPerMillion":"1"}}}}',
    '{"providers":{"openai":{"m":{"inputPerMillion":1e999}}}}',
    '{"providers":{"openai":{"m":{"inputPerMillion":1,"outputPerMilllion":2}}}}',
    '{"providers":{"openai":{"m":[]}}}',
  ];
  for (const text of invalid) assert.throws(() => parsePricingJson(text), /invalid pricing/i, text);
  assert.throws(() => parsePricingJson('{"providers":{"OpenAI":{"m":{"inputPerMillion":1}},"openai":{"m":{"inputPerMillion":2}}}}'), /duplicate normalized provider/);
  assert.throws(() => parsePricingJson('{"providers":{"openai":{"Vendor/m":{"inputPerMillion":1},"m":{"inputPerMillion":2}}}}'), /duplicate normalized model/);
  assert.throws(() => parsePricingJson("{bad"), /invalid pricing json/i);
});

test("rate lookup follows exact, provider wildcard, global model, then global wildcard precedence", () => {
  const pricing = config({
    "*": {
      "*": { inputPerMillion: 1, outputPerMillion: 10 },
      "gpt-test": { inputPerMillion: 2, outputPerMillion: 20 },
    },
    openai: {
      "*": { inputPerMillion: 4, outputPerMillion: 40 },
      "gpt-test": { inputPerMillion: 8, outputPerMillion: 80 },
    },
  });
  const makeSummary = (provider: string, model: string) => summarizeUsage([
    call("call", "review", provider, model, usage(1_000_000, 1_000_000)),
  ]);
  assert.equal(priceUsageSummary(makeSummary("openai", "vendor/gpt-test"), pricing)!.totalCost, 88);
  assert.equal(priceUsageSummary(makeSummary("openai", "other"), pricing)!.totalCost, 44);
  assert.equal(priceUsageSummary(makeSummary("other", "gpt-test"), pricing)!.totalCost, 22);
  assert.equal(priceUsageSummary(makeSummary("other", "other"), pricing)!.totalCost, 11);
});

test("specific rules can inherit individual rates from less-specific rules", () => {
  const pricing = config({
    "*": { "*": { inputPerMillion: 1, outputPerMillion: 2 } },
    openai: { "gpt-test": { inputPerMillion: 10 } },
  });
  const summary = summarizeUsage([
    call("call", "review", "openai", "gpt-test", usage(1_000_000, 1_000_000)),
  ]);
  const cost = priceUsageSummary(summary, pricing)!;
  assert.equal(cost.inputCost, 10);
  assert.equal(cost.outputCost, 2);
  assert.equal(cost.totalCost, 12);
  assert.equal(cost.complete, true);
});

test("priceUsageSummary computes simple costs, byKind totals, and does not mutate usage", () => {
  const pricing = config(basicProviders);
  const summary = summarizeUsage([
    call("b", "consistency", "openai", "gpt-test", usage(2_000_000, 1_000_000)),
    call("a", "review", "openai", "gpt-test", usage(1_000_000, 500_000)),
  ]);
  // Price sorting must not depend on the caller's array order either.
  summary.calls.reverse();
  const before = JSON.stringify(summary);
  const cost = priceUsageSummary(summary, pricing)!;
  assert.equal(JSON.stringify(summary), before);
  assert.equal(cost.currency, "USD");
  assert.equal(cost.basis, "provider-usage");
  assert.equal(cost.inputCost, 6);
  assert.equal(cost.outputCost, 6);
  assert.equal(cost.cacheCreationCost, 0);
  assert.equal(cost.cacheReadCost, 0);
  assert.equal(cost.totalCost, 12);
  assert.equal(cost.complete, true);
  assert.deepEqual(cost.incompleteReasons, []);
  assert.deepEqual(Object.keys(cost.byKind), ["consistency", "review"]);
  assert.equal(cost.byKind.review.totalCost, 4);
  assert.equal(cost.byKind.consistency.totalCost, 8);
  assert.equal(priceUsageSummary(summary, null), null);
});

test("Anthropic cache components are priced once and included in inputCost", () => {
  const pricing = config({
    anthropic: {
      "claude-test": {
        inputPerMillion: 2,
        outputPerMillion: 4,
        cacheCreationPerMillion: 6,
        cacheReadPerMillion: 1,
      },
    },
  });
  const tokenUsage: TokenUsage = {
    inputTokens: 60,
    outputTokens: 4,
    totalTokens: 64,
    inputBreakdown: {
      uncachedInputTokens: 10,
      cacheCreationInputTokens: 20,
      cacheReadInputTokens: 30,
    },
  };
  const summary = summarizeUsage([call("cached", "review", "anthropic", "claude-test", tokenUsage)]);
  const cost = priceUsageSummary(summary, pricing)!;
  closeTo(cost.cacheCreationCost, 0.00012);
  closeTo(cost.cacheReadCost, 0.00003);
  closeTo(cost.inputCost, 0.00017);
  closeTo(cost.outputCost, 0.000016);
  closeTo(cost.totalCost, 0.000186);
  assert.equal(cost.complete, true);
  closeTo(cost.totalCost, cost.inputCost! + cost.outputCost!);
});

test("missing usage and token components stay unknown while independent subtotals remain available", () => {
  const pricing = config(basicProviders);
  const missingUsage = priceUsageSummary(summarizeUsage([
    call("missing", "review", "openai", "gpt-test", null),
  ]), pricing)!;
  assert.equal(missingUsage.inputCost, null);
  assert.equal(missingUsage.outputCost, null);
  assert.equal(missingUsage.totalCost, null);
  assert.equal(missingUsage.complete, false);
  assert.ok(missingUsage.incompleteReasons.includes("missing usage"));

  const partial = priceUsageSummary(summarizeUsage([
    call("partial", "review", "openai", "gpt-test", usage(null, 1_000_000)),
  ]), pricing)!;
  assert.equal(partial.inputCost, null);
  assert.equal(partial.outputCost, 4);
  assert.equal(partial.totalCost, null);
  assert.equal(partial.complete, false);
  assert.ok(partial.incompleteReasons.includes("missing input tokens"));

  const missingOutput = priceUsageSummary(summarizeUsage([
    call("output", "review", "openai", "gpt-test", usage(1_000_000, null)),
  ]), pricing)!;
  assert.equal(missingOutput.inputCost, 2);
  assert.equal(missingOutput.outputCost, null);
  assert.equal(missingOutput.totalCost, null);
  assert.ok(missingOutput.incompleteReasons.includes("missing output tokens"));
});

test("aggregation nulls fields with unknown contributors and retains independent known fields", () => {
  const pricing = config(basicProviders);
  const mixed = priceUsageSummary(summarizeUsage([
    call("known", "review", "openai", "gpt-test", usage(1_000_000, 500_000)),
    call("unknown", "review", "openai", "gpt-test", null),
  ]), pricing)!;
  assert.equal(mixed.inputCost, null);
  assert.equal(mixed.outputCost, null);
  assert.equal(mixed.totalCost, null);
  assert.equal(mixed.complete, false);
  assert.equal(mixed.byKind.review.complete, false);
  assert.deepEqual(mixed.incompleteReasons, ["missing usage"]);

  const partial = priceUsageSummary(summarizeUsage([
    call("partial", "review", "openai", "gpt-test", usage(null, 500_000)),
    call("known", "consistency", "openai", "gpt-test", usage(1_000_000, 500_000)),
  ]), pricing)!;
  assert.equal(partial.inputCost, null);
  assert.equal(partial.outputCost, 4);
  assert.equal(partial.totalCost, null);
  assert.equal(partial.cacheCreationCost, 0);
  assert.equal(partial.complete, false);
  assert.equal(partial.byKind.consistency.complete, true);

  const unknown = priceUsageSummary(summarizeUsage([
    call("unknown", "review", "openai", "gpt-test", null),
  ]), pricing)!;
  assert.equal(unknown.inputCost, null);
  assert.equal(unknown.outputCost, null);
  assert.equal(unknown.totalCost, null);
});

test("missing models and required rates are incomplete, but zero tokens need no rate", () => {
  const pricing = config(basicProviders);
  const missingModel = priceUsageSummary(summarizeUsage([
    call("model", "review", "openai", "", usage(1_000_000, 1_000_000)),
  ]), pricing)!;
  assert.equal(missingModel.totalCost, null);
  assert.equal(missingModel.complete, false);
  assert.ok(missingModel.incompleteReasons.includes("missing model"));

  const missingModelZero = priceUsageSummary(summarizeUsage([
    call("model-zero", "review", "openai", "", usage(0, 0)),
  ]), pricing)!;
  assert.equal(missingModelZero.inputCost, null);
  assert.equal(missingModelZero.outputCost, null);
  assert.equal(missingModelZero.totalCost, null);
  assert.equal(missingModelZero.complete, false);

  const noOutputRate = config({ openai: { "gpt-test": { inputPerMillion: 2 } } });
  const missingRate = priceUsageSummary(summarizeUsage([
    call("rate", "review", "openai", "gpt-test", usage(1_000_000, 1_000_000)),
  ]), noOutputRate)!;
  assert.equal(missingRate.inputCost, 2);
  assert.equal(missingRate.outputCost, null);
  assert.equal(missingRate.totalCost, null);
  assert.equal(missingRate.complete, false);
  assert.ok(missingRate.incompleteReasons.some((reason) => reason.includes("outputPerMillion")));

  const cacheOnly = config({ openai: { "gpt-test": { cacheCreationPerMillion: 100 } } });
  const zero = priceUsageSummary(summarizeUsage([
    call("zero", "review", "openai", "gpt-test", usage(0, 0)),
  ]), cacheOnly)!;
  assert.equal(zero.inputCost, 0);
  assert.equal(zero.outputCost, 0);
  assert.equal(zero.totalCost, 0);
  assert.equal(zero.complete, true);
});

test("Anthropic missing breakdowns, components, and cache rates never use the base input rate", () => {
  const pricing = config({
    anthropic: {
      "claude-test": { inputPerMillion: 2, outputPerMillion: 4, cacheReadPerMillion: 1 },
    },
  });
  const missingBreakdown = priceUsageSummary(summarizeUsage([
    call("breakdown", "review", "anthropic", "claude-test", usage(100, 10)),
  ]), pricing)!;
  assert.equal(missingBreakdown.inputCost, null);
  assert.equal(missingBreakdown.outputCost, 0.00004);
  assert.equal(missingBreakdown.totalCost, null);
  assert.equal(missingBreakdown.complete, false);
  assert.ok(missingBreakdown.incompleteReasons.includes("missing Anthropic input breakdown"));

  const cacheUsage: TokenUsage = {
    ...usage(30, 10),
    inputBreakdown: { uncachedInputTokens: 10, cacheCreationInputTokens: 20, cacheReadInputTokens: 0 },
  };
  const missingCacheRate = priceUsageSummary(summarizeUsage([
    call("cache-rate", "review", "anthropic", "claude-test", cacheUsage),
  ]), pricing)!;
  assert.equal(missingCacheRate.cacheCreationCost, null);
  assert.equal(missingCacheRate.cacheReadCost, 0);
  assert.equal(missingCacheRate.inputCost, null);
  assert.equal(missingCacheRate.totalCost, null);
  closeTo(missingCacheRate.outputCost, 0.00004);
  assert.equal(missingCacheRate.complete, false);
  assert.ok(missingCacheRate.incompleteReasons.some((reason) => reason.includes("cacheCreationPerMillion")));

  const missingComponent = priceUsageSummary(summarizeUsage([
    call("component", "review", "anthropic", "claude-test", {
      ...usage(30, 10),
      inputBreakdown: { uncachedInputTokens: 10, cacheCreationInputTokens: null, cacheReadInputTokens: 0 },
    }),
  ]), pricing)!;
  assert.equal(missingComponent.cacheCreationCost, null);
  assert.equal(missingComponent.inputCost, null);
  assert.equal(missingComponent.totalCost, null);
  closeTo(missingComponent.outputCost, 0.00004);
  assert.equal(missingComponent.complete, false);
  assert.ok(missingComponent.incompleteReasons.includes("missing cache creation tokens"));
});

test("aggregation never masks an unknown cache component with another call's zero", () => {
  const pricing = config({
    anthropic: {
      "claude-test": { inputPerMillion: 2, outputPerMillion: 4, cacheReadPerMillion: 1 },
    },
  });
  const missingRate: TokenUsage = {
    inputTokens: 20, outputTokens: 10, totalTokens: 30,
    inputBreakdown: { uncachedInputTokens: 0, cacheCreationInputTokens: 20, cacheReadInputTokens: 0 },
  };
  const zeroCache: TokenUsage = {
    inputTokens: 0, outputTokens: 10, totalTokens: 10,
    inputBreakdown: { uncachedInputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  };
  const cost = priceUsageSummary(summarizeUsage([
    call("missing", "review", "anthropic", "claude-test", missingRate),
    call("zero", "consistency", "anthropic", "claude-test", zeroCache),
  ]), pricing)!;
  assert.equal(cost.cacheCreationCost, null);
  assert.equal(cost.inputCost, null);
  assert.equal(cost.totalCost, null);
  assert.equal(cost.cacheReadCost, 0);
  closeTo(cost.outputCost, 0.00008);
  assert.equal(cost.complete, false);
  assert.equal(cost.byKind.consistency.cacheCreationCost, 0);
  assert.equal(cost.byKind.consistency.complete, true);
  assert.ok(cost.incompleteReasons.some((reason) => reason.includes("cacheCreationPerMillion")));
});

test("zero calls produce deterministic zero totals and complete summaries", () => {
  const cost = priceUsageSummary(summarizeUsage([]), config(basicProviders))!;
  assert.deepEqual(cost, {
    inputCost: 0,
    outputCost: 0,
    cacheCreationCost: 0,
    cacheReadCost: 0,
    totalCost: 0,
    complete: true,
    currency: "USD",
    basis: "provider-usage",
    byKind: {},
    incompleteReasons: [],
  });
});

test("incomplete reasons are sorted and deduplicated deterministically", () => {
  const pricing = config({ openai: { "gpt-test": { inputPerMillion: 2 } } });
  const first = summarizeUsage([
    call("b", "review", "openai", "gpt-test", usage(null, null)),
    call("a", "consistency", "openai", "gpt-test", null),
  ]);
  const second = summarizeUsage([...first.calls].reverse());
  const firstCost = priceUsageSummary(first, pricing)!;
  const secondCost = priceUsageSummary(second, pricing)!;
  assert.deepEqual(firstCost, secondCost);
  assert.deepEqual(firstCost.incompleteReasons, [...firstCost.incompleteReasons].sort());
  assert.equal(new Set(firstCost.incompleteReasons).size, firstCost.incompleteReasons.length);
  assert.equal(firstCost.complete, false);
});

test("formatCostAmount and formatCostFooter handle estimates, zero, null, and labels", () => {
  assert.equal(formatCostAmount(null, "USD"), "unknown USD");
  assert.equal(formatCostAmount(0, "USD"), "0 USD");
  assert.equal(formatCostAmount(0.125, "EUR"), "~0.125 EUR");
  assert.equal(formatCostAmount(0.1 + 0.2, "USD"), "~0.3 USD");
  assert.equal(formatCostFooter(null), null);

  const complete = priceUsageSummary(summarizeUsage([
    call("format", "review", "openai", "gpt-test", usage(1_000_000, 500_000)),
  ]), config(basicProviders))!;
  assert.equal(formatCostFooter(complete), "_Estimated cost: ~4 USD._");
  assert.equal(formatCostFooter(complete, "Review estimate"), "_Review estimate: ~4 USD._");

  const incomplete: CostSummary = {
    ...complete,
    totalCost: null,
    complete: false,
    incompleteReasons: ["missing usage", "missing input tokens"],
  };
  const footer = formatCostFooter(incomplete)!;
  assert.equal(footer, "_Estimated cost: unknown USD (incomplete: missing input tokens; missing usage)._");
  assert.equal(footer.includes("\n"), false);
});

test("estimateDryRunCost applies character/token floors, run kinds, rates, and its explicit limitation", () => {
  const pricing = config({ openai: { "gpt-test": { inputPerMillion: 1, outputPerMillion: 2 } } });
  const batches = [
    [{ text: "abc" }, { text: "def" }], // six characters -> one input token, not two zero-token pieces
    [{ text: "12345678" }], // two input tokens
  ];
  const cost = estimateDryRunCost(batches, 2, pricing, "openai", "gpt-test", 1.5)!;
  assert.equal(cost.basis, "dry-run-review");
  assert.equal(cost.complete, false);
  assert.deepEqual(cost.incompleteReasons, ["auxiliary calls and retries are not estimated"]);
  assert.deepEqual(Object.keys(cost.byKind), ["consistency", "review"]);
  for (const group of Object.values(cost.byKind)) assert.equal(group.complete, false);
  closeTo(cost.byKind.review.inputCost, 0.000003);
  closeTo(cost.byKind.review.outputCost, 0.000008);
  closeTo(cost.byKind.review.totalCost, 0.000011);
  closeTo(cost.byKind.consistency.totalCost, 0.000011);
  closeTo(cost.inputCost, 0.000006);
  closeTo(cost.outputCost, 0.000016);
  closeTo(cost.totalCost, 0.000022);
  assert.throws(() => estimateDryRunCost(batches, 2, pricing, "openai", "gpt-test", -0.1), /outputRatio/);
  assert.throws(() => estimateDryRunCost(batches, -1, pricing, "openai", "gpt-test", 1.5), /runCount/);
  assert.equal(estimateDryRunCost(batches, 2, null, "openai", "gpt-test", 1.5), null);
});

test("dry-run estimates handle Anthropic input without inventing cache usage", () => {
  const pricing = config({
    anthropic: { "claude-test": { inputPerMillion: 2, outputPerMillion: 4 } },
  });
  const cost = estimateDryRunCost([[{ text: "abcdefgh" }]], 1, pricing, "anthropic", "claude-test", 0.5)!;
  closeTo(cost.inputCost, 0.000004);
  closeTo(cost.outputCost, 0.000004);
  closeTo(cost.totalCost, 0.000008);
  assert.equal(cost.cacheCreationCost, 0);
  assert.equal(cost.cacheReadCost, 0);
  assert.equal(cost.complete, false);
});
