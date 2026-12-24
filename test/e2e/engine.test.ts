import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { engineTestEnv } from "./env.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO_ROOT, "src", "fixbrief-ai.ts");
const PACKAGE_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;

const THREE_FILE_DIFF = [
  "diff --git a/one.py b/one.py", "index 111..222 100644", "--- a/one.py", "+++ b/one.py",
  "@@ -1,1 +1,2 @@", " keep", "+added-one",
  "diff --git a/two.py b/two.py", "index 111..222 100644", "--- a/two.py", "+++ b/two.py",
  "@@ -1,1 +1,2 @@", " keep", "+added-two",
  "diff --git a/three.py b/three.py", "index 111..222 100644", "--- a/three.py", "+++ b/three.py",
  "@@ -1,1 +1,2 @@", " keep", "+added-three",
].join("\n");

const DIFF = [
  "diff --git a/a.py b/a.py", "index 111..222 100644", "--- a/a.py", "+++ b/a.py",
  "@@ -1,2 +1,5 @@", " import os", "+def run(cmd):", "+    os.system(cmd)", "+    return True", " # end",
].join("\n");
const LOCKFILE_DIFF = ["diff --git a/package-lock.json b/package-lock.json", "--- a/package-lock.json", "+++ b/package-lock.json", "@@ -1 +1 @@", "-a", "+b"].join("\n");
const MOCK_PRICING = JSON.stringify({
  currency: "USD",
  providers: { openai: { "mock-model": { inputPerMillion: 100, outputPerMillion: 200 } } },
});
const ANTHROPIC_MOCK_PRICING = JSON.stringify({
  currency: "USD",
  providers: { anthropic: { "mock-model": {
    inputPerMillion: 100, outputPerMillion: 200, cacheCreationPerMillion: 300, cacheReadPerMillion: 50,
  } } },
});

const finding = (o: Record<string, unknown> = {}) => ({
  id: "S", category: "security", severity: "high", confidence: "high", file: "a.py", line: 3,
  title: "t", description: "d", evidence: "os.system(cmd)", ...o,
});
const findingsJson = (...findings: unknown[]) => JSON.stringify({ findings });

type BatchMode = "partial-fail" | "all-prose";
type Reply = { status: number; content?: string; message?: string; usage?: unknown };
type RequestBody = {
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  messages?: { role: string; content: string }[];
};

function partNumber(body: string): number {
  const match = /This is part (\d+) of/.exec(body);
  return match ? Number(match[1]) : 0;
}

function openaiJson(content: string, usage?: unknown): string {
  return JSON.stringify({ choices: [{ message: { content } }], ...(usage === undefined ? {} : { usage }) });
}

