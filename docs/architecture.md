# Architecture

Contributor-oriented overview of how FixBrief AI is put together. Repository policy lives in [../AGENTS.md](../AGENTS.md); user-facing behavior is documented in [usage.md](usage.md).

## Pipeline

The composite Action ([../action.yml](../action.yml)) runs these steps on `pull_request` events:

1. **Compute diffs** — `scripts/compute-diffs.sh` produces the review diff and the GitHub PR anchor diff. It first applies the draft gate: when the PR is a draft and `skip-drafts` is not `false`, it exits 0 after writing `skip=true` to `$GITHUB_OUTPUT` (with a `::notice::`), and every later step is gated on `steps.diffs.outputs.skip != 'true'`; otherwise it writes `skip=false`.
2. **Run review** — `src/action-steps.ts run-review` drives the engine (`src/fixbrief-ai.ts`): diff splitting and batching, LLM review calls with consistency runs, confidence scoring, and the refute (disproof) pass. Produces `findings.json`, the review payload, and `fix-brief.md`.
3. **Post review to GitHub** — `src/post-review.ts` posts inline threads, file comments, and the on-demand checklist comment.
4. **Attach fix-brief report-back** — `src/action-steps.ts attach` adds per-finding PR reply commands to the brief.
5. **Upload fix brief** — uploads `fix-brief.md` as a workflow artifact (14-day retention).
6. **Submit the review with its overview body** — `src/action-steps.ts publish` submits the overview as the review body; failures POST or PATCH one fallback issue comment.
7. **Upload debug artifacts** (optional, `debug-artifacts: true`) — uploads `findings.json`, `review-payload.json`, `fix-brief-targets.json`, and `scope.txt` (7-day retention).

Outside Actions, the local driver `scripts/review-pr.ts` imports the same modules, and the engine `src/fixbrief-ai.ts` also runs standalone on any diff. Posting behavior shared by every surface is documented in [posting-surfaces.md](posting-surfaces.md); comment markers, dedupe, progress reporting, and checklist selection in [protocol-markers.md](protocol-markers.md).

Runtime: Node.js 22.6+ with `--experimental-strip-types`; there is no build or lint step. Run the suite with `npm test`.

## Token usage, cost, and artifact status

- `src/usage.ts` normalizes OpenAI and Anthropic token fields and builds deterministic `totals`, `byKind`, and `calls` summaries. Anthropic cache creation/read tokens are included in input and derived totals, with exact uncached/cache components preserved in `inputBreakdown`. `src/fixbrief-ai.ts` records every HTTP attempt, including error responses and invalid responses; retries share a logical call ID and increase `attempt`.
- `src/pricing.ts` optionally loads inline/file JSON rates and prices each recorded call using its own provider and model. Lookup supports exact and wildcard provider/model rules; Anthropic cache components use their own rates. A cost field is null when any contributor is unknown, while independent known fields remain numeric; `complete: false` and deterministic reasons mark partial results. `inputCost` includes cache creation/read costs and `totalCost` is input plus output only, so cache costs are never added twice.
- Review, consistency, JSON retry, repair, refute, and fix-brief calls are included. Normal artifacts are snapshotted only after fix-brief generation. `formatUsageFooter()` and optional `formatCostFooter()` add compact, approximate lines to the shared review footer; rounding never changes the exact artifact values. Generated fix briefs receive the same usage and optional cost lines in their header.
- `findings.json` has `status: "ok" | "empty" | "failed"` plus `usage` and top-level `cost` (`null` when pricing is unconfigured). Empty diffs record zero calls and zero cost when configured. Total failure preserves the error review and exit code 1 while writing empty findings, `failedBatches`, a static error description, usage, and cost.
- Dry-run pricing estimates only review/consistency batches using character/token floors and `DRY_RUN_OUTPUT_RATIO`; auxiliary calls and retries are explicitly excluded and marked incomplete. Without pricing, dry-run remains keyless and model-free.
- Call and cost metadata excludes prompts, diffs, credentials, reference context, and finding bodies; there is no outbound telemetry. `scripts/calibrate.ts` does not treat failed artifacts as cached successes, counts them as failed even when the engine exit status is zero, and excludes them from labeling rows and stability calculations.

## Repository layout

```
action.yml                 composite GitHub Action
src/                       TypeScript library, engine, and posting orchestration
  fixbrief-ai.ts           review engine (also runs standalone)
  findings.ts              canonical Finding types and GitHub renderer
  confidence.ts            evidence checks and confidence scoring
  context.ts               per-batch reference context (overview, guidance, usages, callee bodies)
  refute.ts                disproof pass over findings that would otherwise be published
  usage.ts                 metadata-only token normalization and deterministic usage summaries
  pricing.ts               optional configured rates and deterministic cost estimates
  difflines.ts             diff line maps and inline comment anchoring
  attach-replies.ts        attach per-finding PR reply commands to fix-brief.md
  post-plan.ts             assemble posting plans and cumulative overview sections
  thread-dedupe.ts         match findings to existing threads and checklist items
  github-threads.ts        read existing review threads and the checklist comment
  progress.ts              legacy opt-in progress reporter for engine/local/custom runs
  post-review.ts           post threads, file comments, and the on-demand checklist comment
  post-flow.ts             build the overview and submit it as the review body
  action-steps.ts          the composite action's step glue (run-review, attach, publish)
  shell.ts                 subprocess helpers shared by the orchestration entry points
scripts/                   local CLIs and Action helpers
  review-pr.ts             run against an existing PR from your machine (macOS/Linux/Windows)
  compute-diffs.sh         review diff + GitHub PR anchor diff for Actions
  calibrate.ts             calibration harness for confidence thresholds
  release.ts               guarded dry-run/preflight and release PR preparation; publishing stays manual
test/                      unit tests (one file per module)
  e2e/                     process-level engine and context tests
examples/fixbrief-ai.yml   workflow that uses the action
examples/pricing.json      dated OpenAI/Anthropic example rates
examples/pricing.md        official sources and pricing-tier assumptions
.env.example               config template for local runs
docs/                      documentation (index: docs/README.md)
  usage.md                 full user reference
  architecture.md          pipeline and repository layout (this file)
  posting-surfaces.md      posting flow implementation details
  protocol-markers.md      markers, dedupe, progress, checklist selection
AGENTS.md                  repository policy for agents and contributors
```
