/** Optional, metadata-only price estimates for the token usage recorded by usage.ts. */

import { readFileSync } from "node:fs";
import type { UsageCall, UsageSummary } from "./usage.ts";

export interface PricingRule {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheCreationPerMillion?: number;
  cacheReadPerMillion?: number;
}

export interface PricingConfig {
  currency: string;
  providers: Record<string, Record<string, PricingRule>>;
}

export interface CostTotals {
  /**
   * A field is null when any contributor is unknown; independent known fields may remain numeric.
   * Input cost includes both cache components; they are not added again to totalCost.
   */
  inputCost: number | null;
  outputCost: number | null;
  cacheCreationCost: number | null;
  cacheReadCost: number | null;
  totalCost: number | null;
  complete: boolean;
}

export interface CostSummary extends CostTotals {
  currency: string;
  basis: "provider-usage" | "dry-run-review";
  byKind: Record<string, CostTotals>;
  incompleteReasons: string[];
}

const RATE_FIELDS = [
  "inputPerMillion", "outputPerMillion", "cacheCreationPerMillion", "cacheReadPerMillion",
] as const;
type RateField = (typeof RATE_FIELDS)[number];
const RATE_FIELD_SET = new Set<string>(RATE_FIELDS);
const DRY_RUN_REASON = "auxiliary calls and retries are not estimated";

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  // defineProperty also handles a JSON key named __proto__ without changing the prototype.
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function schemaError(path: string, message: string): never {
  throw new Error(`Invalid pricing schema at ${path}: ${message}`);
}

function normalizeProvider(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Last path segment, so vendor/model and model share one pricing id; * remains intact. */
function bareModelId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().split("/").pop() ?? "" : "";
}

function validatePricingConfig(value: unknown): PricingConfig {
  const root = objectValue(value);
  if (!root) schemaError("$", "root must be an object");
  for (const key of Object.keys(root)) {
    if (key !== "currency" && key !== "providers") schemaError(`$.${key}`, "unknown root field");
  }

  let currency = "USD";
  if (root.currency !== undefined) {
    if (typeof root.currency !== "string" || !/^[A-Za-z]{3}$/.test(root.currency.trim())) {
      schemaError("$.currency", "must be a three-letter currency code");
    }
    currency = root.currency.trim().toUpperCase();
  }

  const rawProviders = objectValue(root.providers);
  if (!rawProviders || Object.keys(rawProviders).length === 0) {
    schemaError("$.providers", "must be a nonempty object");
  }
  const providers: Record<string, Record<string, PricingRule>> = {};
  for (const rawProvider of Object.keys(rawProviders).sort()) {
    const provider = normalizeProvider(rawProvider);
    if (!provider) schemaError(`$.providers.${rawProvider}`, "provider name must not be blank");
    if (hasOwn(providers, provider)) schemaError(`$.providers.${rawProvider}`, "duplicate normalized provider");
    const rawModels = objectValue(rawProviders[rawProvider]);
    if (!rawModels || Object.keys(rawModels).length === 0) {
      schemaError(`$.providers.${rawProvider}`, "must be a nonempty model object");
    }
    const models: Record<string, PricingRule> = {};
    for (const rawModel of Object.keys(rawModels).sort()) {
      const model = bareModelId(rawModel);
      const path = `$.providers.${rawProvider}.${rawModel}`;
      if (!model) schemaError(path, "model name must not be blank");
      if (hasOwn(models, model)) schemaError(path, "duplicate normalized model");
      const rawRule = objectValue(rawModels[rawModel]);
      if (!rawRule) schemaError(path, "rule must be an object");
      for (const key of Object.keys(rawRule)) {
        if (!RATE_FIELD_SET.has(key)) schemaError(`${path}.${key}`, "unknown rate-field name");
      }
      const rule: PricingRule = {};
      let rateCount = 0;
      for (const field of RATE_FIELDS) {
        if (!hasOwn(rawRule, field)) continue;
        const rate = rawRule[field];
        if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
          schemaError(`${path}.${field}`, "must be a nonnegative finite number");
        }
        rule[field] = rate;
        rateCount++;
      }
      if (rateCount === 0) schemaError(path, "at least one rate is required");
      setOwn(models, model, rule);
    }
    setOwn(providers, provider, models);
  }
  return { currency, providers };
}

/** Parse and validate inline JSON, returning a normalized, freshly allocated config. */
export function parsePricingJson(text: string): PricingConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid pricing JSON: ${errorMessage(error)}`);
  }
  return validatePricingConfig(value);
}

/** Load inline JSON (leading {), an @path, or a bare UTF-8 JSON file path. */
export function loadPricingConfig(input?: string): PricingConfig | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== "string") throw new Error("Pricing config input must be a string");
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) return parsePricingJson(trimmed);
  const path = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
  if (!path) throw new Error("Invalid pricing config path: path is blank");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Unable to read pricing config file "${path}": ${errorMessage(error)}`);
  }
  return parsePricingJson(text);
}

