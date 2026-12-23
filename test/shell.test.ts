import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToFile } from "../src/shell.ts";

test("runToFile streams stdout larger than the buffered run limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "shell-stream-"));
  const output = join(dir, "pr.diff");
  const size = 21 * 1024 * 1024;
  try {
    const result = runToFile(
      process.execPath,
      ["-e", `process.stdout.write("x".repeat(${size})); process.stderr.write("diff warning")`],
      output,
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(result.stdout, "", "stdout goes to the file rather than the result buffer");
    assert.equal(result.stderr, "diff warning");
    assert.equal(statSync(output).size, size);
    const actualHash = createHash("sha256").update(readFileSync(output)).digest("hex");
    const expectedHash = createHash("sha256").update("x".repeat(size)).digest("hex");
    assert.equal(actualHash, expectedHash, "the complete diff is written byte-for-byte");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
