# FixBrief AI

AI-powered pull request review for GitHub that works with **any model** (OpenAI, Claude, DeepSeek, OpenRouter, Ollama, anything OpenAI-compatible), **splits large PRs into reviewable batches**, and writes a **fix brief**: a markdown prompt you can hand to an AI coding assistant to apply the fixes.

- **Large PRs:** the diff is split per file (and per hunk for huge files), reviewed in batches, then merged into one review. Skipped files and failed batches are summarised with a collapsible file list in the review body or fallback issue comment, never silently dropped.
- **Cumulative summary in the review body (Copilot-style):** in the normal path, each non-quiet round submits one review whose body carries the overview — the PR summary, a Copilot-style list of every unresolved FixBrief thread (sorted **Critical → High → Medium → Low → Info → unknown legacy**, then **ascending comment ID**, with a `new` label on findings from the latest run, and a link to its thread), what resolved since the last review, the run footer, and the fix-brief link — with its inline threads attached, the way GitHub Copilot keeps its walkthrough in the review body. The supplied Action and local driver create no progress or separate summary comment by default; issue comments are used for the linked checklist and fallbacks. Each published review is new (reviews cannot be edited), so earlier reviews remain as history. Findings that could not be attached to a thread share one editable checklist comment, linked from the review body, which the fix brief updates in place. That standalone comment is canonical whenever one exists; embedded copies in unified review or fallback bodies never outrank an existing standalone; when none exists, the selected unified snapshot is the migration input. Quiet synchronize runs leave the earlier immutable review unchanged, so rendering-only changes appear in the next non-quiet review.
- **Structured findings:** the model returns canonical Findings (with categories you can allowlist), which FixBrief AI renders into Copilot-style overview, inline comments and suggestions.
- **Any provider:** two protocols cover nearly everything: `openai` (OpenAI-compatible) and `anthropic`.
- **Fix brief:** creates a `fix-brief.md` that lists each actionable finding with file, problem, suggested fix and a "done when" check, plus rules that tell the assistant to verify each finding before changing anything.
- **TypeScript runtime:** the review pipeline, canonical Finding model, renderers, and posting orchestration run on Node.js 22.6+ without third-party packages.

**Legacy progress opt-in:** the supplied Action and local driver do not set `FIXBRIEF_PROGRESS_COMMENT_ID` or `FIXBRIEF_PROGRESS_COMMENT_FILE` by default. With the required repo/PR/token context, direct-engine, local-driver, and custom-workflow runs honor those variables when present in the environment or a local `.env`: set the ID variable, or point the FILE variable at an existing file containing that ID, to update a progress issue comment through `src/progress.ts`. The `fixbrief-ai-progress` marker remains recognized when reading older PRs.

## What's included

```
action.yml                 composite GitHub Action
src/                       TypeScript library, engine, and posting orchestration
  fixbrief-ai.ts           review engine (also runs standalone)
  findings.ts              canonical Finding types and GitHub renderer
  confidence.ts            evidence checks and confidence scoring
  context.ts               per-batch reference context (overview, guidance, usages, callee bodies)
  refute.ts                disproof pass over findings that would otherwise be published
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
test/                      unit tests (one file per module)
  e2e/                     process-level engine and context tests
examples/fixbrief-ai.yml   workflow that uses the action
.env.example               config template for local runs
```

---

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
2. Copy `examples/fixbrief-ai.yml` to `.github/workflows/fixbrief-ai.yml` and replace `kadraman/fixbrief-ai@v1` with your action reference.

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

Engine-only environment variables (optional, for local runs or advanced tuning): `CONTEXT_CALLERS` (usages shown per changed symbol, default `3`), `CONTEXT_SYMBOLS` (symbols looked up per batch, default `12`), `CONTEXT_DOC_CHARS` (cap for the project-guidance excerpt, default `3000`). The action inputs above map to `CONTEXT_DEFINITIONS`, `DEFINITION_LINES`, `REFUTE`, `LLM_REFUTE_MODEL`, `LLM_REFUTE_PROVIDER`, and `LLM_REFUTE_BASE_URL`.

Outputs: `review-path`, `fix-brief-path`, `fix-brief-url`.

