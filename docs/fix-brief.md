# Using the fix brief

The **fix brief** (`fix-brief.md`) is FixBrief AI's handoff document: a markdown file that lists each actionable finding from a review and tells an AI coding assistant exactly how to fix it and how to report back on the pull request. This guide covers the whole workflow — what goes into the brief, where to get it, how to hand it to an assistant, and what to do when something goes wrong.

See [examples/fix-brief.md](../examples/fix-brief.md) for an annotated sample of a generated brief.

## What goes into the brief

A finding is written into the brief only when it clears the publishing gates:

- **Critical and high** findings at or above `minimum-confidence` (default `0.85`).
- **Medium** findings scored ≥ `0.75` (env `FIX_BRIEF_MEDIUM_CONFIDENCE`) that appeared in multiple consistency runs. One-off medium findings stay out.
- **Low and info** findings never enter the brief; they stay in the workflow job summary.
- Findings dropped by the disproof (`refute`) pass are excluded, with the reason preserved in `findings.json`.

Each finding appears as a numbered section with its severity, file, the problem, a suggested fix, and a "done when" check. The brief's header names the PR, the branch to work on, the model that generated it, and the run's token usage (plus estimated cost when pricing is configured).

The brief is produced when the `fix-brief` input is `true` (the default). Disable it with `fix-brief: false`, `FIX_BRIEF=false`, or `--no-fix-brief`. When nothing qualifies, no brief is generated at all.

## Where to get it

| How you ran the review | Where the brief lands | Caveat |
|---|---|---|
| GitHub Action | Uploaded as a workflow artifact (14-day retention), linked from the review body | Download it before the artifact expires |
| Local driver with `--post` | Uploaded as a **secret gist**, linked from the review body | A gist URL is not access-controlled: anyone who has the URL can read the brief, even after repository access is revoked. For private repositories, prefer the artifact or a local run |
| Local driver without `--post` | `./fixbrief-ai-out/pr-<number>/fix-brief.md` | Stays on your machine; nothing is uploaded |

The Action also exposes `fix-brief-path` and `fix-brief-url` outputs if you wire your own workflow.

## Give it to your assistant

1. **Read the brief first.** The findings come from an LLM reading diffs in batches, so they can be wrong. You are the gatekeeper, not the assistant.
2. **Download the brief** (artifact or gist) and **check out the PR branch** — the brief names it in its header.
3. **Hand the file to your assistant.** For example, with Claude Code:

   ```bash
   claude -p "$(cat fix-brief.md)"
   ```

   Or paste/attach the file in Copilot, Cursor, or a chat session.

## What the assistant is told to do

The brief opens with instructions that tell the assistant to:

1. Work on the PR branch named in the header.
2. **Verify each finding is real** before changing anything — skip and explain any finding that is not real or cannot be confirmed.
3. Make the **smallest change** that fixes each verified problem — no refactoring, reformatting, or unrelated edits.
4. Run the project's existing tests and linters afterward and fix anything it broke.
5. **Report back on every finding** — what it changed or why it skipped it — using only the commands in the brief's **Report back** section, and never open any other pull request comment or stop at a chat-only summary.

## What you stay responsible for

- Reading the brief before running it (see above).
- Reviewing the assistant's changes like any other pull request — the brief's instructions reduce risk, they don't eliminate it.
- Adjudicating the report-back replies on the PR: each one says what was fixed or why a finding was skipped.

## How report-back works

The brief ends with a **Report back** section containing one ready-to-run `gh` command per finding:

- **Findings with a review thread** get a command that replies on that thread. The command checks for its unique `fixbrief-ai-report:` marker first, so it does nothing if the reply was already posted — but run each command at most once anyway, and replace the `<what you fixed, or why you skipped this finding>` placeholder with real text.
- **Findings without a thread** (file not in the diff, or over the `max-inline-comments` cap) share **one editable checklist comment**. The command updates that comment in place, merging your edits rather than overwriting them.
- The commands need the [GitHub CLI](https://cli.github.com) authenticated (`gh auth login`) with access to the repository; they exit with an error rather than posting blind when a lookup fails.

**Checklist authority:** a standalone `fixbrief-ai-checklist` comment is canonical whenever one exists — embedded copies inside review or fallback bodies never outrank it, and direct edits to them are non-authoritative in that case. See [Checklist authority and migration](usage.md#checklist-authority-and-migration) in the user guide for the full ordering rules, and [docs/protocol-markers.md](protocol-markers.md) for the marker formats.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| No `fix-brief.md` was produced | Nothing cleared the confidence gates, or the brief is disabled (`fix-brief: false`, `FIX_BRIEF=false`, `--no-fix-brief`). Check the workflow job summary or `findings.json` (with `debug-artifacts: true`) for what was scored |
| The artifact link returns 404 | The 14-day artifact retention expired. Re-run the review, or use the local driver to regenerate the brief |
| The gist is still reachable after access was revoked | Secret gist URLs are not access-controlled. For private repositories, prefer the workflow artifact or a local run, and treat any already-shared gist URL as public |
| Report-back commands fail with an error | `gh` is not authenticated (`gh auth login`) or lacks access to the repository. The commands exit 1 instead of posting when they cannot verify state |
| The assistant only summarized in chat | It was explicitly told not to. Point it at the **Report back** section at the end of the brief and have it run those commands |
| Report-back landed on the wrong comment | Checklist authority rules apply: the standalone checklist comment is canonical. See the link above |
| The brief's findings look wrong | They come from an LLM and may be incorrect — verify each one yourself, skip the bad ones, and note the skip in your report-back reply so the review thread records it |
