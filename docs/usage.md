# User guide

Full reference for FixBrief AI. The storefront and quickstart live in [../README.md](../README.md). Contributor implementation details live in [architecture.md](architecture.md), [posting-surfaces.md](posting-surfaces.md), and [protocol-markers.md](protocol-markers.md).

## 1. Try it on an existing PR (no workflow needed)

You need the [GitHub CLI](https://cli.github.com) (`gh auth login` done), Node.js 22.6+, and an API key. The driver is `scripts/review-pr.ts` (TypeScript), so the same command works on macOS, Linux, and Windows. It uses plain `gh api --paginate` and deliberately avoids `--slurp` (which only exists in gh 2.48+), so older `gh` releases work too — verified back to gh 2.4.0.

```bash
cp .env.example .env        # then fill in LLM_API_KEY (LLM_MODEL defaults to gpt-6.1-terra)

# Shorthand for the commands below: npm run review-pr -- <same args>

# See how the diff would be split, without calling any LLM (no key needed):
node --experimental-strip-types scripts/review-pr.ts 123 --repo OWNER/NAME --dry-run

# Run the review. Prints it and saves it; does NOT post to GitHub:
node --experimental-strip-types scripts/review-pr.ts 123 --repo OWNER/NAME

# Same, from a PR URL:
node --experimental-strip-types scripts/review-pr.ts https://github.com/OWNER/NAME/pull/123

# Post the result as a PR review once you're happy with it.
# If fix-brief.md was produced, it is uploaded as a secret gist and linked from the review.
# Note: a gist URL is not access-controlled, so for private repositories the brief
# stays reachable by anyone who has the URL even after repository access is revoked:
node --experimental-strip-types scripts/review-pr.ts 123 --repo OWNER/NAME --post

# Try a different model without editing .env:
node --experimental-strip-types scripts/review-pr.ts 123 --repo OWNER/NAME --provider anthropic --model <model-name>
```

Output goes to `./fixbrief-ai-out/pr-123/`: `review.md`, `fix-brief.md` (if anything was actionable), and the raw `pr.diff`.
The renderer also writes `review-payload.json` (confidence-filtered inline GitHub review comments) and `findings.json` (every scored finding with its confidence breakdown). Those files stay on the runner unless you set `debug-artifacts: true` (they contain code excerpts).

Notes:

- Inside a clone of the repo you can omit `--repo`.
- `gh pr diff` is limited by GitHub's API (about 300 files / 20,000 lines). If that command fails and you're inside a clone whose `origin` is that repo, the script falls back to a local `git diff` automatically.
- Both `gh pr diff` and the fallback `git diff` stream stdout directly to `pr.diff`, avoiding Node's subprocess stdout buffer limit. This scopes only diff capture: GitHub API, model-context, and downstream in-memory diff-processing limits still apply.
- Variables already exported in your shell win over `.env`.

You can also call the engine directly on any diff:

```bash
git diff main...HEAD | node --experimental-strip-types src/fixbrief-ai.ts --out-dir out
node --experimental-strip-types src/fixbrief-ai.ts --diff my.diff --dry-run
```

---

## 2. Run it on every PR (GitHub Actions)

1. In the repo you want reviewed, add **Settings → Secrets and variables → Actions**:

   | Name | Type | Notes |
   |---|---|---|
   | `LLM_API_KEY` | Secret | your provider's API key |
   | `LLM_MODEL` | Variable | required; recommended default `gpt-6.1-terra` |
   | `LLM_PROVIDER` | Variable | `openai` (default) or `anthropic` |
   | `LLM_BASE_URL` | Variable | leave unset for OpenAI; set for DeepSeek/OpenRouter/etc. |
2. Copy `examples/fixbrief-ai.yml` to `.github/workflows/fixbrief-ai.yml` and replace `kadraman/fixbrief-ai@v1` with your action reference. The example triggers on `opened`, `synchronize`, `reopened`, and `ready_for_review`: draft PRs are skipped by default (`skip-drafts: true`), and marking a PR ready for review fires the `ready_for_review` event that runs the first review. If your workflow omits `ready_for_review`, marking the PR ready fires no run — and a later push triggers only an incremental `synchronize` review of its new commits, so changes made while the PR was a draft can stay unreviewed. Add `ready_for_review` to the types, or set `skip-drafts: false`.

Use `actions/checkout` with `fetch-depth: 0` (as in the example) so very large diffs aren't limited by GitHub's API, synchronize can resolve `github.event.before`, and diffs are computed against the PR head SHA rather than the synthetic merge commit.

### Provider examples

| Provider | `LLM_PROVIDER` | `LLM_MODEL` (example) | `LLM_BASE_URL` |
|---|---|---|---|
| OpenAI (recommended) | `openai` | `gpt-6.1-terra` | *(blank)* |
| Claude | `anthropic` | provider model id | *(blank)* |
| DeepSeek | `openai` | e.g. `deepseek-v4-pro` | `https://api.deepseek.com` |
| OpenRouter | `openai` | router model id | `https://openrouter.ai/api/v1` |
| Ollama (self-hosted runner) | `openai` | local model name | `http://localhost:11434/v1` |

**Recommended default:** `gpt-6.1-terra` via OpenAI (`LLM_PROVIDER=openai`, leave `LLM_BASE_URL` unset). OpenAI shuts down `gpt-5-mini` on 11 December 2026 and lists `gpt-6.1-terra` as its replacement. It still uses Chat Completions. gpt-5, gpt-6, and o-series models omit `temperature` on their own. Model names change often — check your provider's docs. If you previously pointed `LLM_BASE_URL` at DeepSeek/OpenRouter/Ollama and switch back to OpenAI, clear that variable; a leftover override sends requests to the wrong host.

### Action inputs

| Input | Default | Meaning |
|---|---|---|
| `api-key` | required | provider API key |
| `model` | required | model name (recommended: `gpt-6.1-terra`) |
| `pricing` | | optional pricing JSON (inline, `@file`, or a file path) for estimated cost; blank disables cost estimates |
| `provider` | `openai` | `openai` or `anthropic` |
| `base-url` | | API root override; leave blank for OpenAI |
| `temperature` | `0` | sampling temperature. gpt-5, gpt-6, and o-series models omit it. Set to `none` to omit it for any other model |
| `consistency-runs` | `2` | independent review passes (1–5); later runs use `CONSISTENCY_TEMPERATURE` (default `0.4`), unless the model omits temperature, in which case each run uses the same request. Agreement adjusts confidence scores. Critical/high that clear `minimum-confidence` still publish even if seen in only one run; one-off medium findings stay out of the fix brief |
| `max-output-tokens` | `8192` | required by the Anthropic API |
| `batch-chars` | `100000` | max diff characters packed per API call (~25k tokens); lower it for small-context models |
| `piece-chars` | `20000` | max characters per file piece before hunk-splitting; large files are split even when under `batch-chars` |
| `max-batches` | `40` | cost guard; extra batches are listed as "not reviewed" |
| `minimum-confidence` | `0.85` | confidence floor for critical and high findings. Medium findings at or above the fix-brief floor (≥ `0.75`) are posted as review threads too. Low, info, and weaker findings stay in the workflow job summary |
| `categories` | `all` | comma-separated finding categories to keep (`security`, `quality`, `maintainability`, `performance`, `architecture`, `testing`, `documentation`, `compliance`), or `all`. Applied in the prompt and again as a hard filter after scoring. Style / formatting / lint nits stay out of scope regardless |
| `max-inline-comments` | `0` (all) | optional cap on review threads (line and file comments together); `0` means no cap. Overflow is listed in the overview and in one editable checklist comment linked from the review body |
| `workers` | `3` | parallel API calls |
| `fix-brief` | `true` | also produce `fix-brief.md` (PR-gated findings plus medium severity at ≥ `0.75`; override with env `FIX_BRIEF_MEDIUM_CONFIDENCE`) |
| `post-comment` | `true` | post reviews, threads, checklists, and fallbacks to GitHub; fix-brief generation and artifact upload still follow `fix-brief` |
| `skip-drafts` | `true` | skip the review while the pull request is a draft (Copilot-style); it runs when the PR is marked ready for review, which needs the `ready_for_review` event in the workflow's trigger `types`. Set to `false` to review drafts too. Action only — the local driver has no draft concept |
| `usage-comment` | `false` | when `true`, post or update a single issue comment on quiet `synchronize` runs (no new findings, no checklist change) showing "No additional findings in this push." plus approximate token usage, provider/model, review scope, and a workflow run link. The first quiet run creates the comment; later quiet runs update the same one (matched by the `<!-- fixbrief-ai-usage -->` marker). A failed comment scan or update never creates a new comment (unknown state is skipped, not duplicated), and an older run finishing late normally cannot overwrite a newer run's usage (the body embeds `<!-- fixbrief-ai-usage-run: N -->` for ordering). Ordering is best-effort, not guaranteed under concurrency — see the quiet-run note below. Runs with findings never create a usage comment. Action only in practice — the local driver accepts `--usage-comment` / `USAGE_COMMENT=true` for parity but always posts with `prAction: "opened"`, so its flow never hits the quiet-skip branch |
| `github-token` | `github.token` | read existing review state and post reviews or comments; needs `pull-requests: write` |
| `diff-context-lines` | `10` | lines of context around each change in the diff the model reads (GitHub's own diff has 3; inline comments are still anchored to that PR diff) |
| `context-chars` | `12000` | cap for the reference context (PR file overview, project guidance, other usages of changed symbols, and bodies of functions those lines call) added to each review call; `0` turns the block off. This is a checkout lookup, not an embedding index |
| `context-definitions` | `6` | how many callees per batch have their bodies read from the checkout; `0` skips that lookup |
| `definition-lines` | `80` | max lines of one callee body included in the reference context |
| `refute` | `true` | after scoring, one extra call checks findings that would be posted or written into the fix brief and drops a finding only when that call says it is false and gives a reason. A bad reply keeps the finding |
| `refute-model` | review model | optional stronger model for that disproof pass only |
| `refute-provider` | review provider | `openai` or `anthropic` for the disproof pass |
| `refute-base-url` | review base URL | API root for the disproof pass; when the provider changes and this is blank, the provider default is used |
| `debug-artifacts` | `false` | when `true`, upload `findings.json`, `review-payload.json`, `fix-brief-targets.json`, and `scope.txt` (they contain code excerpts — leave off by default) |

Engine-only environment variables (optional, for local runs or advanced tuning): `CONTEXT_CALLERS` (usages shown per changed symbol, default `3`), `CONTEXT_SYMBOLS` (symbols looked up per batch, default `12`), `CONTEXT_DOC_CHARS` (cap for the project-guidance excerpt, default `3000`), and `DRY_RUN_OUTPUT_RATIO` (dry-run output/input ratio, default `0.1`). The action inputs above map to `CONTEXT_DEFINITIONS`, `DEFINITION_LINES`, `REFUTE`, `LLM_REFUTE_MODEL`, `LLM_REFUTE_PROVIDER`, and `LLM_REFUTE_BASE_URL`; `pricing` maps to `PRICING`.

Outputs: `review-path`, `fix-brief-path`, `fix-brief-url`.

## Token usage and run status

Normal review output ends with a compact `_LLM usage: ..._` footer. Large totals are approximate and marked with `~`, for example `_LLM usage: ~4.6k tokens (4.0k input / 0.6k output) across 16 calls._`; smaller values stay exact. The same line flows through `review.md`, `review-payload.json`, the workflow job summary, and the posting surfaces that consume them. Every HTTP attempt is counted, including review and consistency calls, JSON retries, malformed-finding repair, disproof, fix-brief generation, and failed requests. Token accounting is always on; price estimates are optional and configured separately as described below.

`findings.json` retains the exact integer totals and records `status` (`ok`, `empty`, or `failed`) plus a `usage` object with `totals`, per-kind `byKind` totals, and individual `calls`. For Anthropic, `inputBreakdown` preserves uncached, cache-creation, and cache-read input tokens; all reported components are included in input and derived total usage. A null token value or component means unknown, not zero. Missing or incomplete provider data sets `complete: false` and adds a partial-data note to the footer. HTTP retries share a logical call ID and have increasing `attempt` numbers. `ok` can still list `failedBatches` after a partial failure; `empty` means there were no reviewable changes; `failed` means every batch failed, so findings are empty, failed batch labels and usage are preserved, and the engine exits 1.

## Optional estimated cost

Set the Action input `pricing`, the environment variable `PRICING`, or the direct-engine/local-driver option `--pricing` to enable cost estimates. The value can be inline JSON (starting with `{`), `@path`, or a bare path to a UTF-8 JSON file; relative paths are resolved from the process working directory. For Action runs, that directory is the checked-out PR workspace, so prefer inline JSON or a path outside the workspace (such as a file under `${{ runner.temp }}`) so the PR under review cannot alter the rates. Blank input disables pricing and writes `cost: null`. There is no built-in price table and no outbound pricing telemetry.

A schema-valid starting point is available at [`examples/pricing.json`](../examples/pricing.json), containing a **2026-12-24 UTC snapshot** of current featured OpenAI and Anthropic models. See [`examples/pricing.md`](../examples/pricing.md) for official sources and important context/cache-tier assumptions; copy and verify the rates before use.

```json
{
  "currency": "USD",
  "providers": {
    "openai": {
      "model-id": { "inputPerMillion": 5, "outputPerMillion": 20 }
    },
    "anthropic": {
      "claude-model": {
        "inputPerMillion": 3,
        "outputPerMillion": 15,
        "cacheCreationPerMillion": 3.75,
        "cacheReadPerMillion": 0.3
      }
    }
  }
}
```

The rates above are illustrative, not built-in or automatically updated prices. `currency` is an optional three-letter code (default `USD`); `providers` is required and nonempty. Rates are nonnegative numbers per million tokens. Provider and model keys are normalized to lowercase, and vendor prefixes are stripped from model IDs. Each rate is resolved independently using exact provider + model, then provider + `*`, then global `*` + model, then global `*` + `*`. Thus a specific rule can inherit an unspecified component from a less-specific rule.

For Anthropic, `cacheCreationPerMillion` and `cacheReadPerMillion` price their respective reported components. They are optional when those components are zero, but required when nonzero cache tokens exist; the base input rate is never substituted for a cache rate. Only Anthropic cache components are broken out by the current usage model; cached-input discounts from other providers are not separately estimated. Missing usage, token components, models, or rates remain unknown and set `complete: false` with deterministic `incompleteReasons`. A cost field is `null` whenever any contributor to that field is unknown; independent fields with complete inputs may remain numeric, and the same rule applies separately to each `byKind` group. The footer explicitly marks partial results incomplete, and missing data is never silently converted to zero.

When configured, `findings.json` gains a top-level `cost` object on `ok`, `empty`, and `failed` artifacts. It contains input, output, cache-creation, cache-read, and total costs, `complete`, `currency`, `basis`, per-kind `byKind` totals, and `incompleteReasons`. `inputCost` already includes `cacheCreationCost` and `cacheReadCost`; `totalCost` is `inputCost + outputCost`, so do not add the cache fields again. Actual cost is calculated after fix-brief generation, so that call is included; each call uses its own recorded provider and model, including a refute-model override. Zero calls with a valid configuration produce zero cost and `complete: true`. Artifact numbers retain useful precision (only floating-point noise is rounded), while human displays are approximate and marked `~`.

Normal reviews append a separate `_Estimated cost: ~2.52 USD._` line after the usage footer. The same line reaches `review.md`, `review-payload.json`, the workflow job summary, and posting surfaces that consume the shared footer. Generated fix briefs include the usage line and, when configured, the cost line in their header. Empty-diff and total-failure paths retain cost in `findings.json` but do not synthesize a normal review footer.

With pricing enabled, `--dry-run` also prints an estimated review/consistency cost without making API calls or requiring an API key. A model is required for rate selection. For each run and batch, input tokens are `floor(chars / 4)` and output tokens are `floor(input * DRY_RUN_OUTPUT_RATIO)` (default `0.1`). The heuristic covers diff-piece text only, not system-prompt or reference-context overhead. Fix-brief, disproof, repair, and retry/auxiliary calls are not estimated; the top-level and `byKind` completeness flags are therefore false and the result carries an explicit incomplete reason. Without pricing, dry-run retains its existing behavior and needs neither an API key nor a model.

## Legacy progress opt-in

The supplied Action and local driver do not set `FIXBRIEF_PROGRESS_COMMENT_ID` or `FIXBRIEF_PROGRESS_COMMENT_FILE` by default. With the required repo/PR/token context, direct-engine, local-driver, and custom-workflow runs honor those variables when present in the environment or a local `.env`: set the ID variable, or point the FILE variable at an existing file containing that ID, to update a progress issue comment through `src/progress.ts`. The `fixbrief-ai-progress` marker remains recognized when reading older PRs.

---

## Finding categories

Every finding has one category. You can limit which ones FixBrief AI keeps with the `categories` input (or `CATEGORIES` / `--categories`):

| Category | Meaning |
|---|---|
| `security` | Exploitable or clearly unsafe behaviour |
| `compliance` | Diff violates a named security/policy standard or a hard project/org must-rule (OWASP-class controls, license/privacy handling, forbidden CI patterns). **Not** style guides |
| `quality` | Concrete correctness / robustness bugs that are not primarily security or policy |
| `maintainability` | Structural problems with a real failure mode (not "might confuse" taste) |
| `performance` | Clear hot-path or resource regressions with evidence in the diff |
| `architecture` | Broken boundaries or contracts across modules |
| `testing` | Missing or broken tests that leave a real defect unguarded |
| `documentation` | Docs that are factually wrong about behaviour the diff changes |

**Out of scope on purpose:** formatting, naming, import order, TypeScript typing nits, and other style-guide adherence. Those belong to ESLint, Prettier, Semgrep, Fortify, and similar tools — FixBrief AI will not review them even when `categories` includes `compliance` or `quality`.

Examples:

```yaml
# Security and policy only
with:
  categories: security,compliance

# Default — every category above
with:
  categories: all
```

## Using the fix brief

Action review bodies link to the uploaded `fix-brief.md` artifact (kept 14 days), while local `--post` reviews link to a secret gist; both include a short how-to. Download it, check out the PR branch, and give it to your assistant. For example, with Claude Code:

```bash
claude -p "$(cat fix-brief.md)"
```

or paste/attach it in Copilot, Cursor, or a chat session. The brief tells the assistant to verify each finding first, keep changes minimal, run the tests, and **report back on the pull request for every finding** (what it fixed, or why it skipped it). Each finding that could be attached to the diff has a review thread, and the brief includes one `gh` reply command for that thread. The command does nothing if that reply was already posted. Findings that could not be attached share **one** editable checklist comment (linked from the review body), which the brief updates in place. On older PRs, embedded checklist copies never outrank an existing standalone; when none exists, the selected unified snapshot is the migration input. The assistant is told not to open any other pull request comment. The findings come from an LLM reading diffs in separate batches, so **read the brief before running it** and review the resulting changes like any other PR.

### Checklist authority and migration

- A standalone `fixbrief-ai-checklist` comment is canonical whenever one exists. Embedded copies never outrank it, and direct edits to them are non-authoritative in that case. When no standalone exists, the selected unified snapshot is the migration input. This is **authority, not mutability**: automation can still PATCH its own fallback comment.
- Within standalone comments, the latest `updated_at` (falling back to `created_at`) wins. Unified snapshots use `created_at` only and ignore `updated_at`. Missing authority times rank oldest, and the highest comment ID breaks ties within each class.
- In the successful non-fallback checklist-update path, when only a unified snapshot exists and the checklist changes, automation leaves that body untouched and creates a fresh standalone comment. Fallback paths can instead POST or PATCH an embedded fallback body, including when no standalone exists.

---

## How large diffs are handled

1. Split the diff by file; lockfiles, minified files and binaries are skipped (and listed).
2. A file larger than `piece-chars` (capped by `batch-chars`) is split on hunk boundaries (and on line boundaries inside giant hunks); every part keeps the file header. Split parts are reviewed alone so they are not packed back into one oversized call.
3. Other pieces are packed into batches up to `batch-chars`.
4. Each batch is reviewed in its own call (retrying 429/5xx/529 with backoff). If the model still returns invalid JSON (or the request fails), the batch is split further and retried up to two times. Every batch also gets a bounded **reference context** block: a list of files in the PR, the first project-guidance file found (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, or `CONTRIBUTING.md`), other usages of symbols declared on changed lines, and the bodies of functions those changed lines call (`git grep` plus a brace-bounded read in the checkout). Findings must still be on changed lines in the diff; reference line numbers are approximate. A removed inline sequence replaced by a call is not treated as a dropped side effect unless that body shows the work is gone.
5. Each response is parsed into the canonical Finding schema. Confidence is computed in code from the model's high/medium/low level plus checked evidence (and agreement across consistency runs). By default the review runs twice (`consistency-runs: 2`); findings are clustered across runs and agreement adjusts the score (±0.10). Critical/high findings at or above `minimum-confidence` publish even as one-offs. Before anything is posted, one disproof call (`refute`, default on) sees each finding that would be inlined or written into the fix brief, together with a window of the checked-out file and any callee body. A finding is dropped only when that call returns `keep: false` with a reason; a bad reply or a request error leaves it in place. Dropped findings stay in `findings.json` with that reason (and in the calibration sheet) and are left out of the review and the fix brief. Those that remain and belong in the fix brief are posted as review threads: a line comment when the line is on **GitHub's PR diff** (the anchor diff), or a file comment when the file is in the diff but the line is not. Critical/high findings must clear `minimum-confidence`. Medium findings clear a separate floor (≥ `0.75`, env `FIX_BRIEF_MEDIUM_CONFIDENCE`) and are threads too, not a separate overview section. A finding whose file is not in the diff, and any finding over `max-inline-comments`, is listed in the overview ("Could not place on a changed file" / "Over the inline cap") and collected into one editable checklist comment. Low/info and weaker medium findings stay in the workflow job summary only (or in `findings.json` when `debug-artifacts` is on). An empty-gate overview notes how many scored findings stayed below the gate and points at the job summary. The fix brief includes that same set: critical/high at or above `minimum-confidence`, plus multi-run medium findings scored ≥ `0.75`. Low/info and one-off medium findings stay out of the brief. A later run does not open a second thread when an unresolved thread already carries the same file and title; on a synchronize push with nothing new, no new review is posted. The prompt asks the model to skip style, typing, and docs nits so fewer low-value findings are emitted. Set `refute-model` to run only this pass on a stronger model.

### What gets posted, and when

- **Draft pull requests:** skipped by default (`skip-drafts: true`, Copilot-style) — the run ends after a notice and posts nothing. Marking the PR ready for review fires `ready_for_review`, which reviews the full PR diff like an opened PR. Set `skip-drafts: false` to review drafts as they are opened and pushed.
- **Opened / reopened:** FixBrief AI reviews the full PR diff (`origin/<base>...<PR head SHA>`) and posts a gated PR review; zero-thread rounds receive a full body-only review with an explicit empty-gate overview. Diffs use the PR head commit, not the synthetic merge `HEAD` that `actions/checkout` lands on for `pull_request` events. The findings are inline threads on the review, and the review's body carries the whole overview — the PR overview, the coverage line and per-file summary, the run footer, the open/resolved findings list, and the fix-brief link — Copilot-style, with no separate summary comment in this path. Findings that could not be attached to a thread are listed in one editable checklist comment, linked from the review body.
- **Synchronize (new commits):** it reviews only the new commits (`before...<PR head SHA>`) when that prior SHA is still an ancestor of the new head. Force-push, rebase, or a missing previous head falls back to the full PR diff. The model sees `diff-context-lines` of context; review threads are anchored to GitHub's own PR diff. If every finding already has an unresolved thread and the checklist does not gain items, **no new review is posted**, so the earlier review stays in place. When a new review is posted, its body's Open findings section lists every unresolved FixBrief thread on the PR (earlier runs' included), sorted **Critical → High → Medium → Low → Info → unknown legacy**, then **ascending comment ID**. Checklist-only and resolved sections are not reordered, and an incremental push never shrinks the summary to the last push alone. Each published review is new (reviews cannot be edited), and earlier reviews remain as history. Because quiet runs do not publish, rendering- or ordering-only changes do not rewrite an earlier review; they appear in the next non-quiet review.
- The review footer names the range (`Reviewed changes since <sha>` vs the full PR) so a partial review is obvious.
- **Quiet-run usage comment (opt-in):** with `usage-comment: true`, a quiet synchronize run posts or updates one issue comment with the run's approximate usage instead of posting nothing. The comment body embeds the workflow run id (`<!-- fixbrief-ai-usage-run: N -->`); an older run finishing late leaves a newer run's comment unchanged, and a failed comment scan or update skips publishing rather than risking a duplicate. **Ordering is best-effort, not guaranteed:** the run-id check and the update are not atomic (the GitHub API offers no conditional update), so two runs that scan before either updates can still race, and two simultaneous first-time runs can both create the comment. Do not add a per-PR `concurrency` group to force serialization — GitHub cancels *pending* runs in a group when a new run queues (even with `cancel-in-progress: false`), and a canceled synchronize run's incremental `before...head` range would never be reviewed by the next run.
- **Pending review creation failure:** POST or PATCH one fallback issue comment with the overview and embedded checklist.
- **Pending review submission failure:** move inline findings into a fallback issue comment with an embedded checklist; the pending review is deleted only after fallback publishing succeeds.
- **Body-only creation failure:** POST or PATCH a fallback issue comment using the already assembled overview, preserving its checklist link instead of re-embedding the checklist.

### Known posting limitations

- If pending-review submission and fallback publishing both fail, `scripts/review-pr.ts --post` can still print a success message and return 0; the Action publish path returns 1. This local exit-status path is not yet fixed.
- Fallback creation/submission and report-back paths can POST or PATCH embedded fallback checklist bodies instead of performing the normal standalone migration, including when no standalone exists. When a standalone does exist, they can target a non-canonical copy whose edits the selector ignores on the next read. This fallback targeting/migration limitation is not yet fixed.

Limitations: batches are reviewed independently, so problems that span files in different batches can be missed (reference context reduces that for symbol usages, callee bodies, and project rules). The callee lookup is a `git grep` plus a brace-bounded read of the checkout, not an embedding index. Cost scales with PR size; `max-batches` caps it. If **every** batch fails (bad key, wrong model name), the run fails instead of posting an error comment. Incremental synchronize reviews will not re-discover findings that only appear when the whole PR is reviewed together. Symbol extraction is regex-based and language-agnostic.

---

## Security notes

- The diff is sent to your LLM provider. Check that's acceptable for private code.
- Don't wire this to `pull_request_target` with a checkout of the PR head; that would run an untrusted PR with your secrets in reach. The provided workflow uses `pull_request` and skips fork PRs (GitHub withholds secrets from them anyway).
- PR title/body are passed through environment variables, never interpolated into shell code, and the model is told the diff and reference context (project docs, code at usage sites, callee bodies, and the file slice used by the disproof pass) are untrusted data. A determined prompt injection can still skew a review, so treat output as advice.
- Pin the action to a release tag or commit SHA in your workflow.
- Keep `.env` out of git (it's in `.gitignore`).

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `LLM_API_KEY is not set` | Secret missing, or the PR is from a fork (secrets aren't available) |
| `LLM_MODEL is not set` | Add the `LLM_MODEL` repository variable |
| `HTTP 404` / `model not found` | Wrong model name or `LLM_BASE_URL` |
| `HTTP 400` mentioning `temperature` | gpt-5, gpt-6, and o-series models omit it from the start. Any other model is retried once without it, and later calls in that review omit it too |
| `HTTP 429` repeatedly | Lower `workers`, or raise your provider's rate limit |
| `Review failed for this part` in the review body or fallback issue comment | That batch errored after retries; the files are named in the message |
| Context-length errors | Lower `batch-chars` |
| `git diff failed` in the action log | Shallow checkout; use `fetch-depth: 0` |
| Run ends with "Pull request is a draft" and posts nothing | `skip-drafts` is `true` (default); mark the PR ready for review, or set `skip-drafts: false` |
| PR marked ready for review but no review runs | The workflow's trigger `types` lack `ready_for_review` |