---

## Finding categories

Every finding has one category. You can limit which ones FixBrief AI keeps with the `categories` input (or `CATEGORIES` / `--categories`):

| Category | Meaning |
|---|---|
| `security` | Exploitable or clearly unsafe behaviour |
| `compliance` | Diff violates a named security/policy standard or a hard project/org must-rule (OWASP-class controls, license/privacy handling, forbidden CI patterns). **Not** style guides |
| `quality` | Concrete correctness / robustness bugs that are not primarily security or policy |
| `maintainability` | Structural problems with a real failure mode (not “might confuse” taste) |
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
5. Each response is parsed into the canonical Finding schema. Confidence is computed in code from the model's high/medium/low level plus checked evidence (and agreement across consistency runs). By default the review runs twice (`consistency-runs: 2`); findings are clustered across runs and agreement adjusts the score (±0.10). Critical/high findings at or above `minimum-confidence` publish even as one-offs. Before anything is posted, one disproof call (`refute`, default on) sees each finding that would be inlined or written into the fix brief, together with a window of the checked-out file and any callee body. A finding is dropped only when that call returns `keep: false` with a reason; a bad reply or a request error leaves it in place. Dropped findings stay in `findings.json` with that reason (and in the calibration sheet) and are left out of the review and the fix brief. Those that remain and belong in the fix brief are posted as review threads: a line comment when the line is on **GitHub's PR diff** (the anchor diff), or a file comment when the file is in the diff but the line is not. Critical/high findings must clear `minimum-confidence`. Medium findings clear a separate floor (≥ `0.75`, env `FIX_BRIEF_MEDIUM_CONFIDENCE`) and are threads too, not a separate overview section. A finding whose file is not in the diff, and any finding over `max-inline-comments`, is listed in the overview (“Could not place on a changed file” / “Over the inline cap”) and collected into one editable checklist comment. Low/info and weaker medium findings stay in the workflow job summary only (or in `findings.json` when `debug-artifacts` is on). An empty-gate overview notes how many scored findings stayed below the gate and points at the job summary. The fix brief includes that same set: critical/high at or above `minimum-confidence`, plus multi-run medium findings scored ≥ `0.75`. Low/info and one-off medium findings stay out of the brief. A later run does not open a second thread when an unresolved thread already carries the same file and title; on a synchronize push with nothing new, no new review is posted. The prompt asks the model to skip style, typing, and docs nits so fewer low-value findings are emitted. Set `refute-model` to run only this pass on a stronger model.

### What gets posted, and when

- **Opened / reopened:** FixBrief AI reviews the full PR diff (`origin/<base>...<PR head SHA>`) and posts a gated PR review; zero-thread rounds receive a full body-only review with an explicit empty-gate overview. Diffs use the PR head commit, not the synthetic merge `HEAD` that `actions/checkout` lands on for `pull_request` events. The findings are inline threads on the review, and the review's body carries the whole overview — the PR overview, the coverage line and per-file summary, the run footer, the open/resolved findings list, and the fix-brief link — Copilot-style, with no separate summary comment in this path. Findings that could not be attached to a thread are listed in one editable checklist comment, linked from the review body.
- **Synchronize (new commits):** it reviews only the new commits (`before...<PR head SHA>`) when that prior SHA is still an ancestor of the new head. Force-push, rebase, or a missing previous head falls back to the full PR diff. The model sees `diff-context-lines` of context; review threads are anchored to GitHub's own PR diff. If every finding already has an unresolved thread and the checklist does not gain items, **no new review is posted**, so the earlier review stays in place. When a new review is posted, its body's Open findings section lists every unresolved FixBrief thread on the PR (earlier runs' included), sorted **Critical → High → Medium → Low → Info → unknown legacy**, then **ascending comment ID**. Checklist-only and resolved sections are not reordered, and an incremental push never shrinks the summary to the last push alone. Each published review is new (reviews cannot be edited), and earlier reviews remain as history. Because quiet runs do not publish, rendering- or ordering-only changes do not rewrite an earlier review; they appear in the next non-quiet review.
- The review footer names the range (`Reviewed changes since <sha>` vs the full PR) so a partial review is obvious.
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
