# Decisions

Significant design and behavior decisions for FixBrief AI, ordered by the release that introduced them. Each entry records Context → Decision → Consequences: this log explains *why*, while current behavior is documented in [usage.md](usage.md) for users and in [architecture.md](architecture.md), [posting-surfaces.md](posting-surfaces.md), and [protocol-markers.md](protocol-markers.md) for contributors. Versions and dates are derived from git history; decisions present in the first tagged release are marked "by v1.0.0".

## 1. Consistency runs and confidence gating

- **Introduced:** by v1.0.0 (2026-11-04); confidence calibration dates to 2026-10-25.
- **Context:** A single LLM pass emits both false positives and false negatives; posting everything erodes trust, and gating everything helps no one.
- **Decision:** Review in independent passes (`consistency-runs`, default 2), cluster findings across runs, and let agreement adjust confidence (±0.10). Critical/high findings must clear `minimum-confidence` (default 0.85) and still publish as one-offs; medium findings use a separate floor (≥ 0.75) for review threads and the fix brief; low/info findings stay in the job summary.
- **Consequences:** Fewer low-confidence posts at the cost of extra API calls; cost is tunable via `consistency-runs`, `workers`, and `max-batches`.

## 2. Reference context from the reviewed repository

- **Introduced:** by v1.0.0 (present in the 2026-11-01 TypeScript restructure; likely older).
- **Context:** Reviewing a diff in isolation misses project conventions and how changed symbols are used elsewhere.
- **Decision:** Each batch receives a bounded reference block built from the *reviewed* repository's checkout: a PR file overview, the first project-guidance file found (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`), other usages of changed symbols (`git grep`), and callee bodies (brace-bounded reads). The action's own documentation is never injected. Caps: `context-chars`, `CONTEXT_DOC_CHARS`, `context-definitions`, `definition-lines`.
- **Consequences:** Reviews can respect project conventions without an embedding index; this repository's own AGENTS.md reaches the review LLM only when fixbrief-ai reviews its own PRs (see the AGENTS.md scope note); reference line numbers are approximate and findings must still land on changed lines.

## 3. Refute (disproof) pass before publishing

- **Introduced:** v1.0.3 (2026-11-09).
- **Context:** Batch-wise review still produced false positives that reached users.
- **Decision:** Before anything is posted or written into the fix brief, one extra call (`refute`, default on) sees each candidate finding together with a window of the checked-out file and any callee body. A finding is dropped only on an explicit `keep: false` with a reason; a bad reply or request error keeps it. `refute-model` runs just this pass on a stronger model.
- **Consequences:** Fewer false positives at the cost of one extra call per candidate; dropped findings remain in `findings.json` with their reason.

## 4. String-matched protocol markers

- **Introduced:** incrementally — checklist marker and `fixbrief-ai-fp:` fingerprint in v1.0.6 (2026-11-24), progress marker in v1.0.7 (2026-12-10), review marker in v1.2.0 (2026-12-23).
- **Context:** Runs must find and reuse earlier comments and threads across runs without a database.
- **Decision:** HTML comment markers (`fixbrief-ai-review`, `fixbrief-ai-checklist`, `fixbrief-ai-progress`) and fingerprints (`fixbrief-ai:`, `fixbrief-ai-fp:`, `fixbrief-ai-report:`) are matched by exact string to reuse comments and dedupe findings. Markers are never renamed or reformatted; any new marker must be unique and stable.
- **Consequences:** Reuse and dedupe work across runs and surfaces; renaming a marker would orphan existing comments, so marker changes are additive only. Details: [protocol-markers.md](protocol-markers.md).

## 5. Copilot-style overview in the review body

- **Introduced:** final form in v1.2.0 (2026-12-23), evolving from the v1.1.0 single cumulative comment.
- **Context:** v1.1.0 combined review status and findings into one cumulative PR comment, but a separate comment fragmented the Copilot-style walkthrough.
- **Decision:** The overview — PR summary, cumulative open-findings list, resolved-since-last, run footer, and fix-brief link — lives in the submitted review's body with inline threads attached; no separate summary or progress comment is created by default. Failures fall back to one issue comment.
- **Consequences:** Each non-quiet round submits one review carrying the whole picture; issue comments are reserved for the checklist and fallbacks. Interacts with decisions 6 and 7.

## 6. Submitted reviews are append-only

- **Introduced:** policy alongside the review-body overview (v1.2.0), rooted in a GitHub constraint: submitted reviews cannot be edited.
- **Context:** Users rely on earlier review rounds remaining available as history.
- **Decision:** Never PATCH a submitted review body; create a new review and treat the previous body as history. Quiet synchronize runs (nothing new) post nothing and leave the earlier review untouched.
- **Consequences:** Full history stays on the PR; rendering- or ordering-only changes appear only in the next non-quiet review; failure paths POST or PATCH issue comments instead.

