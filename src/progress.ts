/** GitHub PR comment progress reporting. Failures are deliberately non-fatal. */

import { checklistSectionOf } from "./findings.ts";

export const PROGRESS_MARKER = "<!-- fixbrief-ai-progress -->";

export function progressBody(input: {
  state: "running" | "complete" | "failed";
  message: string;
  runUrl?: string;
  /** The comment's checklist section, kept in the body so progress updates do not drop it. */
  checklist?: string;
}): string {
  const heading = input.state === "running"
    ? "## FixBrief AI review in progress"
    : input.state === "complete"
      ? "## FixBrief AI review complete"
      : "## FixBrief AI review failed";
  const link = input.runUrl ? `\n\n[View workflow run](${input.runUrl})` : "";
  const checklist = input.checklist?.trim() ? `\n\n${input.checklist.trim()}` : "";
  return `${PROGRESS_MARKER}\n${heading}\n\n${input.message}${link}${checklist}\n`;
}

type ProgressOptions = {
  id?: string;
  repo?: string;
  pr?: string;
  token?: string;
  apiUrl?: string;
  runUrl?: string;
  totalBatches: number;
  runs: number;
};

/** Serializes PATCH requests so parallel workers cannot overwrite one another. */
export class ProgressReporter {
  private readonly options: ProgressOptions;
  private chain: Promise<void> = Promise.resolve();
  private completed = 0;

  constructor(options: ProgressOptions) {
    this.options = options;
  }

  /**
   * The comment's current checklist section, or null when the comment could not
   * be read. Re-read before every patch, so edits made while the review runs
   * (a user ticking an item, an agent adding a note) are preserved instead of
   * overwritten with a stale snapshot.
   */
  private async currentChecklist(): Promise<string | null> {
    const { id, repo, pr, token, apiUrl } = this.options;
    if (!id || !repo || !pr || !token) return "";
    try {
      const response = await fetch(
        `${apiUrl ?? "https://api.github.com"}/repos/${repo}/issues/comments/${id}`,
        {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "x-github-api-version": "2022-11-28",
          },
        },
      );
      if (!response.ok) return null;
      const row = await response.json() as { body?: string };
      return checklistSectionOf(row.body);
    } catch {
      return null;
    }
  }

  update(message: string, state: "running" | "complete" | "failed" = "running"): void {
    const { id, repo, pr, token } = this.options;
    if (!id || !repo || !pr || !token) return;
    this.chain = this.chain.then(async () => {
      const checklist = await this.currentChecklist();
      if (checklist === null) {
        // The comment's content cannot be preserved, so leave it untouched.
        console.warn("Progress comment update skipped: the comment could not be read, so its checklist is kept.");
        return;
      }
      const body = progressBody({
        state,
        message,
        runUrl: this.options.runUrl,
        checklist,
      });
      try {
        const response = await fetch(
          `${this.options.apiUrl ?? "https://api.github.com"}/repos/${repo}/issues/comments/${id}`,
          {
            method: "PATCH",
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "x-github-api-version": "2022-11-28",
            },
            body: JSON.stringify({ body }),
          },
        );
        if (!response.ok) console.warn(`Progress comment update failed (HTTP ${response.status}).`);
      } catch (error) {
        console.warn(`Progress comment update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  batchComplete(run: number): void {
    this.completed++;
    this.update(
      `Completed ${this.completed} of ${this.options.totalBatches * this.options.runs} review batches `
      + `(consistency run ${run}/${this.options.runs}). The final review will be posted when analysis finishes.`,
    );
  }

  async flush(): Promise<void> {
    await this.chain;
  }
}
