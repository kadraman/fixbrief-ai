# Contributing

Thanks for considering a contribution to FixBrief AI. Repository policy for agents and contributors lives in [AGENTS.md](AGENTS.md) — read it before making changes.

## Development setup

- Node.js 22.6+ (see `engines` in [package.json](package.json)). TypeScript runs directly via `--experimental-strip-types`: no build step, no lint step, no third-party dependencies.
- Run the suite with `npm test` (Node's test runner over `test/**/*.test.ts`). CI (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`: it verifies the engine loads and then runs `npm test`.
- For local end-to-end runs, copy `.env.example` to `.env`, fill in `LLM_API_KEY`, and use the local driver: `npm run review-pr -- <args>` (see the [user guide](docs/usage.md)). `--dry-run` splits the diff without calling any LLM, so no key is needed for a first check. `npm run review` runs the engine directly on a diff.

## Where things live

- [docs/README.md](docs/README.md) — documentation index by audience.
- [docs/architecture.md](docs/architecture.md) — pipeline and repository layout.
- [docs/usage.md](docs/usage.md) — user-facing behavior; treat it as the contract users rely on.
- [docs/posting-surfaces.md](docs/posting-surfaces.md) — posting flow implementation details.
- [docs/protocol-markers.md](docs/protocol-markers.md) — markers, dedupe, progress, checklist selection.

## Making changes

- A behavioral change applies to every surface that shares it — the Action and the local driver — in the same change (see [AGENTS.md](AGENTS.md) and [docs/posting-surfaces.md](docs/posting-surfaces.md)).
- If your change alters what users see or configure, update [docs/usage.md](docs/usage.md) in the same pull request.
- Verification: `npm test`; after editing `scripts/compute-diffs.sh`, check it with `bash -n`; after editing `action.yml`, parse it as YAML.
- This repository dogfoods the action: its own pull requests are reviewed by `.github/workflows/fixbrief-ai.yml`.

## Pull requests

- Fill in the pull request template: summary, type of change, and a test plan (`npm test` plus a manual check — for example a dry-run on a sample diff, an Action run on a draft PR, or a provider smoke test).
- Keep pull requests focused; call out breaking changes and migration notes in the template.
- Commit authorship follows [AGENTS.md](AGENTS.md).

## Security

See [SECURITY.md](SECURITY.md) for the security model and how to report vulnerabilities.
