/** GitHub PR comment progress reporting. Failures are deliberately non-fatal. */

export const PROGRESS_MARKER = "<!-- fixbrief-ai-progress -->";

export function progressBody(input: {
  state: "running" | "complete" | "failed";
  message: string;
  runUrl?: string;
}): string {
  const heading = input.state === "running"
    ? "## FixBrief AI review in progress"
    : input.state === "complete"
      ? "## FixBrief AI review complete"
      : "## FixBrief AI review failed";
  const link = input.runUrl ? `\n\n[View workflow run](${input.runUrl})` : "";
  return `${PROGRESS_MARKER}\n${heading}\n\n${input.message}${link}\n`;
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

  update(message: string, state: "running" | "complete" | "failed" = "running"): void {
    const { id, repo, pr, token } = this.options;
    if (!id || !repo || !pr || !token) return;
    const body = progressBody({ state, message, runUrl: this.options.runUrl });
    this.chain = this.chain.then(async () => {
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
