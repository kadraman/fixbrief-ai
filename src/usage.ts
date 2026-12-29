/** Metadata-only LLM token accounting. Prompts, diffs, credentials, and finding bodies never belong here. */

export const USAGE_KINDS = ["review", "consistency", "retry", "repair", "refute", "fix-brief"] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
export type UsageStatus = "ok" | "http-error" | "request-error" | "invalid-response";

export interface InputUsageBreakdown {
  uncachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
}

export interface TokenUsage {
  /** Total input volume, including any reported cache components. */
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Exact provider input components; null components remain unknown. */
  inputBreakdown?: InputUsageBreakdown;
}

export interface UsageCallMetadata {
  /** Stable logical-call identity; HTTP retries share it and increase `attempt`. */
  id: string;
  kind: UsageKind;
  run?: number | null;
  batch?: string | null;
  depth?: number | null;
}

export interface UsageCallContext extends UsageCallMetadata {
  collector: UsageCollector;
}

export interface UsageResult {
  provider: string;
  model: string;
  /** One-based HTTP request number within the logical call. */
  attempt: number;
  status: UsageStatus;
  httpStatus?: number | null;
  /** Null means the provider returned no recognizable usage object. */
  usage: TokenUsage | null;
}

export interface UsageCall {
  id: string;
  kind: UsageKind;
  run: number | null;
  batch: string | null;
  depth: number | null;
  provider: string;
  model: string;
  attempt: number;
  status: UsageStatus;
  httpStatus: number | null;
  usage: TokenUsage | null;
}

export interface UsageTotals {
  calls: number;
  reportedCalls: number;
  missingUsageCalls: number;
  partialUsageCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Aggregated exact input components when a provider reports them. */
  inputBreakdown?: InputUsageBreakdown;
  /** True only when every call has complete usage, including provider input components. */
  complete: boolean;
}

