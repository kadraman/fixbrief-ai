# Posting surfaces stay in sync

Implementation details for the posting flow, referenced from `AGENTS.md`. Read this before changing posting behavior.

- The posting flow is implemented in `action.yml` and the shared TypeScript modules it calls — including `src/post-review.ts`, `src/post-plan.ts`, `src/thread-dedupe.ts`, `src/post-flow.ts`, `src/github-threads.ts`, `src/progress.ts`, `src/attach-replies.ts`, `src/action-steps.ts`, `src/shell.ts`, and `src/findings.ts` — plus the local driver `scripts/review-pr.ts`, which imports the same modules. A behavioral change applies to every surface that shares the behavior; update them all in the same change.
- After fix-brief generation, the engine appends one `formatUsageFooter()` line to the existing footer shared by `review.md`, `review-payload.json`, and `GITHUB_STEP_SUMMARY`; Action and local posting surfaces consume that same footer rather than calculating usage separately. Large footer values are rounded and marked approximate, while `findings.json` retains exact totals and input breakdowns. Empty-diff and total-failure paths record usage in `findings.json` but do not synthesize a normal review footer.
- Shared posting modules emit GitHub `::warning::` annotations (plain text in local runs); the local driver prints plain `warning:` messages.
- `scripts/compute-diffs.sh` is the only remaining shell script; every other entry point runs on Node 22.6+ via `--experimental-strip-types`.
- The cumulative Open Findings unresolved-thread/posted-comment list in newly published overview bodies is ordered critical → high → medium → low → info → unknown legacy, then ascending comment ID. Checklist-only and resolved sections are not reordered.
- Submitted review bodies are immutable: never PATCH them; create a new review and use the previous body as history. Quiet synchronize runs leave the earlier review unchanged, so rendering- or ordering-only changes appear in the next non-quiet review.