async function withBatchMock(mode: BatchMode, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let user = "";
      try {
        const parsed = JSON.parse(raw) as { messages?: { role: string; content: string }[] };
        user = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
      } catch { /* ignore */ }
      const part = partNumber(user);
      if (mode === "all-prose") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(openaiJson("Looks fine overall.", { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }));
        return;
      }
      if (part === 3) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad request" } }));
        return;
      }
      if (part === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(openaiJson("Looks fine overall."));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(openaiJson('{"findings": []}'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

async function withMock(handler: (call: number, body: RequestBody) => Reply, run: (baseUrl: string, seen: RequestBody[]) => Promise<void>): Promise<void> {
  const seen: RequestBody[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RequestBody;
      seen.push(body);
      const reply = handler(seen.length, body);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(reply.status === 200
        ? openaiJson(reply.content ?? "", reply.usage)
        : JSON.stringify({
          error: { message: reply.message ?? "error" },
          ...(reply.usage === undefined ? {} : { usage: reply.usage }),
        }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  try { await run(`http://127.0.0.1:${address.port}/v1`, seen); }
  finally { await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())); }
}

type CapturedRequest = {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: RequestBody & { model?: string; system?: string };
};

/** Mock for the Anthropic Messages API: baseUrl has no /v1 suffix, the engine appends /v1/messages itself. */
async function withAnthropicMock(reply: (call: number) => unknown, run: (baseUrl: string, seen: CapturedRequest[]) => Promise<void>): Promise<void> {
  const seen: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedRequest["body"],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply(seen.length)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  try { await run(`http://127.0.0.1:${address.port}`, seen); }
  finally { await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())); }
}

function runReview(
  baseUrl: string, outDir: string, diffPath: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const fixBrief = extraEnv.FIX_BRIEF === "true";
    const args = ["--experimental-strip-types", SCRIPT, "--diff", diffPath, "--out-dir", outDir];
    if (!fixBrief) args.push("--no-fix-brief");
    args.push(...extraArgs);
    const child = spawn(process.execPath, args, {
      env: engineTestEnv({
        LLM_API_KEY: "test-key", LLM_MODEL: "mock-model", LLM_PROVIDER: "openai", LLM_BASE_URL: baseUrl,
        LLM_RETRY_DELAY: "0", WORKERS: "1", FIX_BRIEF: fixBrief ? "true" : "false",
        LLM_TEMPERATURE: "", CONSISTENCY_RUNS: "1", REFUTE: "false", PRICING: "", ...extraEnv,
      }),
      windowsHide: true,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function scenario(diff: string, handler: Parameters<typeof withMock>[0], extraEnv: Record<string, string>,
  check: (r: { code: number; stdout: string; stderr: string }, out: string, seen: RequestBody[]) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, diff);
  try {
    await withMock(handler, async (baseUrl, seen) => {
      const result = await runReview(baseUrl, dir, diffPath, extraEnv);
      await check(result, dir, seen);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const readFindings = (dir: string) => JSON.parse(readFileSync(join(dir, "findings.json"), "utf8"));

test("e2e: release version is used by the CLI, provider user-agent, and findings artifacts", async () => {
  const cli = spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, "--version"], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), PACKAGE_VERSION);

  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, DIFF);
  try {
    await withAnthropicMock(() => ({ content: [{ type: "text", text: findingsJson() }] }), async (baseUrl, seen) => {
      const result = await runReview(baseUrl, dir, diffPath, { LLM_PROVIDER: "anthropic" });
      assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].headers["user-agent"], `fixbrief-ai/${PACKAGE_VERSION}`);
      assert.equal(readFindings(dir).engineVersion, PACKAGE_VERSION);
      assert.equal(readFindings(dir).cost, null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: partial batch failures stay visible and exit 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, THREE_FILE_DIFF);
  try {
    await withBatchMock("partial-fail", async (baseUrl) => {
      const { code, stdout, stderr } = await runReview(baseUrl, dir, diffPath, { BATCH_CHARS: "1", MAX_BATCHES: "40" });
      const review = readFileSync(join(dir, "review.md"), "utf8");
      assert.equal(code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`);
      assert.match(review, /Not reviewed \(2 of 3 parts failed\):/);
      assert.match(review, /two\.py/);
      assert.match(review, /three\.py/);
      assert.match(review, /No actionable findings found in the parts that were reviewed\./);
      assert.match(`${stdout}\n${stderr}`, /::warning::2 of 3 review parts failed/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: every batch invalid exits 1 and writes a failed usage and cost artifact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, THREE_FILE_DIFF);
  try {
    await withBatchMock("all-prose", async (baseUrl) => {
      const { code, stdout, stderr } = await runReview(baseUrl, dir, diffPath, {
        BATCH_CHARS: "1", MAX_BATCHES: "40", PRICING: MOCK_PRICING,
      });
      const review = readFileSync(join(dir, "review.md"), "utf8");
      assert.equal(code, 1, `stdout:\n${stdout}\nstderr:\n${stderr}`);
      assert.doesNotMatch(review, /No actionable findings found\./);
      assert.match(review, /model did not return valid JSON/);
      const file = readFindings(dir);
      assert.equal(file.status, "failed");
      assert.deepEqual(file.findings, []);
      assert.deepEqual(file.failedBatches.map((label: string) => label.replace(/ \(part \d+\/\d+\)$/, "")),
        ["one.py", "two.py", "three.py"]);
      assert.match(file.error, /Every review batch failed/);
      assert.deepEqual(file.usage.totals, {
        calls: 6, reportedCalls: 6, missingUsageCalls: 0, partialUsageCalls: 0,
        inputTokens: 12, outputTokens: 18, totalTokens: 30, complete: true,
      });
      assert.equal(file.usage.byKind.review.calls, 3);
      assert.equal(file.usage.byKind.retry.calls, 3);
      assert.ok(file.usage.calls.every((call: any) => call.attempt === 1 && call.status === "ok" && call.httpStatus === 200));
      assert.equal(file.cost.inputCost, 0.0012);
      assert.equal(file.cost.outputCost, 0.0036);
      assert.equal(file.cost.totalCost, 0.0048);
      assert.equal(file.cost.complete, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: invented evidence is penalised, verified evidence is rewarded, and output is reproducible", async () => {
  const reply = (): Reply => ({ status: 200, content: findingsJson(
    finding({ title: "real" }),
    finding({ id: "S2", line: 2, title: "invented", evidence: "eval(user_input)" })) });
  let first = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    await scenario(DIFF, reply, {}, (r, out) => {
      assert.equal(r.code, 0, r.stderr);
      const file = readFindings(out);
      const real = file.findings.find((s: any) => s.title === "real");
      const invented = file.findings.find((s: any) => s.title === "invented");
      assert.equal(real.confidence, 0.95);
      assert.equal(real.confidenceBreakdown.evidence, "found");
      assert.equal(real.inline, true);
      assert.equal(invented.confidence, 0.6);
      assert.equal(invented.confidenceBreakdown.evidence, "not_found");
      assert.equal(invented.inline, false);
      assert.equal(JSON.parse(readFileSync(join(out, "review-payload.json"), "utf8")).comments.length, 1);
      const text = JSON.stringify(file.findings);
      if (attempt === 0) first = text; else assert.equal(text, first);
    });
  }
});

test("e2e: two consistency runs reward agreement, penalise one-run findings, and vary only the temperature", async () => {
  const a = finding({ title: "A", confidence: "medium" });
  const b = finding({ id: "S2", title: "B", category: "quality", line: 4, confidence: "medium", evidence: "return True" });
  const onceHigh = finding({ id: "S3", title: "Once", line: 2, evidence: "def run(cmd):" });
  await scenario(DIFF, (call) => ({
    status: 200,
    content: call === 1 ? findingsJson(a, b, onceHigh) : findingsJson(a),
  }), { CONSISTENCY_RUNS: "2" }, (r, out, seen) => {
      assert.equal(r.code, 0, r.stderr);
      const file = readFindings(out);
      assert.equal(file.runs, 2);
      assert.equal(file.agreementScoring, true);
      assert.equal(file.requireMultiRun, true);
      assert.equal(file.findings.find((s: any) => s.title === "A").confidence, 0.85);
      assert.equal(file.findings.find((s: any) => s.title === "B").confidence, 0.65);
      const once = file.findings.find((s: any) => s.title === "Once");
      assert.equal(once.confidenceBreakdown.agreement, "single");
      assert.equal(once.confidence, 0.85);
      assert.equal(once.inline, true);
      assert.equal(file.findings.find((s: any) => s.title === "A").inline, true);
      const payload = JSON.parse(readFileSync(join(out, "review-payload.json"), "utf8"));
      assert.equal(payload.comments.length, 2);
      assert.match(payload.body, /## FixBrief AI review/);
      assert.match(payload.body, /generated 2 comments/);
      const bodies = payload.comments.map((c: { body: string }) => c.body).join("\n");
      assert.match(bodies, /\*\*Once\*\*/);
      assert.match(bodies, /\*\*A\*\*/);
      assert.match(bodies, /<div align="right"><b>High<\/b><\/div>/);
      assert.doesNotMatch(bodies, /% confidence/);
      assert.deepEqual(seen.map((body) => body.temperature), [0, 0.4]);
    });
});

test("e2e: a model that rejects 'temperature' is retried once without it", async () => {
  await scenario(DIFF, (_call, body) => body.temperature !== undefined
    ? { status: 400, message: "temperature is not supported for this model" }
    : { status: 200, content: findingsJson(finding()) }, {}, (r, out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].temperature, 0);
    assert.equal(seen[1].temperature, undefined);
    assert.match(r.stderr, /rejected temperature/);
    assert.equal(readFindings(out).findings.length, 1);
  });
});

test("e2e: a temperature rejection is remembered for later calls", async () => {
  await scenario(DIFF, (_call, body) => body.temperature !== undefined
    ? { status: 400, message: "temperature is not supported for this model" }
    : { status: 200, content: findingsJson(finding()) }, { CONSISTENCY_RUNS: "2" }, (r, _out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen[0].temperature, 0);
    assert.equal(seen[1].temperature, undefined);
    assert.ok(seen.length >= 3);
    assert.ok(seen.slice(2).every((body) => body.temperature === undefined));
    assert.equal(r.stderr.split("rejected temperature").length - 1, 1);
  });
});

test("e2e: gpt-5 models omit temperature instead of retrying", async () => {
  await scenario(DIFF, () => ({ status: 200, content: findingsJson(finding()) }), {
    LLM_MODEL: "gpt-5-mini", CONSISTENCY_RUNS: "2",
  }, (r, _out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.ok(seen.length >= 2);
    assert.ok(seen.every((body) => body.temperature === undefined));
    assert.match(r.stdout, /Temperature omitted: gpt-5-mini/);
    assert.match(r.stdout, /each run uses the same request/);
    assert.doesNotMatch(r.stderr, /rejected temperature/);
  });
});

test("e2e: gpt-6.1-terra omits temperature and uses max_completion_tokens", async () => {
  await scenario(DIFF, () => ({ status: 200, content: findingsJson(finding()) }), {
    LLM_MODEL: "gpt-6.1-terra", CONSISTENCY_RUNS: "1", LLM_MAX_OUTPUT_TOKENS: "8192",
  }, (r, _out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.ok(seen.length >= 1);
    assert.equal(seen[0].temperature, undefined);
    assert.equal(seen[0].max_tokens, undefined);
    assert.equal(seen[0].max_completion_tokens, 8192);
    assert.match(r.stdout, /Temperature omitted: gpt-6.1-terra/);
    assert.doesNotMatch(r.stderr, /rejected temperature/);
  });
});

test("e2e: LLM_TEMPERATURE=none omits the parameter entirely", async () => {
  await scenario(DIFF, () => ({ status: 200, content: findingsJson(finding()) }), { LLM_TEMPERATURE: "none" }, (r, _out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen[0].temperature, undefined);
  });
});

test("e2e: a failed extra run disables agreement scoring visibly", async () => {
  await scenario(DIFF, (call) => call === 1
    ? { status: 200, content: findingsJson(finding({ confidence: "medium" })) }
    : { status: 400, message: "bad request" }, { CONSISTENCY_RUNS: "2" }, (r, out) => {
    assert.equal(r.code, 0, r.stderr);
    const file = readFindings(out);
    assert.equal(file.agreementScoring, false);
    assert.equal(file.findings[0].confidenceBreakdown.agreement, "n/a");
    assert.equal(file.findings[0].confidence, 0.75);
    assert.match(r.stdout, /::warning::A batch failed in a consistency run/);
    assert.match(readFileSync(join(out, "review.md"), "utf8"), /agreement scoring was not applied/);
  });
});

test("e2e: a diff with only skipped files writes an empty usage and cost artifact without API calls", async () => {
  await scenario(LOCKFILE_DIFF, () => ({ status: 500 }), { PRICING: MOCK_PRICING }, (r, out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 0);
    const file = readFindings(out);
    assert.equal(file.status, "empty");
    assert.deepEqual(file.findings, []);
    assert.equal(file.engineVersion, PACKAGE_VERSION);
    assert.deepEqual(file.usage.totals, {
      calls: 0, reportedCalls: 0, missingUsageCalls: 0, partialUsageCalls: 0,
      inputTokens: null, outputTokens: null, totalTokens: null, complete: true,
    });
    assert.deepEqual(file.usage.calls, []);
    assert.equal(file.cost.totalCost, 0);
    assert.equal(file.cost.complete, true);
    assert.equal(file.cost.basis, "provider-usage");
    assert.deepEqual(file.cost.byKind, {});
  });
});

test("e2e: the disproof pass drops an explicit false positive and leaves the other finding posted", async () => {
  await scenario(DIFF, (_call, body) => {
    const system = body.messages?.find((m) => m.role === "system")?.content ?? "";
    if (system.includes("whether code-review findings are real defects")) {
      return { status: 200, content: JSON.stringify({ verdicts: [
        { id: "RB1", keep: false, reason: "hits on ::before go to the button" },
      ] }) };
    }
    return { status: 200, content: findingsJson(
      finding({ title: "pointer events" }),
      finding({ id: "S2", title: "real bug", line: 4, evidence: "return True" }),
    ) };
  }, { REFUTE: "true" }, (r, out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 2);
    const file = readFindings(out);
    assert.equal(file.refute.status, "ok");
    assert.equal(file.refute.dropped, 1);
    const dropped = file.findings.find((s: { title: string }) => s.title === "pointer events");
    const kept = file.findings.find((s: { title: string }) => s.title === "real bug");
    assert.equal(dropped.refute.keep, false);
    assert.equal(dropped.inline, false);
    assert.equal(kept.refute, undefined);
    assert.equal(kept.inline, true);
    const payload = JSON.parse(readFileSync(join(out, "review-payload.json"), "utf8"));
    assert.equal(payload.comments.length, 1);
    const bodies = payload.comments.map((c: { body: string }) => c.body).join("\n");
    assert.match(bodies, /\*\*real bug\*\*/);
    assert.doesNotMatch(bodies, /pointer events/);
    assert.doesNotMatch(payload.body, /pointer events/);
    assert.doesNotMatch(readFileSync(join(out, "review.md"), "utf8"), /pointer events/);
  });
});

test("e2e: malformed findings trigger one repair pass and recover corrected items", async () => {
  const valid = finding({ title: "kept" });
  const bad = { ...finding({ title: "broken" }), category: "bug" };
  const fixed = finding({ id: "S2", title: "broken", category: "quality" });
  await scenario(DIFF, (call, body) => {
    const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
    if (call === 1) return { status: 200, content: findingsJson(valid, bad) };
    assert.match(user, /Rejected items/);
    assert.match(user, /category must be one of/);
    assert.match(user, /Do NOT resend the findings that were already accepted/);
    return { status: 200, content: findingsJson(fixed) };
  }, {}, (r, out, seen) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 2);
    assert.match(r.stderr, /malformed finding\(s\); requesting repair/);
    assert.match(r.stdout, /repair recovered 1 finding/);
    const file = readFindings(out);
    assert.equal(file.dropped, 0);
    assert.deepEqual(file.findings.map((s: any) => s.title).sort(), ["broken", "kept"]);
  });
});

test("e2e: anthropic provider uses the Messages API shape and parses content blocks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, DIFF);
  try {
    await withAnthropicMock(() => {
      // Split the findings JSON across two text blocks with a non-text block between
      // them: the engine must filter to text parts and join them back together.
      const json = findingsJson(finding({ title: "anthropic finding" }));
      const half = Math.floor(json.length / 2);
      return { content: [
        { type: "text", text: json.slice(0, half) },
        { type: "tool_use", id: "t1", name: "ignored", input: {} },
        { type: "text", text: json.slice(half) },
      ], usage: { input_tokens: 11, output_tokens: 7, cache_creation_input_tokens: 5, cache_read_input_tokens: 3 } };
    }, async (baseUrl, seen) => {
      const { code, stdout, stderr } = await runReview(baseUrl, dir, diffPath, {
        LLM_PROVIDER: "anthropic", LLM_MAX_OUTPUT_TOKENS: "4096", LLM_TEMPERATURE: "0.2",
        PRICING: ANTHROPIC_MOCK_PRICING,
      });
      assert.equal(code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`);
      assert.equal(seen.length, 1);
      const req = seen[0];
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.headers["content-type"], "application/json");
      assert.equal(req.headers["x-api-key"], "test-key");
      assert.equal(req.headers["anthropic-version"], "2023-06-01");
      assert.equal(req.headers["authorization"], undefined);
      assert.equal(req.body.model, "mock-model");
      assert.equal(req.body.max_tokens, 4096);
      assert.equal(req.body.max_completion_tokens, undefined);
      assert.equal(req.body.temperature, 0.2);
      assert.ok(typeof req.body.system === "string" && req.body.system.length > 0);
      assert.deepEqual(req.body.messages?.map((m) => m.role), ["user"]);
      assert.match(req.body.messages?.[0]?.content ?? "", /os\.system\(cmd\)/);
      const file = readFindings(dir);
      assert.deepEqual(file.findings.map((s: any) => s.title), ["anthropic finding"]);
      assert.equal(file.usage.calls[0].provider, "anthropic");
      assert.deepEqual(file.usage.calls[0].usage, {
        inputTokens: 19, outputTokens: 7, totalTokens: 26,
        inputBreakdown: { uncachedInputTokens: 11, cacheCreationInputTokens: 5, cacheReadInputTokens: 3 },
      });
      assert.deepEqual(file.usage.totals, {
        calls: 1, reportedCalls: 1, missingUsageCalls: 0, partialUsageCalls: 0,
        inputTokens: 19, outputTokens: 7, totalTokens: 26,
        inputBreakdown: { uncachedInputTokens: 11, cacheCreationInputTokens: 5, cacheReadInputTokens: 3 },
        complete: true,
      });
      const review = readFileSync(join(dir, "review.md"), "utf8");
      assert.match(review, /26 tokens \(19 input \/ 7 output\) across 1 call/);
      assert.equal(file.cost.complete, true);
      assert.ok(Math.abs(file.cost.inputCost - 0.00275) < 1e-12);
      assert.ok(Math.abs(file.cost.outputCost - 0.0014) < 1e-12);
      assert.ok(Math.abs(file.cost.cacheCreationCost - 0.0015) < 1e-12);
      assert.ok(Math.abs(file.cost.cacheReadCost - 0.00015) < 1e-12);
      assert.ok(Math.abs(file.cost.totalCost - 0.00415) < 1e-12);
      assert.ok(review.includes("_Estimated cost: ~0.00415 USD._"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: missing provider usage stays unknown and marks usage and cost totals partial", async () => {
  await scenario(DIFF, () => ({ status: 200, content: findingsJson() }), { PRICING: MOCK_PRICING }, (r, out) => {
    assert.equal(r.code, 0, r.stderr);
    const file = readFindings(out);
    assert.equal(file.status, "ok");
    assert.deepEqual(file.usage.totals, {
      calls: 1, reportedCalls: 0, missingUsageCalls: 1, partialUsageCalls: 0,
      inputTokens: null, outputTokens: null, totalTokens: null, complete: false,
    });
    assert.equal(file.usage.calls[0].usage, null);
    const footer = "_LLM usage: unknown tokens (unknown input / unknown output) across 1 call (partial data: 1 missing, 0 incomplete)._";
    const review = readFileSync(join(out, "review.md"), "utf8");
    assert.ok(review.includes(footer));
    assert.ok(JSON.parse(readFileSync(join(out, "review-payload.json"), "utf8")).body.includes(footer));
    assert.equal(file.cost.totalCost, null);
    assert.equal(file.cost.complete, false);
    assert.deepEqual(file.cost.incompleteReasons, ["missing usage"]);
    assert.ok(review.includes("_Estimated cost: unknown USD (incomplete: missing usage)._"));
  });
});

test("e2e: missing pricing rates stay unknown and mark the cost footer partial", async () => {
  const pricing = JSON.stringify({
    providers: { openai: { "mock-model": { inputPerMillion: 100 } } },
  });
  await scenario(DIFF, () => ({
    status: 200,
    content: findingsJson(),
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
  }), { PRICING: pricing }, (r, out) => {
    assert.equal(r.code, 0, r.stderr);
    const file = readFindings(out);
    assert.equal(file.cost.inputCost, 0.1);
    assert.equal(file.cost.outputCost, null);
    assert.equal(file.cost.totalCost, null);
    assert.equal(file.cost.complete, false);
    assert.ok(file.cost.incompleteReasons.some((reason: string) => reason.includes("outputPerMillion")));
    assert.ok(readFileSync(join(out, "review.md"), "utf8").includes(
      "_Estimated cost: unknown USD (incomplete: missing output rate (outputPerMillion))._",
    ));
  });
});

test("e2e: retries record every HTTP attempt, error usage, and invalid responses", async () => {
  await scenario(DIFF, (call) => {
    if (call === 1) {
      return { status: 500, message: "try again", usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } };
    }
    if (call === 2) {
      return { status: 200, content: "", usage: { prompt_tokens: 7, completion_tokens: 8, total_tokens: 15 } };
    }
    return { status: 200, content: findingsJson(), usage: { prompt_tokens: 9, completion_tokens: 10, total_tokens: 19 } };
  }, {}, (r, out) => {
    assert.equal(r.code, 0, r.stderr);
    const file = readFindings(out);
    assert.equal(file.usage.calls.length, 3);
    assert.equal(new Set(file.usage.calls.map((call: any) => call.id)).size, 1);
    assert.deepEqual(file.usage.calls.map((call: any) => ({
      attempt: call.attempt, status: call.status, httpStatus: call.httpStatus, usage: call.usage,
    })), [
      { attempt: 1, status: "http-error", httpStatus: 500, usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 } },
      { attempt: 2, status: "invalid-response", httpStatus: 200, usage: { inputTokens: 7, outputTokens: 8, totalTokens: 15 } },
      { attempt: 3, status: "ok", httpStatus: 200, usage: { inputTokens: 9, outputTokens: 10, totalTokens: 19 } },
    ]);
    assert.deepEqual(file.usage.totals, {
      calls: 3, reportedCalls: 3, missingUsageCalls: 0, partialUsageCalls: 0,
      inputTokens: 21, outputTokens: 24, totalTokens: 45, complete: true,
    });
  });
});

test("e2e: usage covers every call kind and reaches all review surfaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  const summaryPath = join(dir, "job-summary.md");
  writeFileSync(diffPath, DIFF);
  const bad = { ...finding({ title: "broken" }), category: "bug" };
  const fixed = finding({ id: "S2", title: "broken", category: "quality" });
  const replyUsage = (call: number) => ({
    prompt_tokens: call * 1000, completion_tokens: call * 100, total_tokens: call * 1100,
  });
  try {
    await withMock((call) => {
      const usage = replyUsage(call);
      if (call === 1) return { status: 200, content: "not json", usage };
      if (call === 2) return { status: 200, content: findingsJson(bad), usage };
      if (call === 3 || call === 4) return { status: 200, content: findingsJson(fixed), usage };
      if (call === 5) {
        return { status: 200, content: JSON.stringify({ verdicts: [{ id: "RB1", keep: true, reason: "confirmed" }] }), usage };
      }
      return { status: 200, content: "### 1. [High] broken\n- **Problem:** real", usage };
    }, async (baseUrl, seen) => {
      const result = await runReview(baseUrl, dir, diffPath, {
        CONSISTENCY_RUNS: "2", REFUTE: "true", FIX_BRIEF: "true", GITHUB_STEP_SUMMARY: summaryPath,
        PRICING: MOCK_PRICING,
      });
      assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(seen.length, 6);
      const file = readFindings(dir);
      assert.equal(file.status, "ok");
      assert.deepEqual(file.findings.map((finding: any) => finding.title), ["broken"]);
      assert.equal(file.refute.status, "ok");
      assert.deepEqual(file.usage.totals, {
        calls: 6, reportedCalls: 6, missingUsageCalls: 0, partialUsageCalls: 0,
        inputTokens: 21000, outputTokens: 2100, totalTokens: 23100, complete: true,
      });
      assert.equal(file.cost.currency, "USD");
      assert.equal(file.cost.basis, "provider-usage");
      assert.equal(file.cost.inputCost, 2.1);
      assert.equal(file.cost.outputCost, 0.42);
      assert.equal(file.cost.totalCost, 2.52);
      assert.equal(file.cost.complete, true);
      assert.deepEqual(file.cost.incompleteReasons, []);
      assert.equal(file.cost.byKind["fix-brief"].totalCost, 0.72);
      const kinds = ["consistency", "fix-brief", "refute", "repair", "retry", "review"];
      assert.deepEqual(Object.keys(file.usage.byKind).sort(), kinds);
      for (const kind of kinds) assert.equal(file.usage.byKind[kind].calls, 1, kind);
      assert.equal(file.usage.calls.length, 6);
      assert.equal(new Set(file.usage.calls.map((call: any) => call.id)).size, 6);
      assert.ok(file.usage.calls.every((call: any) =>
        call.attempt === 1 && call.status === "ok" && call.httpStatus === 200));
      assert.equal(file.usage.calls.find((call: any) => call.kind === "review").run, 1);
      assert.equal(file.usage.calls.find((call: any) => call.kind === "consistency").run, 2);
      assert.equal(file.usage.calls.find((call: any) => call.kind === "fix-brief").run, null);

      const footer = "_LLM usage: ~23.1k tokens (21.0k input / 2.1k output) across 6 calls._";
      const review = readFileSync(join(dir, "review.md"), "utf8");
      const payload = JSON.parse(readFileSync(join(dir, "review-payload.json"), "utf8"));
      const jobSummary = readFileSync(summaryPath, "utf8");
      for (const surface of [review, payload.body, jobSummary]) assert.ok(surface.includes(footer));
      const costFooter = "_Estimated cost: ~2.52 USD._";
      for (const surface of [review, payload.body, jobSummary]) assert.ok(surface.includes(costFooter));
      const brief = readFileSync(join(dir, "fix-brief.md"), "utf8");
      assert.match(brief, /### 1\. \[High\] broken/);
      assert.ok(brief.includes(footer));
      assert.ok(brief.includes(costFooter));

      const metadata = JSON.stringify({ usage: file.usage, cost: file.cost });
      assert.ok(!metadata.includes("os.system"));
      assert.ok(!metadata.includes("test-key"));
      assert.ok(!metadata.includes("PR title"));
      assert.ok(!metadata.includes("broken"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: dry-run without pricing needs neither an API key nor a model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, DIFF);
  try {
    const result = await runReview("http://127.0.0.1:1/v1", dir, diffPath, {
      LLM_API_KEY: "", LLM_MODEL: "", PRICING: "",
    }, ["--dry-run"]);
    assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout, /Dry run: no API calls will be made/);
    assert.doesNotMatch(result.stdout, /Estimated review cost/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: pricing-enabled dry-run estimates review calls without an API key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixbrief-ai-e2e-"));
  const diffPath = join(dir, "pr.diff");
  writeFileSync(diffPath, DIFF);
  try {
    const result = await runReview("http://127.0.0.1:1/v1", dir, diffPath, {
      LLM_API_KEY: "", LLM_MODEL: "mock-model", PRICING: MOCK_PRICING,
      CONSISTENCY_RUNS: "2", DRY_RUN_OUTPUT_RATIO: "0.25",
    }, ["--dry-run"]);
    assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.ok(result.stdout.includes(
      "_Estimated review cost: ~0.0136 USD (incomplete: auxiliary calls and retries are not estimated)._",
    ), result.stdout);
    assert.match(result.stdout, /output = floor\(input \* 0\.25\)/);
    assert.match(result.stdout, /auxiliary calls and retries are not estimated/);

    const missingModel = await runReview("http://127.0.0.1:1/v1", dir, diffPath, {
      LLM_API_KEY: "", LLM_MODEL: "", PRICING: MOCK_PRICING,
    }, ["--dry-run"]);
    assert.equal(missingModel.code, 1);
    assert.match(missingModel.stderr, /LLM_MODEL is not set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
