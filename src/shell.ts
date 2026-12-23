/**
 * Subprocess and file helpers shared by the TypeScript orchestration entry points
 * (src/post-review.ts, src/post-flow.ts, src/action-steps.ts,
 * scripts/review-pr.ts) — the layer the bash and PowerShell drivers used to provide.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync, writeFileSync } from "node:fs";

export interface RunResult {
  /** Exit code; 1 when the process could not be spawned or was killed by a signal. */
  status: number;
  stdout: string;
  stderr: string;
  /** Set when the process could not be spawned at all (e.g. command not found). */
  error?: Error;
}

/** Run a command synchronously, capturing stdout/stderr as UTF-8 text. */
export function run(command: string, args: string[], options: { input?: string; cwd?: string } = {}): RunResult {
  const result = spawnSync(command, args, {
    input: options.input,
    cwd: options.cwd,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
  };
}

/**
 * Run a command with stdout redirected straight to a file. Unlike run(), this does
 * not buffer stdout in memory, so large diffs are not subject to maxBuffer.
 */
export function runToFile(
  command: string,
  args: string[],
  stdoutPath: string,
  options: { input?: string; cwd?: string } = {},
): RunResult {
  const fd = openSync(stdoutPath, "w");
  try {
    const result = spawnSync(command, args, {
      input: options.input,
      cwd: options.cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      stdio: [options.input === undefined ? "ignore" : "pipe", fd, "pipe"],
    });
    return {
      status: result.status ?? 1,
      stdout: "",
      stderr: result.stderr ?? "",
      ...(result.error ? { error: result.error } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Run the GitHub CLI. Authentication comes from the environment (GH_TOKEN or `gh auth login`). */
export function runGh(args: string[], options: { input?: string } = {}): RunResult {
  return run("gh", args, options);
}

/** Run the GitHub CLI with stdout redirected to a file instead of buffered. */
export function runGhToFile(
  args: string[],
  stdoutPath: string,
  options: { input?: string } = {},
): RunResult {
  return runToFile("gh", args, stdoutPath, options);
}

/**
 * Run a TypeScript entry point on this Node.js with stdio inherited, returning its exit code.
 * Used for the review engine, which keeps its own CLI and process.exit calls.
 */
export function runNodeScript(script: string, args: string[]): number {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], { stdio: "inherit" });
  return result.status ?? 1;
}

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJsonFile(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** Append a step output: to $GITHUB_OUTPUT inside Actions, to stdout otherwise. */
export function appendOutput(name: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}=${value}\n`);
  else console.log(`${name}=${value}`);
}

/**
 * Thrown when a step failed after printing its own diagnostic. CLI wrappers exit with
 * this code without printing an extra message, matching the old set -e scripts that
 * exited silently once a function had already echoed its warning.
 */
export class SilentExit extends Error {
  readonly code: number;

  constructor(code = 1) {
    super("");
    this.code = code;
  }
}