## 7. Standalone checklist comment is canonical

- **Introduced:** v1.2.0 (2026-12-23), building on v1.0.6 replyable threads and v1.1.0 checklist preservation.
- **Context:** Findings that cannot be attached to a thread need an editable home, and embedded copies inside review or fallback bodies conflicted with each other and with user edits.
- **Decision:** One standalone `fixbrief-ai-checklist` comment is canonical whenever one exists; embedded copies never outrank it, and direct edits to them are non-authoritative. With no standalone, the selected unified snapshot is the migration input. Authority ordering: standalones by latest `updated_at` (falling back to `created_at`), unified snapshots by `created_at` only, missing times rank oldest, highest comment ID breaks ties. The fix brief updates the checklist in place.
- **Consequences:** User edits to the canonical checklist survive across runs and surfaces; fallback paths can still POST or PATCH embedded bodies — a known limitation documented in AGENTS.md and [protocol-markers.md](protocol-markers.md), not claimed fixed.

## 8. Open findings ordered by severity, then comment ID

- **Introduced:** v1.2.0 (2026-12-23).
- **Context:** The cumulative open-findings list grows across runs and needs a stable, predictable order.
- **Decision:** Sort critical → high → medium → low → info → unknown legacy, then ascending comment ID. Checklist-only and resolved sections are not reordered.
- **Consequences:** The list is stable and comparable across rounds; an incremental push never shrinks the summary to the last push alone; ordering-only changes surface in the next non-quiet review (decision 6).

## 9. No-build TypeScript runtime and a single local driver

- **Introduced:** v1.2.0 (2026-12-23).
- **Context:** Shell drivers (`review-pr.sh`, `review-pr.ps1`) and `gh api --slurp` / `jq` usage caused cross-platform and older-`gh` compatibility problems (v1.0.8).
- **Decision:** Run TypeScript directly on Node.js 22.6+ via `--experimental-strip-types` — no build step, no third-party dependencies. One TypeScript local driver (`scripts/review-pr.ts`) covers macOS, Linux, and Windows; `action.yml` calls the TypeScript entry points. `scripts/compute-diffs.sh` remains the only shell script.
- **Consequences:** Contributors and users need Node 22.6+; there is nothing to compile; platform-specific driver drift is eliminated; the Action still needs bash for the diff-computation step on runners.

## 10. Shared modules across the Action and the local driver

- **Introduced:** v1.2.0 (2026-12-23).
- **Context:** The Action and local runs must not drift apart behaviorally.
- **Decision:** The composite Action's steps and `scripts/review-pr.ts` import the same `src/` modules; a behavioral change applies to every surface that shares it, updated in the same change (policy in AGENTS.md).
- **Consequences:** One implementation of posting, dedupe, and rendering; [posting-surfaces.md](posting-surfaces.md) enumerates the surfaces; warning output differs by surface (`::warning::` annotations in the Action, plain `warning:` lines locally) by design.

## 11. Metadata-only token accounting and explicit run status

