# FixBrief AI

[![CI](https://github.com/kadraman/fixbrief-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/kadraman/fixbrief-ai/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

AI-powered pull request review for GitHub — review the findings yourself, or hand the **fix brief** to an AI coding assistant to apply the fixes:

- **Large PRs:** the diff is split per file (per hunk for huge files), reviewed in batches, then merged into one review. Skipped files and failed batches are listed, never silently dropped.
- **Cumulative summary in the review body (Copilot-style):** each review's body carries the overview — every unresolved thread sorted by severity, what resolved since the last review, and the fix-brief link — with inline threads attached. Reviews are append-only, so earlier rounds remain as history; quiet synchronize runs leave the earlier review unchanged. Findings that can't be attached to a thread share one editable checklist comment linked from the review body.
- **Structured findings:** the model returns canonical findings with allowlistable categories, rendered as an overview, inline comments, and suggestions.
- **Any provider:** two protocols cover nearly everything: `openai` (OpenAI-compatible) and `anthropic`.
- **Fix brief:** creates a `fix-brief.md` listing each actionable finding with file, problem, suggested fix, and a "done when" check, plus rules telling the assistant to verify findings before changing anything. See [Using the fix brief](docs/fix-brief.md).
- **TypeScript runtime:** the pipeline runs on Node.js 22.6+ with no third-party packages and no build step.

Full behavior and configuration reference: [docs/usage.md](docs/usage.md).

## Quickstart

1. In the repo you want reviewed, add **Settings → Secrets and variables → Actions**: a secret `LLM_API_KEY` (your provider's API key) and a variable `LLM_MODEL` (model name; recommended `gpt-6.1-terra`). Optional variables: `LLM_PROVIDER` (`openai` by default, or `anthropic`) and `LLM_BASE_URL` (leave unset for OpenAI; set for DeepSeek/OpenRouter/etc.).
2. Copy [examples/fixbrief-ai.yml](examples/fixbrief-ai.yml) to `.github/workflows/fixbrief-ai.yml`. The essentials:

```yaml
name: FixBrief AI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    # Secrets aren't available to PRs from forks, so only review same-repo PRs.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # full history: large diffs aren't limited by GitHub's API,
                           # and synchronize can resolve github.event.before
      - uses: kadraman/fixbrief-ai@v1
        with:
          api-key: ${{ secrets.LLM_API_KEY }}
          model: ${{ vars.LLM_MODEL }}
```

The [full setup guide](docs/usage.md) explains `fetch-depth: 0`, the fork guard, and provider examples; forks of this action should replace `kadraman/fixbrief-ai@v1` with their own reference. Draft pull requests are skipped by default (Copilot-style, the `skip-drafts` input); `ready_for_review` in the trigger types makes the review run once a PR is marked ready for review — set `skip-drafts: false` to review drafts too.

## Inputs

Required: `api-key` (provider API key) and `model` (model name). Everything else is optional. Full reference: [Action inputs](docs/usage.md#action-inputs) and [action.yml](action.yml). Outputs: `review-path`, `fix-brief-path`, `fix-brief-url`.

No workflow needed either: the [local driver](docs/usage.md) reviews an existing PR from your machine.

## Security

The diff is sent to your LLM provider, and untrusted PR code must never run with your secrets in reach — the workflow uses `pull_request` (not `pull_request_target`) and skips fork PRs. Pin the action to a release tag or commit SHA. Read the [security notes](docs/usage.md#security-notes) before enabling this on private repositories.

## Documentation

- [User guide](docs/usage.md) — local driver, every input, provider examples, categories, fix brief, large diffs, posting behavior, security notes, troubleshooting
- [Fix brief guide](docs/fix-brief.md) — using `fix-brief.md` end to end: gates, download, assistant hand-off, report-back, troubleshooting (sample: [examples/fix-brief.md](examples/fix-brief.md))
- [Docs index](docs/README.md) — every document and its audience
- [Architecture](docs/architecture.md) — pipeline and repository layout for contributors
- [Example workflow](examples/fixbrief-ai.yml)
- [AGENTS.md](AGENTS.md) — repository policy for agents and contributors
- [Contributing](CONTRIBUTING.md) — development setup, tests, and pull request process
- [Security](SECURITY.md) — vulnerability reporting and security model
- [Changelog](CHANGELOG.md) — notable changes by release

## License

[Apache License 2.0](LICENSE).
