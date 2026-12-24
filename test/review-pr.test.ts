import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnvFile, parseArgs } from "../scripts/review-pr.ts";

test("parseArgs accepts a PR number and options", () => {
  assert.deepEqual(
    parseArgs(["123", "--repo", "owner/repo", "--dry-run", "--out", "out", "--post"]),
    { pr: "123", repo: "owner/repo", post: true, dryRun: true, out: "out" },
  );
});

test("parseArgs accepts a PR URL and derives the repo", () => {
  const options = parseArgs(["https://github.com/owner/repo/pull/456"]);
  assert.equal(options.pr, "456");
  assert.equal(options.repo, "owner/repo");
});

test("parseArgs rejects a non-numeric PR", () => {
  assert.throws(() => parseArgs(["abc"]), /PR must be a number or a GitHub PR URL/);
});

test("parseArgs rejects unknown options and extra positionals", () => {
  assert.throws(() => parseArgs(["123", "--bogus"]), /unknown option: --bogus/);
  assert.throws(() => parseArgs(["123", "456"]), /unexpected argument: 456/);
  assert.throws(() => parseArgs(["123", "--repo"]), /--repo needs a value/);
});

test("parseArgs maps provider/model/base-url/pricing onto the environment", () => {
  try {
    parseArgs(["123", "--provider", "anthropic", "--model", "m", "--base-url", "https://x", "--pricing", "@pricing.json"]);
    assert.equal(process.env.LLM_PROVIDER, "anthropic");
    assert.equal(process.env.LLM_MODEL, "m");
    assert.equal(process.env.LLM_BASE_URL, "https://x");
    assert.equal(process.env.PRICING, "@pricing.json");
  } finally {
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_MODEL;
    delete process.env.LLM_BASE_URL;
    delete process.env.PRICING;
  }
});

test("loadEnvFile sets variables, strips quotes and export, and never overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-pr-env-"));
  const keys = ["FOO", "QUOTED", "SINGLE", "EXPORTED", "NOVALUE", "EMPTY", "PRESET_EMPTY"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    const path = join(dir, ".env");
    writeFileSync(path, [
      "# comment",
      "",
      "FOO=bar",
      "QUOTED=\"quoted value\"",
      "SINGLE='single'",
      "export EXPORTED=yes",
      "NOVALUE",
      "BAD-KEY=x",
      "EMPTY=",
      "PRESET_EMPTY=from-file",
      "",
    ].join("\n"));
    for (const key of keys) delete process.env[key];
    process.env.FOO = "preset";
    process.env.PRESET_EMPTY = "";
    loadEnvFile(path);
    assert.equal(process.env.FOO, "preset", "an already-set variable wins");
    assert.equal(process.env.QUOTED, "quoted value");
    assert.equal(process.env.SINGLE, "single");
    assert.equal(process.env.EXPORTED, "yes");
    assert.equal(process.env.NOVALUE, "NOVALUE", "a bare word is key and value, as in the old script");
    assert.equal(process.env["BAD-KEY"], undefined, "invalid keys are skipped");
    assert.equal(process.env.EMPTY, "");
    assert.equal(process.env.PRESET_EMPTY, "from-file", "an exported-but-empty variable counts as unset");
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
