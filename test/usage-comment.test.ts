import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE_MARKER } from "../src/findings.ts";
import {
  findUsageComment, postUsageComment, usageCommentEnabled, usageCommentRunId,
  USAGE_RUN_MARKER_PREFIX, type GhRunner,
} from "../src/usage-comment.ts";
import { UsageCollector } from "../src/usage.ts";
import type { RunResult } from "../src/shell.ts";

function withOutDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "usage-comment-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function writeFindings(dir: string, overrides: Record<string, unknown> = {}): void {
  const collector = new UsageCollector();
  collector.record(
    { collector, id: "1:batch:depth0:review", kind: "review", run: 1, batch: "1/1:a.py", depth: 0 },
    { provider: "openai", model: "gpt-test", attempt: 1, status: "ok", httpStatus: 200,
      usage: { inputTokens: 4000, outputTokens: 600, totalTokens: 4600 } },
  );
  writeFileSync(join(dir, "findings.json"), JSON.stringify({
    provider: "openai",
    model: "gpt-test",
    reviewScope: "Reviewed changes since abc1234 (incremental push), not the full pull request.",
    usage: collector.snapshot(),
    ...overrides,
  }));
}

function ok(stdout = "{}"): RunResult {
  return { status: 0, stdout, stderr: "" };
}

function fail(stderr = "forced"): RunResult {
  return { status: 1, stdout: "", stderr };
}

/** Build a mock gh that records calls and routes them through the handler. */
function mockGh(handler: (args: string[]) => RunResult): { gh: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const gh: GhRunner = (args) => {
    calls.push(args);
    return handler(args);
  };
  return { gh, calls };
}

function isScan(args: string[]): boolean {
  return args[1] === "--paginate";
}
function isPatch(args: string[]): boolean {
  return args[2] === "PATCH";
}
function isPost(args: string[]): boolean {
  return args[2] === "POST";
}
function bodyOf(args: string[]): string {
  const bodyArg = args.find((a) => a.startsWith("body="));
  return bodyArg ? bodyArg.slice(5) : "";
}

function withRunId(runId: string | undefined, run: () => void): void {
  const original = process.env.GITHUB_RUN_ID;
  try {
    if (runId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = runId;
    run();
  } finally {
    if (original === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = original;
  }
}

test("findUsageComment returns the highest-id comment carrying the marker", () => {
  const rows = [
    { id: 1, body: "no marker here" },
    { id: 5, body: `${USAGE_MARKER}\nold body` },
    { id: 3, body: `${USAGE_MARKER}\nolder body` },
    { id: 9, body: "also no marker" },
  ];
  const found = findUsageComment(rows);
  assert.deepEqual(found, { id: 5, body: `${USAGE_MARKER}\nold body` });
});

test("findUsageComment returns null when no comment carries the marker", () => {
  assert.equal(findUsageComment([{ id: 1, body: "plain" }]), null);
  assert.equal(findUsageComment([]), null);
});

test("usageCommentRunId extracts the embedded run id", () => {
  assert.equal(usageCommentRunId(`${USAGE_MARKER}\n${USAGE_RUN_MARKER_PREFIX} 12345 -->\nbody`), 12345);
  assert.equal(usageCommentRunId(`${USAGE_MARKER}\nno run marker`), null);
  assert.equal(usageCommentRunId(""), null);
});

test("usageCommentEnabled reads USAGE_COMMENT env", () => {
  const original = process.env.USAGE_COMMENT;
  try {
    delete process.env.USAGE_COMMENT;
    assert.equal(usageCommentEnabled(), false);
    process.env.USAGE_COMMENT = "false";
    assert.equal(usageCommentEnabled(), false);
    process.env.USAGE_COMMENT = "true";
    assert.equal(usageCommentEnabled(), true);
  } finally {
    if (original === undefined) delete process.env.USAGE_COMMENT;
    else process.env.USAGE_COMMENT = original;
  }
});

test("postUsageComment creates a new comment when the scan finds none", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    let postedBody = "";
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok("[]");
      if (isPost(args)) { postedBody = bodyOf(args); return ok("12345\n"); }
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, true);
    assert.equal(calls.length, 2);
    assert.ok(isScan(calls[0]));
    assert.ok(isPost(calls[1]));
    assert.ok(postedBody.startsWith(USAGE_MARKER));
    assert.match(postedBody, /No additional findings in this push\./);
    assert.match(postedBody, /~4\.6k tokens/);
    assert.match(postedBody, /openai/);
    assert.match(postedBody, /gpt-test/);
    assert.match(postedBody, /incremental push/);
  });
});

test("postUsageComment body uses real newlines, never literal backslash-n text", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    let postedBody = "";
    const { gh } = mockGh((args) => {
      if (isScan(args)) return ok("[]");
      if (isPost(args)) { postedBody = bodyOf(args); return ok("1\n"); }
      return ok();
    });

    // Pin the environment: inside Actions GITHUB_RUN_ID adds a run-marker line.
    withRunId(undefined, () => {
      postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    });
    assert.ok(postedBody.includes("\n"), "body contains real line breaks");
    assert.ok(!postedBody.includes("\\n"), "body contains no literal backslash-n text");
    const lines = postedBody.split("\n");
    assert.equal(lines[0], USAGE_MARKER);
    assert.equal(lines[1], "No additional findings in this push.");
  });
});

