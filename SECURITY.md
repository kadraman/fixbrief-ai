# Security policy

## Reporting a vulnerability

Report security vulnerabilities privately, not in public issues: use GitHub private vulnerability reporting on this repository (Security → Advisories → Report a vulnerability) so maintainers can investigate and coordinate a fix before disclosure.

## Supported versions

The latest release on the `v1` line (currently v1.3.0) receives security fixes. Pin the action in your workflow to a release tag or commit SHA.

## Security model

- The action sends the PR diff and a bounded reference context from the checkout to the LLM provider you configure. Check that this is acceptable for private code.
- Never wire the action to `pull_request_target` with a checkout of the PR head — that runs untrusted code with your secrets in reach. The supplied workflow uses `pull_request` and skips fork PRs.
- `LLM_API_KEY` must be an Actions secret. The default `github-token` needs `pull-requests: write`. PR title and body reach the engine through environment variables, never shell interpolation.
- The model is told the diff and reference context are untrusted data, but a determined prompt injection can still skew a review — treat output as advice.
- Checkout reads that follow a symlink outside the repository are rejected.
- Usage and optional cost accounting add no outbound telemetry. Pricing configuration is read locally, and usage/cost metadata excludes prompts, diffs, credentials, reference context, and finding bodies; the containing `findings.json` still includes code excerpts and follows the debug-artifact setting.
- Action pricing files should be inline JSON or outside the checked-out PR workspace (for example under `${{ runner.temp }}`); a repo-relative file can be modified by the PR under review and change the advisory estimate.
- `debug-artifacts: true` uploads files containing code excerpts; leave it off unless you need them. Keep `.env` out of git (it is in `.gitignore`).

User-facing security notes: [docs/usage.md](docs/usage.md#security-notes).