- **Introduced:** v1.3.0 (2026-12-24; #21).
- **Context:** Token visibility helps users understand review cost, but pricing varies by provider and missing usage must not look like zero. Calibration also needs to distinguish a failed artifact from a successful empty review, including when a wrapper returns exit status zero.
- **Decision:** Record normalized input/output/total tokens for every HTTP attempt across review, consistency, retry, repair, refute, and fix-brief calls. The phase-1 decision was tokens only — no pricing table or dollar estimate. Preserve missing values as null, mark partial totals incomplete, and use deterministic call IDs and ordering. Keep exact integers and Anthropic uncached/cache input breakdowns in artifacts; round only the human footer and mark it approximate. Add `ok`/`empty`/`failed` artifact statuses; failed artifacts are rerun rather than cached and excluded from calibration rows and stability.
- **Consequences:** Normal footer and artifact totals include fix-brief generation, while empty and total-failure paths still record usage. Users get a compact footer without losing exact accounting or cache categories needed by later pricing work. Total failure keeps its error review and exit code 1. Usage metadata excludes prompts, diffs, credentials, reference context, and finding bodies, and adds no outbound telemetry. Phase 1's tokens-only limitation is superseded by decision 12 for optional cost estimates.

## 12. Optional configured price estimates

- **Introduced:** v1.3.0 (2026-12-24; #21 phase 2).
- **Context:** Token counts make usage visible, but users also need an approximate monetary cost and a way to compare routing or consistency choices. Prices vary by provider, model, and time, so a hardcoded table would become stale.
- **Decision:** Accept optional inline or file-based JSON pricing through `pricing` / `PRICING` / `--pricing`, with no built-in rates. Resolve each rate by exact provider/model, provider wildcard, global model, then global wildcard precedence. Price every recorded call using its own provider and model, including refute overrides; use separate Anthropic cache-creation and cache-read rates rather than substituting the base input rate. Calculate actual cost after fix-brief generation and add top-level `cost` to normal, empty, and failed artifacts. Share an approximate cost footer across review, payload, and job summary, include it in fix-brief headers, and limit dry-run estimates to review/consistency batches with an explicit output ratio and auxiliary-call disclaimer.
- **Consequences:** Blank pricing preserves token-only behavior and writes `cost: null`; users maintain current rates themselves. Missing usage, components, models, or rates mark results incomplete with deterministic reasons. Any cost field with an unknown contributor is null, while independent known fields remain numeric, preventing partial data from becoming a silent zero. Artifact values retain precision and human displays use `~`. Pricing remains local metadata with no outbound telemetry; Action users should keep pricing files outside the PR-controlled workspace or use inline JSON.

## 13. Draft pull requests are skipped by default

- **Introduced:** Unreleased (post-v1.3.0).
- **Context:** The recommended workflow triggered on `opened`, `synchronize`, and `reopened`, all of which GitHub fires for draft PRs too, so reviews ran — and posted — while the author still considered the PR unfinished. GitHub Copilot code review instead waits until the PR is marked ready for review.
- **Decision:** Copilot-style draft gating, default on: the new `skip-drafts` input (default `true`) makes `scripts/compute-diffs.sh` — the Action's first step — exit 0 with a `::notice::` before any diff or LLM work, writing `skip=true` to `$GITHUB_OUTPUT`; every later `action.yml` step is gated on `steps.diffs.outputs.skip != 'true'`. The example workflows add `ready_for_review` to the trigger `types` so marking a PR ready runs a full review. `skip-drafts: false` restores the old behavior.
- **Consequences:** Upgrading users whose workflows lack `ready_for_review` skip draft PRs while they are drafts, and marking such a PR ready fires no run; a later `synchronize` push reviews only its new commits, so draft-era changes can stay unreviewed until the trigger type is added or the user opts out with `skip-drafts: false` — this coverage gap is called out in docs/usage.md. The gate lives in the tested shell step rather than inline action.yml bash; the local driver is unaffected (no draft concept outside Actions).

## 14. Opt-in usage comment for quiet synchronize runs

- **Introduced:** Unreleased (post-v1.3.0; #30).
- **Context:** Token usage is recorded in `findings.json`, review footers, and the workflow job summary, but on a `synchronize` push with no new findings and no checklist change, quiet publishing creates no new review or issue comment — so usage is invisible on the PR itself. Users who want per-push usage visibility have no opt-in PR surface.
- **Decision:** Add a default-off `usage-comment` Action input (and `USAGE_COMMENT=true` / `--usage-comment` locally). When enabled and a synchronize run would otherwise be quiet, `src/usage-comment.ts` POSTs one issue comment on the first quiet run and PATCHes the same comment on later quiet runs, matched by the new stable `<!-- fixbrief-ai-usage -->` marker (every run scans PR issue comments, highest comment ID wins; Actions runners are fresh per run, so no local ID state is trusted). A failed or unparseable scan means the existing state is unknown, so the run skips publishing rather than risk a duplicate; a failed PATCH never falls back to POST except on HTTP 404 (comment deleted since the scan). The body — built by `formatUsageCommentBody()` in `src/usage.ts` — shows "No additional findings in this push.", the approximate token footer, provider/model, review scope, and (inside Actions) a workflow run link, and embeds `<!-- fixbrief-ai-usage-run: N -->` with the workflow run id; when the existing comment belongs to a newer run, the update is skipped so an older run finishing late cannot overwrite newer usage data. Concurrent first-time creators can still both POST, and the run-id check is not atomic with the update (the GitHub API has no conditional PATCH), so ordering under concurrency is best-effort; a per-PR `concurrency` group was considered and rejected because GitHub cancels pending runs in a group when a new run queues (even with `cancel-in-progress: false`), and a canceled synchronize run's incremental range would never be reviewed. The renderer accepts an optional cost footer for the pricing follow-up but #30 does not implement pricing in the comment. Runs with findings never create or update a usage comment; the default (opt-out) leaves quiet posting untouched. The automation owns the generated body and replaces it on update.
- **Consequences:** Quiet-run usage becomes visible on the PR for opted-in users without review noise for everyone else. Unknown existing state (scan/PATCH failure) never leads to a new comment, and out-of-order runs cannot overwrite newer usage in the usual sequential case; simultaneous first-time creation and scan/update races remain possible and are documented as best-effort limitations rather than addressed with a concurrency group, which would risk skipping incremental reviews. The local driver passes `prAction: "opened"`, so its flow never hits the quiet-skip branch — the flag is accepted for parity but has no effect there; this difference is documented in docs/usage.md and docs/protocol-markers.md. No outbound telemetry; the comment body is free of prompts, diffs, credentials, reference context, and finding bodies.
