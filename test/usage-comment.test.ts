import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE_MARKER } from "../src/findings.ts";
import {
  findUsageComment, postUsageComment, usageCommentEnabled, type GhRunner,
} from "../src/usage-comment.ts";
import { UsageCollector } from "../src/usage.ts";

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

test("postUsageComment creates a new comment when none exists", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const calls: string[][] = [];
    let postedBody = "";
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[1] === "--paginate") {
        return { status: 0, stdout: "[]", stderr: "" };
      }
      if (args[2] === "POST") {
        const bodyArg = args.find((a) => a.startsWith("body="));
        postedBody = bodyArg ? bodyArg.slice(5) : "";
        return { status: 0, stdout: "12345\n", stderr: "" };
      }
      return { status: 0, stdout: "{}", stderr: "" };
    };

    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, true);
    assert.ok(postedBody.startsWith(USAGE_MARKER));
    assert.match(postedBody, /No additional findings in this push\./);
    assert.match(postedBody, /~4\.6k tokens/);
    assert.match(postedBody, /openai/);
    assert.match(postedBody, /gpt-test/);
    assert.match(postedBody, /incremental push/);
    assert.equal(readFileSync(join(dir, "usage-comment-id"), "utf8"), "12345\n");
    // First call scans for existing comments, second creates.
    assert.equal(calls.length, 2);
    assert.equal(calls[0][1], "--paginate");
    assert.equal(calls[1][2], "POST");
  });
});

test("postUsageComment updates the existing comment on later quiet runs", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    writeFileSync(join(dir, "usage-comment-id"), "42\n");
    const calls: string[][] = [];
    let patchedBody = "";
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[2] === "PATCH") {
        const bodyArg = args.find((a) => a.startsWith("body="));
        patchedBody = bodyArg ? bodyArg.slice(5) : "";
        return { status: 0, stdout: "{}", stderr: "" };
      }
      return { status: 0, stdout: "{}", stderr: "" };
    };

    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, true);
    assert.equal(calls.length, 1, "no scan needed when ID is persisted");
    assert.equal(calls[0][2], "PATCH");
    assert.ok(calls[0][3].endsWith("/comments/42"));
    assert.ok(patchedBody.startsWith(USAGE_MARKER));
  });
});

test("postUsageComment falls back to marker scan when no persisted ID", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const calls: string[][] = [];
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[1] === "--paginate") {
        return {
          status: 0,
          stdout: JSON.stringify([{ id: 77, body: `${USAGE_MARKER}\nprevious` }]),
          stderr: "",
        };
      }
      if (args[2] === "PATCH") return { status: 0, stdout: "{}", stderr: "" };
      return { status: 0, stdout: "{}", stderr: "" };
    };

    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0][1], "--paginate", "scans for the marker first");
    assert.equal(calls[1][2], "PATCH", "then PATCHes the found comment");
    assert.ok(calls[1][3].endsWith("/comments/77"));
  });
});

test("postUsageComment creates a new comment when PATCH fails", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    writeFileSync(join(dir, "usage-comment-id"), "42\n");
    const calls: string[][] = [];
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[2] === "PATCH") return { status: 1, stdout: "", stderr: "forced" };
      if (args[2] === "POST") return { status: 0, stdout: "99\n", stderr: "" };
      return { status: 0, stdout: "{}", stderr: "" };
    };

    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, true);
    assert.equal(calls[0][2], "PATCH");
    assert.equal(calls[1][2], "POST");
    assert.equal(readFileSync(join(dir, "usage-comment-id"), "utf8"), "99\n");
  });
});

test("postUsageComment returns false when findings.json has no usage data", () => {
  withOutDir((dir) => {
    writeFileSync(join(dir, "findings.json"), JSON.stringify({ provider: "openai", model: "m" }));
    const gh: GhRunner = () => ({ status: 0, stdout: "{}", stderr: "" });
    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, false);
  });
});

test("postUsageComment returns false when findings.json is missing", () => {
  withOutDir((dir) => {
    const gh: GhRunner = () => ({ status: 0, stdout: "{}", stderr: "" });
    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, false);
  });
});

test("postUsageComment returns false when creation fails", () => {
  withOutDir((dir) => {
    writeFindings(dir);
    const gh: GhRunner = (args) => {
      if (args[1] === "--paginate") return { status: 0, stdout: "[]", stderr: "" };
      return { status: 1, stdout: "", stderr: "forced" };
    };
    const ok = postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.equal(ok, false);
  });
});

test("postUsageComment does not leak prompts, diffs, or finding bodies", () => {
  withOutDir((dir) => {
    writeFindings(dir, {
      findings: [{ body: "secret finding body", evidence: { quote: "secret code" } }],
    });
    let postedBody = "";
    const gh: GhRunner = (args) => {
      if (args[1] === "--paginate") return { status: 0, stdout: "[]", stderr: "" };
      if (args[2] === "POST") {
        const bodyArg = args.find((a) => a.startsWith("body="));
        postedBody = bodyArg ? bodyArg.slice(5) : "";
        return { status: 0, stdout: "1\n", stderr: "" };
      }
      return { status: 0, stdout: "{}", stderr: "" };
    };

    postUsageComment({ outDir: dir, repo: "owner/repo", prNumber: "5", gh });
    assert.ok(!postedBody.includes("secret finding body"));
    assert.ok(!postedBody.includes("secret code"));
  });
});