type ProviderLookup = Map<string, Map<string, PricingRule>>;

/** Build a separate lookup so pricing never normalizes or otherwise mutates the caller's config. */
function makeLookup(config: PricingConfig): ProviderLookup {
  const lookup: ProviderLookup = new Map();
  const rawProviders = objectValue(config.providers) ?? {};
  for (const rawProvider of Object.keys(rawProviders).sort()) {
    const provider = normalizeProvider(rawProvider);
    if (!provider) continue;
    const rawModels = objectValue(rawProviders[rawProvider]);
    if (!rawModels) continue;
    let models = lookup.get(provider);
    if (!models) {
      models = new Map();
      lookup.set(provider, models);
    }
    for (const rawModel of Object.keys(rawModels).sort()) {
      const model = bareModelId(rawModel);
      const rule = objectValue(rawModels[rawModel]);
      if (model && rule) models.set(model, rule as PricingRule);
    }
  }
  return lookup;
}

/**
 * Resolve one rate at a time. Thus an exact rule can override one component while
 * less-specific rules supply the other components, without ever substituting input
 * rates for cache-specific rates.
 */
function findRate(lookup: ProviderLookup, provider: string, model: string, field: RateField): number | null {
  const normalizedProvider = normalizeProvider(provider);
  const normalizedModel = bareModelId(model);
  if (!normalizedProvider || !normalizedModel) return null;
  const candidates: Array<[string, string]> = [
    [normalizedProvider, normalizedModel],
    [normalizedProvider, "*"],
    ["*", normalizedModel],
    ["*", "*"],
  ];
  for (const [providerKey, modelKey] of candidates) {
    const rule = lookup.get(providerKey)?.get(modelKey);
    if (!rule || !hasOwn(rule, field)) continue;
    const rate = rule[field];
    if (typeof rate === "number" && Number.isFinite(rate) && rate >= 0) return rate;
  }
  return null;
}

function tokenValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

const RATE_REASONS: Record<RateField, string> = {
  inputPerMillion: "missing input rate (inputPerMillion)",
  outputPerMillion: "missing output rate (outputPerMillion)",
  cacheCreationPerMillion: "missing cache creation rate (cacheCreationPerMillion)",
  cacheReadPerMillion: "missing cache read rate (cacheReadPerMillion)",
};

interface PricedCall extends CostTotals {
  reasons: string[];
}

function componentCost(
  tokens: number | null, field: RateField, provider: string, model: string,
  lookup: ProviderLookup, reasons: Set<string>, canLookup: boolean,
): number | null {
  if (tokens === null) return null;
  if (!canLookup) return null;
  // With a known provider/model, a zero component needs no rate and is genuinely zero.
  if (tokens === 0) return 0;
  const rate = findRate(lookup, provider, model, field);
  if (rate === null) {
    reasons.add(RATE_REASONS[field]);
    return null;
  }
  const cost = (tokens / 1_000_000) * rate;
  if (!Number.isFinite(cost)) {
    reasons.add("non-finite cost");
    return null;
  }
  return cost;
}