export interface UsageSummary {
  totals: UsageTotals;
  byKind: Record<string, UsageTotals>;
  calls: UsageCall[];
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function tokenNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function sumKnown(values: (number | null)[]): number | null {
  let sum = 0, found = false;
  for (const value of values) {
    if (value === null) continue;
    sum += value;
    found = true;
  }
  return found ? sum : null;
}

/** Normalize the two supported provider protocols without inventing usage for malformed responses. */
export function normalizeUsage(provider: string, value: unknown): TokenUsage | null {
  const record = objectValue(value);
  if (!record) return null;
  const anthropic = provider.toLowerCase() === "anthropic";
  const baseInputTokens = tokenNumber(record, anthropic
    ? ["input_tokens", "prompt_tokens", "inputTokens"]
    : ["prompt_tokens", "input_tokens", "inputTokens"]);
  const outputTokens = tokenNumber(record, anthropic
    ? ["output_tokens", "completion_tokens", "outputTokens"]
    : ["completion_tokens", "output_tokens", "outputTokens"]);
  const cacheCreationInputTokens = anthropic
    ? tokenNumber(record, ["cache_creation_input_tokens", "cacheCreationInputTokens"])
    : null;
  const cacheReadInputTokens = anthropic
    ? tokenNumber(record, ["cache_read_input_tokens", "cacheReadInputTokens"])
    : null;
  const inputTokens = anthropic
    ? sumKnown([baseInputTokens, cacheCreationInputTokens, cacheReadInputTokens])
    : baseInputTokens;
  const reportedTotal = tokenNumber(record, ["total_tokens", "totalTokens"]);
  const totalTokens = reportedTotal ?? (inputTokens !== null && outputTokens !== null
    ? inputTokens + outputTokens
    : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return {
    inputTokens, outputTokens, totalTokens,
    ...(anthropic ? { inputBreakdown: {
      uncachedInputTokens: baseInputTokens, cacheCreationInputTokens, cacheReadInputTokens,
    } } : {}),
  };
}

function emptyTotals(): UsageTotals {
  return {
    calls: 0, reportedCalls: 0, missingUsageCalls: 0, partialUsageCalls: 0,
    inputTokens: null, outputTokens: null, totalTokens: null, complete: true,
  };
}

function emptyInputBreakdown(): InputUsageBreakdown {
  return { uncachedInputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null };
}

function addNullable(current: number | null, value: number | null): number | null {
  if (value === null) return current;
  return current === null ? value : current + value;
}

function addCall(totals: UsageTotals, call: UsageCall): void {
  totals.calls++;
  if (call.usage === null) {
    totals.missingUsageCalls++;
  } else {
    totals.reportedCalls++;
    const breakdown = call.usage.inputBreakdown;
    const incompleteBreakdown = call.provider.toLowerCase() === "anthropic" && (
      !breakdown || breakdown.uncachedInputTokens === null
      || breakdown.cacheCreationInputTokens === null || breakdown.cacheReadInputTokens === null
    );
    if (call.usage.inputTokens === null || call.usage.outputTokens === null || call.usage.totalTokens === null
        || incompleteBreakdown) {
      totals.partialUsageCalls++;
    }
    if (breakdown) {
      const target = totals.inputBreakdown ?? (totals.inputBreakdown = emptyInputBreakdown());
      target.uncachedInputTokens = addNullable(target.uncachedInputTokens, breakdown.uncachedInputTokens);
      target.cacheCreationInputTokens = addNullable(target.cacheCreationInputTokens, breakdown.cacheCreationInputTokens);
      target.cacheReadInputTokens = addNullable(target.cacheReadInputTokens, breakdown.cacheReadInputTokens);
    }
  }
  totals.inputTokens = addNullable(totals.inputTokens, call.usage?.inputTokens ?? null);
  totals.outputTokens = addNullable(totals.outputTokens, call.usage?.outputTokens ?? null);
  totals.totalTokens = addNullable(totals.totalTokens, call.usage?.totalTokens ?? null);
}

function finishTotals(totals: UsageTotals): UsageTotals {
  totals.complete = totals.calls === 0 || (totals.missingUsageCalls === 0 && totals.partialUsageCalls === 0);
  return totals;
}

function compareCalls(a: UsageCall, b: UsageCall): number {
  return a.id.localeCompare(b.id)
    || a.attempt - b.attempt
    || a.provider.localeCompare(b.provider)
    || a.model.localeCompare(b.model)
    || a.status.localeCompare(b.status)
    || (a.httpStatus ?? 0) - (b.httpStatus ?? 0)
    || JSON.stringify(a).localeCompare(JSON.stringify(b));
}

function copyTokenUsage(usage: TokenUsage): TokenUsage {
  return {
    ...usage,
    ...(usage.inputBreakdown ? { inputBreakdown: { ...usage.inputBreakdown } } : {}),
  };
}

function copyCall(call: UsageCall): UsageCall {
  return { ...call, usage: call.usage ? copyTokenUsage(call.usage) : null };
}

/** Build a deterministic summary; input order and worker completion order do not matter. */
export function summarizeUsage(records: UsageCall[]): UsageSummary {
  const calls = records.map(copyCall).sort(compareCalls);
  const totals = emptyTotals();
  const groups = new Map<string, UsageTotals>();
  for (const call of calls) {
    addCall(totals, call);
    if (!groups.has(call.kind)) groups.set(call.kind, emptyTotals());
    addCall(groups.get(call.kind)!, call);
  }
  const byKind: Record<string, UsageTotals> = {};
  for (const kind of [...groups.keys()].sort()) byKind[kind] = finishTotals(groups.get(kind)!);
  return { totals: finishTotals(totals), byKind, calls };
}

/** Collects records in memory; serialization is deliberately deferred until all calls finish. */
export class UsageCollector {
  private readonly records: UsageCall[] = [];

  record(call: UsageCallContext, result: UsageResult): void {
    this.records.push({
      id: call.id,
      kind: call.kind,
      run: call.run ?? null,
      batch: call.batch ?? null,
      depth: call.depth ?? null,
      provider: result.provider,
      model: result.model,
      attempt: result.attempt,
      status: result.status,
      httpStatus: result.httpStatus ?? null,
      usage: result.usage ? copyTokenUsage(result.usage) : null,
    });
  }

  snapshot(): UsageSummary {
    return summarizeUsage(this.records);
  }
}

/** Usage collection is observational and must never change review behavior. */
export function recordUsage(call: UsageCallContext | undefined, result: UsageResult): void {
  if (!call) return;
  try { call.collector.record(call, result); } catch { /* non-fatal telemetry */ }
}

function compactTokens(value: number | null): string {
  if (value === null) return "unknown";
  if (value < 50) return String(value);
  return `${(value / 1000).toFixed(1)}k`;
}

function displayTokens(value: number | null): string {
  if (value === null) return "unknown";
  return value >= 1000 ? `~${compactTokens(value)}` : String(value);
}

/** One compact line shared by review.md, the review payload, and the job summary. */
export function formatUsageFooter(summary: UsageSummary): string {
  const totals = summary.totals;
  if (totals.calls === 0) return "_LLM usage: no API calls._";
  const partial = totals.complete ? ""
    : ` (partial data: ${totals.missingUsageCalls} missing, ${totals.partialUsageCalls} incomplete)`;
  const compact = totals.totalTokens !== null && totals.totalTokens >= 1000;
  const total = compact ? `~${compactTokens(totals.totalTokens)}` : displayTokens(totals.totalTokens);
  const input = compact ? compactTokens(totals.inputTokens) : displayTokens(totals.inputTokens);
  const output = compact ? compactTokens(totals.outputTokens) : displayTokens(totals.outputTokens);
  return `_LLM usage: ${total} tokens (${input} input / ${output} output) `
    + `across ${totals.calls} call${totals.calls === 1 ? "" : "s"}${partial}._`;
}

export interface UsageCommentInput {
  summary: UsageSummary;
  provider: string;
  model: string;
  reviewScope: string;
  workflowRunUrl?: string;
  costFooter?: string;
}

/** Body for the opt-in usage comment posted on quiet synchronize runs. */
export function formatUsageCommentBody(input: UsageCommentInput): string {
  const lines: string[] = [
    "No additional findings in this push.",
    "",
    formatUsageFooter(input.summary),
    "",
    `_Provider: ${input.provider} · Model: ${input.model}_`,
    "",
    `_${input.reviewScope}_`,
  ];
  if (input.costFooter) {
    lines.push("", input.costFooter);
  }
  if (input.workflowRunUrl) {
    lines.push("", `_[Workflow run](${input.workflowRunUrl})_`);
  }
  return lines.join("\\n");
}
