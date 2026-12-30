# Changelog

Notable changes to FixBrief AI, formatted after [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are tagged in git (`v1.0.0` – `v1.4.0`, plus a floating `v1` tag); dates are the tagged commit dates.

## [Unreleased]

## [v1.4.0] - 2026-12-30

### Added

- Opt-in usage comment for quiet synchronize runs (#30): the new `usage-comment` input (default `false`) posts or updates a single issue comment when a synchronize push produces no new findings and no checklist change, showing approximate token usage, provider/model, review scope, and a workflow run link. The comment is matched by the new stable `<!-- fixbrief-ai-usage -->` marker; the first quiet run creates it, later quiet runs update the same one. A failed comment scan or update skips publishing rather than risking a duplicate, and the embedded `<!-- fixbrief-ai-usage-run: N -->` run id stops an older run finishing late from overwriting newer usage in the usual sequential case; ordering under concurrency is best-effort (documented, not guaranteed). Runs with findings never create a usage comment. The local driver accepts `--usage-comment` / `USAGE_COMMENT=true` for parity.

### Changed

- Draft pull requests are skipped by default (Copilot-style): the new `skip-drafts` input (default `true`) ends the run after a notice before any diff or LLM work, and every later Action step is gated on it. The example and self-review workflows now trigger on `ready_for_review` so the review runs when a PR is marked ready; workflows that omit that trigger type should add it or set `skip-drafts: false`.

## [v1.3.0] - 2026-12-24

### Added

- Metadata-only token accounting for every LLM HTTP attempt, including consistency, repair, disproof, and fix-brief calls, with deterministic per-kind artifacts and a shared review/job-summary footer (#21).
- Optional inline/file pricing configuration with cache-aware estimated costs in `findings.json`, review/job-summary footers, fix-brief headers, and review/consistency-only dry-run estimates, plus a dated OpenAI/Anthropic example pricing file (#21).
- Explicit `ok`, `empty`, and `failed` run statuses in `findings.json`, with usage and optional cost preserved on empty-diff and total-failure paths (#21).

### Changed

- Review footers show compact approximate token summaries such as `~4.6k tokens (4.0k input / 0.6k output)` and, when configured, a separate approximate estimated-cost line; `findings.json` retains exact integer totals and precise cost values (#21).

### Fixed

- Engine version metadata now comes from `package.json`, keeping `--version`, the LLM `user-agent`, and `findings.json` aligned with the release (#20).
- Anthropic cache creation/read tokens are included in input and derived totals, with exact uncached/cache breakdowns preserved and missing components marked partial (#21).
- Calibration no longer caches failed findings artifacts as successful runs and excludes them from labeling and stability calculations, even when the engine exit status is zero (#21).
- Self-review pricing defaults now warn and continue without cost estimates when the automatic file is missing or invalid; the added `setup-node` step is pinned to an immutable commit (#31).

### Documentation

- README split into a Marketplace storefront (CI and license badges, simplified value-prop bullets) plus a `docs/` tree: user guide (`docs/usage.md`), architecture and repository layout (`docs/architecture.md`), and a documentation index (`docs/README.md`).
- Posting-flow and protocol-marker implementation details moved out of `AGENTS.md` into `docs/posting-surfaces.md` and `docs/protocol-markers.md`; `AGENTS.md` now holds policy and pointers (scope note, repository docs section).
- Added `CONTRIBUTING.md`, `SECURITY.md`, `docs/decisions.md`, and this changelog; the issue-template troubleshooting link now points to `docs/usage.md#troubleshooting`.
- `CONTRIBUTING.md` gains a "Development process and releasing" section: branching conventions, `main` as the release baseline, and a manual release checklist (changelog, `VERSION` stamp, annotated tag, floating `v1` tag, GitHub release).

## [v1.2.0] - 2026-12-23

### Changed

- Posting orchestration ported to shared TypeScript modules; `review-pr.sh` / `review-pr.ps1` replaced by one TypeScript driver (`scripts/review-pr.ts`); `action.yml` now uses the TypeScript entry points and the shell drivers are dropped.
- Overview moved into the review body; the separate summary comment dropped.
- Open findings sorted by severity, then ascending comment ID; standalone checklist comments made canonical, checklist edits preserved across comment surfaces, and overview edits no longer override checklists.
- `gh api --slurp` dropped so older `gh` versions work.

### Fixed

- Review posting and large-diff handling; checklist recency and portable flow tests.

### Documentation

- Final review posting behavior documented.

## [v1.1.0] - 2026-12-21

### Added

- Single cumulative PR comment combining review status and findings; submitted reviews point at it.
- Development conventions and commit authorship policy documented in `AGENTS.md`.

### Changed

- Review body trimmed to run-scoped, Copilot-style content; checklist section kept in the progress comment during runs.
- Single-comment posting flow ported to `review-pr.ps1`.

### Fixed

- Review fallback gaps found by self-review.
- Checklist re-read before every progress patch; the checklist is never dropped when preservation fails.

## [v1.0.8] - 2026-12-14

### Fixed

- `gh api --slurp` and `jq` compatibility issues.

## [v1.0.7] - 2026-12-10

### Added

- Live PR review progress reporting.

### Fixed

- Action manifest YAML indentation.

## [v1.0.6] - 2026-11-24

### Added

- Every fix-brief finding posted as a replyable review thread, with stable thread IDs.

### Fixed

- Thread reuse when a finding's line shifts; distinct findings keep separate threads; duplicate report-back replies stopped.
- Thread reuse rules locked so a later review cannot overturn them.

## [v1.0.5] - 2026-11-15

### Changed

- Recommended default model updated to `gpt-6.1-terra` ahead of the `gpt-5-mini` shutdown.

## [v1.0.4] - 2026-11-10

### Changed

- Improved `temperature` parameter handling across models.

## [v1.0.3] - 2026-11-09

### Added

- Disproof pass over publishable findings, with callee-body context, to reduce false positives.

### Fixed

- Fix-brief link included when the review is submitted.

### Security

- Checkout reads that follow a symlink outside the repository are rejected.

## [v1.0.2] - 2026-11-08

### Changed

- PR overview branded FixBrief AI and slimmed Copilot-style.

## [v1.0.1] - 2026-11-08

### Added

- Finding category filtering (`categories`).

### Changed

- PR overviews made usable and readable.

## [v1.0.0] - 2026-11-04

Initial tagged release (developed under the names prsignals and reviewbrief before the FixBrief AI rename).

### Added

- AI-powered PR review action: gated reviews, incremental synchronize reviews, and malformed-finding repair.
- Copilot-style review presentation with a fix brief that requires a report-back reply per finding.
- Confidence scoring with inline comments gated to critical/high findings.
- Consistency runs and PR-head context anchoring; `gpt-5-mini` recommended as the default model at the time.
- Unit plus mock-server end-to-end test coverage.
- TypeScript layout split into `src/`, `test/`, and `scripts/`.

### Fixed

- Inline comments anchored to real new-file lines; multi-line review ranges emitted with `start_line`.
- Model replies normalized so one bad signal cannot abort a run; unparseable replies distinguished from empty findings.
- POST failures degrade instead of aborting the run.