/** Price one call without changing its usage object or any of its nested components. */
function priceCall(call: UsageCall, lookup: ProviderLookup): PricedCall {
  const reasons = new Set<string>();
  const provider = normalizeProvider(call.provider);
  const model = bareModelId(call.model);
  if (!provider) reasons.add("missing provider");
  if (!model) reasons.add("missing model");
  const usage = call.usage;
  if (!usage || typeof usage !== "object") {
    reasons.add("missing usage");
    return {
      inputCost: null, outputCost: null, cacheCreationCost: null, cacheReadCost: null,
      totalCost: null, complete: false, reasons: [...reasons],
    };
  }

  const canLookup = Boolean(provider && model);
  let inputCost: number | null = null;
  let cacheCreationCost: number | null = null;
  let cacheReadCost: number | null = null;

  if (provider === "anthropic") {
    const breakdown = objectValue(usage.inputBreakdown);
    if (!breakdown) {
      reasons.add("missing Anthropic input breakdown");
      if (tokenValue(usage.inputTokens) === null) reasons.add("missing input tokens");
    } else {
      const uncached = tokenValue(breakdown.uncachedInputTokens);
      const cacheCreation = tokenValue(breakdown.cacheCreationInputTokens);
      const cacheRead = tokenValue(breakdown.cacheReadInputTokens);
      if (uncached === null) reasons.add("missing uncached input tokens");
      if (cacheCreation === null) reasons.add("missing cache creation tokens");
      if (cacheRead === null) reasons.add("missing cache read tokens");
      const uncachedCost = componentCost(
        uncached, "inputPerMillion", provider, model, lookup, reasons, canLookup,
      );
      cacheCreationCost = componentCost(
        cacheCreation, "cacheCreationPerMillion", provider, model, lookup, reasons, canLookup,
      );
      cacheReadCost = componentCost(
        cacheRead, "cacheReadPerMillion", provider, model, lookup, reasons, canLookup,
      );
      // An input total is unknown when any of its components is unknown. The
      // individual cache fields still retain their independently known values.
      inputCost = uncachedCost === null || cacheCreationCost === null || cacheReadCost === null
        ? null
        : uncachedCost + cacheCreationCost + cacheReadCost;
    }
  } else {
    const inputTokens = tokenValue(usage.inputTokens);
    if (inputTokens === null) reasons.add("missing input tokens");
    inputCost = componentCost(
      inputTokens, "inputPerMillion", provider, model, lookup, reasons, canLookup,
    );
    // Cache components are not part of the non-Anthropic usage protocol.
    cacheCreationCost = 0;
    cacheReadCost = 0;
  }

  const outputTokens = tokenValue(usage.outputTokens);
  if (outputTokens === null) reasons.add("missing output tokens");
  const outputCost = componentCost(
    outputTokens, "outputPerMillion", provider, model, lookup, reasons, canLookup,
  );
  const totalCost = inputCost === null || outputCost === null ? null : inputCost + outputCost;
  return {
    inputCost, outputCost, cacheCreationCost, cacheReadCost, totalCost,
    complete: reasons.size === 0, reasons: [...reasons],
  };
}

function compareCalls(a: UsageCall, b: UsageCall): number {
  return String(a.id ?? "").localeCompare(String(b.id ?? ""))
    || (a.attempt ?? 0) - (b.attempt ?? 0)
    || String(a.provider ?? "").localeCompare(String(b.provider ?? ""))
    || String(a.model ?? "").localeCompare(String(b.model ?? ""))
    || String(a.status ?? "").localeCompare(String(b.status ?? ""))
    || (a.httpStatus ?? 0) - (b.httpStatus ?? 0)
    || JSON.stringify(a).localeCompare(JSON.stringify(b));
}

interface Accumulator {
  inputCost: number | null;
  outputCost: number | null;
  cacheCreationCost: number | null;
  cacheReadCost: number | null;
  complete: boolean;
  calls: number;
  unknownFields: Set<string>;
}

function emptyAccumulator(): Accumulator {
  return {
    inputCost: null, outputCost: null, cacheCreationCost: null, cacheReadCost: null,
    complete: true, calls: 0, unknownFields: new Set<string>(),
  };
}

const COST_COMPONENTS = ["inputCost", "outputCost", "cacheCreationCost", "cacheReadCost"] as const;

/** Add a call, keeping a field null whenever any contributor to it is unknown. */
function addToAccumulator(accumulator: Accumulator, call: PricedCall): void {
  accumulator.calls++;
  for (const field of COST_COMPONENTS) {
    const next = call[field];
    if (next === null) {
      accumulator.unknownFields.add(field);
      accumulator[field] = null;
      continue;
    }
    if (accumulator.unknownFields.has(field)) continue;
    const current = accumulator[field];
    accumulator[field] = current === null ? next : current + next;
  }
  accumulator.complete = accumulator.complete && call.complete;
}

