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

## Development process and releasing

### Branching and pull requests

- `main` is the integration and release branch; land changes through pull requests so CI and the dogfood review run on every change.
- Branch from `main` with a short, descriptive kebab-case name (for example `docs/restructure`, `refactor/ts-scripts`).
- Fill in `PULL_REQUEST_TEMPLATE.md` and adjudicate the dogfood review threads before merging: reply on each thread, and resolve threads in the GitHub UI once handled (see #19 for possible future automation).

### Main as the release baseline

Releases are cut from `main`. Version tags follow `vMAJOR.MINOR.PATCH` on the v1 line, and the floating `v1` major tag always points at the latest release commit on `main` — it is what the README example (`kadraman/fixbrief-ai@v1`) follows, so it must move with every release.

### Release preparation

Release preparation is guarded by `scripts/release.ts`; tag moves and GitHub Release publishing remain manual while #32 is implemented incrementally.

1. Land the feature on `main` via a pull request with CI green. Add maintainer-written notes under `CHANGELOG.md`'s `Unreleased` heading and use `Unreleased (post-vX.Y.Z)` for any new decision in `docs/decisions.md`.
2. Start from a clean local `main`, fetch and review `origin/main`, and record its full commit SHA. Rehearse the release without changing files or refs:

   ```bash
   npm run release -- prepare --version X.Y.Z --base-sha FULL_MAIN_SHA --dry-run
   ```

   Dry-run validates the local and remote base SHA, clean `main`, green `ci.yml` push run, unused release branch/tag/GitHub Release, floating `v1`, and consistency across `package.json`, `CHANGELOG.md`, `SECURITY.md`, and `docs/decisions.md`. It prints every planned write but does not edit files, run the release tests, create branches or commits, push, or call a mutating GitHub endpoint.
3. Run the same command without `--dry-run`. The helper creates `release/vX-Y-Z` with `git switch --no-track`, updates the version documents, verifies the engine version and `npm test`, rejects unexpected diff files, and commits the release. It rechecks remote `main`, the target tag/release, and floating `v1` before pushing only `refs/heads/release/vX-Y-Z:refs/heads/release/vX-Y-Z`; it never pushes `main` and does not set an upstream. It then opens a regular PR against `main` so CI and dogfood review run.
4. Review the changelog content and complete PR diff, adjudicate review threads, and merge only after CI is green. The date defaults to the UTC preparation date; pass `--date YYYY-MM-DD` to override it. If the PR merges on a different date, correct the changelog and decision dates before tagging because release dates are the tagged commit dates.

Failures before the push leave the local release branch and edits available for inspection; the helper never resets them automatically. If PR creation fails after the branch push, the remote release branch remains and a rerun will refuse to overwrite it; create the PR manually after inspecting that branch. The helper has no tag-creation, tag-move, or release-publish command.

### Manual publish checklist

After the release PR merges and `main` CI is green:

1. Verify a clean `main` at the intended merge commit, `npm test`, and `node --experimental-strip-types src/fixbrief-ai.ts --version` reporting the released version.
2. Verify the version/date entries in `package.json`, `CHANGELOG.md`, `SECURITY.md`, and `docs/decisions.md`, and confirm that the version tag and GitHub Release do not already exist.
3. Create an annotated `vX.Y.Z` tag on that reviewed `main` commit and push it.
4. Move the floating `v1` tag to the same commit with a leased force-update so `@v1` users receive the release without overwriting an unexpected tag move.
5. Create the GitHub Release from the changelog notes, then verify that the peeled `vX.Y.Z` and `v1` targets and the release's `targetCommitish` all identify the intended commit.

## Security

See [SECURITY.md](SECURITY.md) for the security model and how to report vulnerabilities.