test("postUsageComment embeds the run marker only inside Actions", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const bodies: string[] = [];
    const { gh } = mockGh((args) => {
      if (isScan(args)) return ok("[]");
      if (isPost(args)) { bodies.push(bodyOf(args)); return ok("1\n"); }
      return ok();
    });

    withRunId("12345", () => {
      postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    });
    withRunId(undefined, () => {
      postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    });

    assert.equal(bodies.length, 2);
    assert.equal(usageCommentRunId(bodies[0]), 12345);
    assert.equal(usageCommentRunId(bodies[1]), null);
  });
});

test("postUsageComment PATCHes the existing comment found by the scan", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    let patchedBody = "";
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: `${USAGE_MARKER}\nprevious` }]));
      if (isPatch(args)) { patchedBody = bodyOf(args); return ok(); }
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, true);
    assert.equal(calls.length, 2);
    assert.ok(isPatch(calls[1]));
    assert.ok(calls[1][3].endsWith("/comments/42"));
    assert.ok(patchedBody.startsWith(USAGE_MARKER));
  });
});

test("postUsageComment skips publishing when the scan fails (no duplicate risk)", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return fail("HTTP 500: internal error");
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
    assert.equal(calls.length, 1, "no POST or PATCH after a failed scan");
    assert.ok(isScan(calls[0]));
  });
});

test("postUsageComment treats an unparseable scan as unknown state and skips", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok("not json at all");
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
    assert.equal(calls.length, 1, "no POST or PATCH after an unparseable scan");
  });
});

test("postUsageComment does not fall back to POST when PATCH fails", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: `${USAGE_MARKER}\nprevious` }]));
      if (isPatch(args)) return fail("HTTP 500: internal error");
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
    assert.equal(calls.length, 2, "scan + PATCH only; no duplicate-creating POST");
    assert.ok(isPatch(calls[1]));
  });
});

test("postUsageComment POSTs a fresh comment when the existing one was deleted (404)", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: `${USAGE_MARKER}\nprevious` }]));
      if (isPatch(args)) return fail("gh: HTTP 404: Not found");
      if (isPost(args)) return ok("99\n");
      return ok();
    });

    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, true);
    assert.equal(calls.length, 3);
    assert.ok(isScan(calls[0]));
    assert.ok(isPatch(calls[1]));
    assert.ok(isPost(calls[2]));
  });
});

test("postUsageComment leaves the comment unchanged when it belongs to a newer run", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const existingBody = `${USAGE_MARKER}\n${USAGE_RUN_MARKER_PREFIX} 200 -->\nnewer usage`;
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: existingBody }]));
      return ok();
    });

    withRunId("100", () => {
      const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
      assert.equal(okResult, true);
    });
    assert.equal(calls.length, 1, "scan only; an older run must not overwrite a newer one");
    assert.ok(isScan(calls[0]));
  });
});

test("postUsageComment updates when the existing comment belongs to an older run", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const existingBody = `${USAGE_MARKER}\n${USAGE_RUN_MARKER_PREFIX} 100 -->\nolder usage`;
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: existingBody }]));
      if (isPatch(args)) return ok();
      return ok();
    });

    withRunId("200", () => {
      const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
      assert.equal(okResult, true);
    });
    assert.equal(calls.length, 2);
    assert.ok(isPatch(calls[1]));
  });
});

test("postUsageComment updates when both runs share the same run id (re-run)", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const existingBody = `${USAGE_MARKER}\n${USAGE_RUN_MARKER_PREFIX} 100 -->\nsame run`;
    const { gh, calls } = mockGh((args) => {
      if (isScan(args)) return ok(JSON.stringify([{ id: 42, body: existingBody }]));
      if (isPatch(args)) return ok();
      return ok();
    });

    withRunId("100", () => {
      const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
      assert.equal(okResult, true);
    });
    assert.equal(calls.length, 2);
    assert.ok(isPatch(calls[1]));
  });
});

test("postUsageComment returns false when findings.json has no usage data", () => {
  withOutDir((dir) => {
    writeFileSync(join(dir, "findings.json"), JSON.stringify({ provider: "openai", model: "m" }));
    const { gh, calls } = mockGh(() => ok());
    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
    assert.equal(calls.length, 0);
  });
});

test("postUsageComment returns false when findings.json is missing", () => {
  withOutDir((dir) => {
    const { gh, calls } = mockGh(() => ok());
    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
    assert.equal(calls.length, 0);
  });
});

test("postUsageComment returns false when creation fails", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const { gh } = mockGh((args) => {
      if (isScan(args)) return ok("[]");
      return fail();
    });
    const okResult = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(okResult, false);
  });
});

test("postUsageComment does not leak prompts, diffs, or finding bodies", () => {
  withOutDir((dir) => {
    writeFindings(dir, {
      findings: [{ body: "secret finding body", evidence: { quote: "secret code" } }],
    });
    let postedBody = "";
    const { gh } = mockGh((args) => {
      if (isScan(args)) return ok("[]");
      if (isPost(args)) { postedBody = bodyOf(args); return ok("1\n"); }
      return ok();
    });

    postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.ok(!postedBody.includes("secret finding body"));
    assert.ok(!postedBody.includes("secret code"));
  });
});