/** Remove only floating-point noise; artifact values retain up to 12 decimal places. */
function roundCost(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  // Do not erase a real, very small estimate merely because it is below the
  // decimal-place cleanup threshold.
  if (Math.abs(value) < 1e-12) return Number(value.toPrecision(12));
  const rounded = Number(value.toFixed(12));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundedNullable(value: number | null): number | null {
  return value === null ? null : roundCost(value);
}

function finishAccumulator(accumulator: Accumulator): CostTotals {
  if (accumulator.calls === 0) {
    return {
      inputCost: 0, outputCost: 0, cacheCreationCost: 0, cacheReadCost: 0,
      totalCost: 0, complete: accumulator.complete,
    };
  }
  const inputCost = accumulator.unknownFields.has("inputCost") ? null : roundedNullable(accumulator.inputCost);
  const outputCost = accumulator.unknownFields.has("outputCost") ? null : roundedNullable(accumulator.outputCost);
  const cacheCreationCost = accumulator.unknownFields.has("cacheCreationCost")
    ? null : roundedNullable(accumulator.cacheCreationCost);
  const cacheReadCost = accumulator.unknownFields.has("cacheReadCost")
    ? null : roundedNullable(accumulator.cacheReadCost);
  // Derive this from input and output only. Cache costs are already in inputCost.
  const totalCost = inputCost === null || outputCost === null
    ? null
    : roundCost(inputCost + outputCost);
  const complete = accumulator.complete && accumulator.unknownFields.size === 0;
  return { inputCost, outputCost, cacheCreationCost, cacheReadCost, totalCost, complete };
}

function priceCalls(calls: UsageCall[], config: PricingConfig, basis: CostSummary["basis"]): CostSummary {
  const lookup = makeLookup(config);
  const orderedCalls = [...calls].sort(compareCalls);
  const totals = emptyAccumulator();
  const groups = new Map<string, Accumulator>();
  const reasons = new Set<string>();
  for (const call of orderedCalls) {
    const priced = priceCall(call, lookup);
    addToAccumulator(totals, priced);
    const kind = typeof call.kind === "string" && call.kind ? call.kind : "unknown";
    let group = groups.get(kind);
    if (!group) {
      group = emptyAccumulator();
      groups.set(kind, group);
    }
    addToAccumulator(group, priced);
    for (const reason of priced.reasons) reasons.add(reason);
  }
  const byKind: Record<string, CostTotals> = {};
  for (const kind of [...groups.keys()].sort()) setOwn(byKind, kind, finishAccumulator(groups.get(kind)!));
  return {
    ...finishAccumulator(totals),
    currency: typeof config.currency === "string" && config.currency ? config.currency : "USD",
    basis,
    byKind,
    incompleteReasons: [...reasons].sort(),
  };
}

/** Price the recorded calls, preserving unknown values and deterministic grouping. */
export function priceUsageSummary(summary: UsageSummary, config: PricingConfig | null): CostSummary | null {
  if (!config) return null;
  return priceCalls(summary.calls, config, "provider-usage");
}

/** Estimate only the explicit review batches; auxiliary work remains deliberately excluded. */
export function estimateDryRunCost(
  batches: Array<Array<{ text: string }>>, runCount: number, config: PricingConfig | null,
  provider: string, model: string, outputRatio: number,
): CostSummary | null {
  if (!config) return null;
  if (!Number.isFinite(runCount) || runCount < 0) {
    throw new RangeError("runCount must be a nonnegative finite number");
  }
  if (!Number.isFinite(outputRatio) || outputRatio < 0) {
    throw new RangeError("outputRatio must be a nonnegative finite number");
  }
  const calls: UsageCall[] = [];
  const runs = Math.floor(runCount);
  for (let run = 1; run <= runs; run++) {
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex];
      const characters = batch.reduce((sum, piece) => sum + piece.text.length, 0);
      const inputTokens = Math.floor(characters / 4);
      const outputTokens = Math.floor(inputTokens * outputRatio);
      const kind = run === 1 ? "review" : "consistency";
      calls.push({
        id: `dry-run-${run}-${batchIndex}`,
        kind,
        run,
        batch: String(batchIndex),
        depth: null,
        provider,
        model,
        attempt: 1,
        status: "ok",
        httpStatus: null,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...(normalizeProvider(provider) === "anthropic" ? { inputBreakdown: {
            uncachedInputTokens: inputTokens,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          } } : {}),
        },
      });
    }
  }
  const result = priceCalls(calls, config, "dry-run-review");
  // The auxiliary-call exclusion applies to the whole estimate and each kind group.
  result.complete = false;
  for (const group of Object.values(result.byKind)) group.complete = false;
  result.incompleteReasons = [...new Set([...result.incompleteReasons, DRY_RUN_REASON])].sort();
  return result;
}

/** Format a numeric estimate without hiding its currency or unknown state. */
export function formatCostAmount(value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) return `unknown ${currency}`;
  const rounded = roundCost(value);
  // Keep a nonzero value visible even on platforms/formats with very small values.
  const displayed = rounded === 0 && value !== 0 ? String(value) : String(rounded);
  return `${value === 0 ? "" : "~"}${displayed} ${currency}`;
}

/** One compact italic markdown line suitable for review artifacts and job summaries. */
export function formatCostFooter(cost: CostSummary | null, label = "Estimated cost"): string | null {
  if (cost === null) return null;
  const reasons = [...new Set(cost.incompleteReasons ?? [])].sort();
  const incomplete = cost.complete && reasons.length === 0
    ? ""
    : ` (incomplete${reasons.length > 0 ? `: ${reasons.join("; ")}` : ""})`;
  return `_${label}: ${formatCostAmount(cost.totalCost, cost.currency)}${incomplete}._`;
}
