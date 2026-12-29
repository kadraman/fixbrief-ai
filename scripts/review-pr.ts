#!/usr/bin/env node
/**
 * Run fixbrief-ai against an existing pull request from your own machine.
 * Nothing is posted to GitHub unless you pass --post.
 *
 * Usage:
 *   node --experimental-strip-types scripts/review-pr.ts <PR number | PR URL> [options]
 *
 * Options:
 *   --repo OWNER/NAME     repository (not needed inside a clone, or with a PR URL)
 *   --dry-run             show how the diff would be split; make no LLM calls
 *   --post                post the review as a PR review; uploads fix-brief.md as a
 *                         secret gist and links it from the review body when present
 *   --out DIR             output directory (default: ./fixbrief-ai-out/pr-<N>)
 *   --provider NAME       openai | anthropic   (overrides LLM_PROVIDER)
 *   --model NAME          model name           (overrides LLM_MODEL)
 *   --base-url URL        API root             (overrides LLM_BASE_URL)
 *   --pricing JSON|PATH   pricing JSON, @file, or file path (overrides PRICING)
 *   --usage-comment       post/update a usage comment on quiet runs (overrides USAGE_COMMENT)
 *   -h, --help            show this help
 *
 * Configuration comes from environment variables or a .env file next to this
 * repo's root (or in the current directory). See .env.example.
 *
 * Requires: gh (authenticated), Node.js 22.6+, and for non-dry runs LLM_API_KEY + LLM_MODEL.
 * One driver for macOS, Linux, and Windows; it replaces the old review-pr.sh / review-pr.ps1 pair.
 */

import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAttachReplies } from "../src/attach-replies.ts";
import {
  buildOverview, postFallbackComment, publishBodyOnlyReview, resolvePayloadPath, submitReview,
} from "../src/post-flow.ts";
import { postReview } from "../src/post-review.ts";
import { readJsonFile, run, runGh, runGhToFile, runNodeScript, runToFile, SilentExit } from "../src/shell.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = join(ROOT, "src", "fixbrief-ai.ts");

const USAGE = `Usage:
  node --experimental-strip-types scripts/review-pr.ts <PR number | PR URL> [options]

Options:
  --repo OWNER/NAME     repository (not needed inside a clone, or with a PR URL)
  --dry-run             show how the diff would be split; make no LLM calls
  --post                post the review as a PR review; uploads fix-brief.md as a
                        secret gist and links it from the review body when present
  --out DIR             output directory (default: ./fixbrief-ai-out/pr-<N>)
  --provider NAME       openai | anthropic   (overrides LLM_PROVIDER)
  --model NAME          model name           (overrides LLM_MODEL)
  --base-url URL        API root             (overrides LLM_BASE_URL)
  --pricing JSON|PATH   pricing JSON, @file, or file path (overrides PRICING)
  --usage-comment       post/update a usage comment on quiet runs (overrides USAGE_COMMENT)
  -h, --help            show this help

Configuration comes from environment variables or a .env file next to this
repo's root (or in the current directory). See .env.example.

--post submits one review whose body carries the cumulative overview (Copilot-style:
the overview lives in the review body, no separate summary comment), exactly like the
GitHub Action.

Requires: gh (authenticated), Node.js 22.6+, and for non-dry runs LLM_API_KEY + LLM_MODEL.`;

export class DieError extends Error {}

function die(message: string): never {
  throw new DieError(message);
}

export interface CliOptions {
  pr: string;
  repo: string;
  post: boolean;
  dryRun: boolean;
  out: string;
}

export function parseArgs(argv: string[]): CliOptions {
  let pr = "";
  let repo = "";
  let post = false;
  let dryRun = false;
  let out = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined) die(`${arg} needs a value`);
      i++;
      return next;
    };
    switch (arg) {
      case "--repo": repo = value(); break;
      case "--dry-run": dryRun = true; break;
      case "--post": post = true; break;
      case "--out": out = value(); break;
      case "--provider": process.env.LLM_PROVIDER = value(); break;
      case "--model": process.env.LLM_MODEL = value(); break;
      case "--base-url": process.env.LLM_BASE_URL = value(); break;
      case "--pricing": process.env.PRICING = value(); break;
      case "--usage-comment": process.env.USAGE_COMMENT = "true"; break;
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        if (arg.startsWith("-")) die(`unknown option: ${arg} (try --help)`);
        if (pr) die(`unexpected argument: ${arg}`);
        pr = arg;
    }
  }
  if (!pr) {
    console.log(USAGE);
    process.exit(1);
  }
  // Accept a full PR URL
  const fromUrl = /github\.com\/([^/]+\/[^/]+)\/pull\/([0-9]+)/.exec(pr);
  if (fromUrl) {
    repo = fromUrl[1];
    pr = fromUrl[2];
  }
  if (!/^[0-9]+$/.test(pr)) die("PR must be a number or a GitHub PR URL");
  return { pr, repo, post, dryRun, out };
}

/**
 * Load a .env file without overriding variables that are already set. An exported
 * but empty variable counts as unset, like the old script's [ -z "${!key:-}" ].
 */
export function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, "utf8").split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice("export ".length) : line;
    const eq = stripped.indexOf("=");
    // With no '=', the old script used the whole line as both key and value.
    const key = eq === -1 ? stripped : stripped.slice(0, eq);
    let val = eq === -1 ? stripped : stripped.slice(eq + 1);
    // One layer of surrounding quotes, each end independently, as in the old script.
    val = val.replace(/"$/, "").replace(/^"/, "").replace(/'$/, "").replace(/^'/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (!process.env[key]) process.env[key] = val;
  }
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  const { pr, post, dryRun } = options;
  let repo = options.repo;

  const ghCheck = runGh(["--version"]);
  if (ghCheck.error || ghCheck.status !== 0) die("GitHub CLI (gh) not found: https://cli.github.com");

  // Load .env files without overriding variables that are already set
  loadEnvFile(join(process.cwd(), ".env"));
  loadEnvFile(join(ROOT, ".env"));

  if (!dryRun && !process.env.LLM_API_KEY) die("LLM_API_KEY is not set (put it in .env or export it)");
  if ((!dryRun || process.env.PRICING?.trim()) && !process.env.LLM_MODEL) {
    die("LLM_MODEL is not set (put it in .env, export it, or use --model)");
  }

  console.log(`Fetching PR #${pr} ...`);
  const repoArgs = repo ? ["--repo", repo] : [];
  const meta = runGh([
    "pr", "view", pr, ...repoArgs, "--json", "number,title,body,headRefName,baseRefName,headRefOid,url",
  ]);
  if (meta.status !== 0) die(`could not read PR #${pr} (check the number, --repo, and 'gh auth status')`);
  const info = JSON.parse(meta.stdout) as {
    title?: string; body?: string; headRefName?: string; baseRefName?: string; headRefOid?: string; url?: string;
  };
  const title = info.title || "";
  const body = info.body || "";
  const head = info.headRefName || "";
  const headSha = info.headRefOid || "";
  const base = info.baseRefName || "";
  const url = info.url || "";
  if (!repo) {
    const fromUrl = /https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//.exec(url);
    repo = fromUrl ? fromUrl[1] : url;
  }

  const out = options.out || join(process.cwd(), "fixbrief-ai-out", `pr-${pr}`);
  mkdirSync(out, { recursive: true });

  console.log(`  ${repo} #${pr}: ${title}`);
  console.log(`  ${head} -> ${base}`);

  // Fetch the diff. 'gh pr diff' is limited by GitHub's API (about 300 files /
  // 20k lines); fall back to a local git diff when you're inside a clone.
  const diffPath = join(out, "pr.diff");
  const diffErrPath = join(out, "gh-diff.err");
  const fetched = runGhToFile(["pr", "diff", pr, ...repoArgs], diffPath);
  writeFileSync(diffErrPath, fetched.stderr);
  if (fetched.status !== 0) {
    console.log(`  gh pr diff failed: ${fetched.stderr.slice(0, 200)}`);
    if (run("git", ["rev-parse", "--git-dir"]).status === 0) {
      console.log("  falling back to a local git diff (needs 'origin' to be this repo) ...");
      if (run("git", ["fetch", "--quiet", "origin", `pull/${pr}/head:refs/fixbrief-ai/pr-${pr}`]).status !== 0) {
        die("git fetch of the PR head failed");
      }
      if (run("git", ["fetch", "--quiet", "origin", base]).status !== 0) {
        die(`git fetch of base branch '${base}' failed`);
      }
      const diff = runToFile(
        "git", ["diff", "--no-color", `origin/${base}...refs/fixbrief-ai/pr-${pr}`], diffPath,
      );
      if (diff.status !== 0) {
        process.stderr.write(diff.stderr);
        return diff.status;
      }
    } else {
      die(`could not fetch the diff; run this inside a clone of ${repo} to enable the git fallback`);
    }
  }
  console.log(`  diff: ${statSync(diffPath).size} bytes`);

  // --post submits one review whose body carries the overview, exactly like the
  // GitHub Action. No progress comment is created; progress stays in this log.
  if (post && !dryRun) {
    if (!process.env.GH_TOKEN) {
      const token = runGh(["auth", "token"]);
      process.env.GH_TOKEN = token.status === 0 ? token.stdout.trim() : "";
    }
  }

  const engineArgs = [
    "--diff", diffPath, "--out-dir", out,
    "--title", title, "--body", body, "--pr", pr, "--repo", repo, "--head", head, "--base", base,
  ];
  if (dryRun) engineArgs.push("--dry-run");

  console.log("");
  const code = runNodeScript(ENGINE, engineArgs);
  if (code !== 0) die(`review failed (exit ${code}); see output above`);
  if (dryRun) return 0;

  const reviewPath = join(out, "review.md");
  const briefPath = join(out, "fix-brief.md");
  const targetsPath = join(out, "fix-brief-targets.json");
  console.log("");
  console.log("================ review ================");
  process.stdout.write(readFileSync(reviewPath, "utf8"));
  console.log("========================================");
  console.log("");
  console.log(`Review:     ${reviewPath}`);
  if (existsSync(briefPath)) console.log(`Fix brief:  ${briefPath}`);

  if (post) {
    const payloadPath = join(out, "review-payload.json");
    if (!existsSync(payloadPath) || statSync(payloadPath).size === 0) {
      die("review-payload.json is missing; cannot post");
    }

    // Same posting path as the GitHub Action: threads, file comments, and the review
    // whose body carries the overview. opened (not synchronize) so an explicit --post
    // still publishes a review when every finding already has an open thread.
    console.log("Posting the review...");
    const result = postReview({ outDir: out, repo, prNumber: pr, headSha, prAction: "opened" });
    const reviewId = result.reviewId;

    if (existsSync(briefPath) && existsSync(targetsPath)) {
      const attachArgs: Record<string, string> = {
        brief: briefPath, targets: targetsPath, comments: join(out, "posted-comments.json"),
      };
      const checklistPath = join(out, "checklist-comment.json");
      if (existsSync(checklistPath)) attachArgs.checklist = checklistPath;
      if (runAttachReplies(attachArgs) !== 0) die("attach-replies failed");
    }

    // Secret gists are unlisted but reachable by anyone with the URL; unlike the
    // Action's artifacts they do not inherit the repository's access controls, so
    // private-repo findings leave those controls.
    let briefUrl = "";
    if (existsSync(briefPath)) {
      console.log("Uploading fix-brief.md as a secret gist...");
      let gistDir: string;
      try {
        gistDir = mkdtempSync(join(tmpdir(), "fixbrief-ai-gist-"));
      } catch {
        die("mktemp failed");
      }
      try {
        const gistCopy = join(gistDir, `fix-brief-pr-${pr}.md`);
        copyFileSync(briefPath, gistCopy);
        const gist = runGh([
          "gist", "create", "--desc", `FixBrief AI fix brief for ${repo} PR #${pr}`, gistCopy,
        ]);
        if (gist.status !== 0) die("failed to create gist for fix-brief.md");
        const gistOut = gist.stdout.replace(/\n+$/, "");
        briefUrl = gistOut.split(/\r?\n/).filter((line) => /^https:\/\/gist\.github\.com\//.test(line)).pop() ?? "";
        if (!briefUrl) die(`gh gist create did not print a gist URL (got: ${gistOut})`);
        writeFileSync(join(out, "fix-brief-url.txt"), `${briefUrl}\n`);
        console.log(`Fix brief gist: ${briefUrl}`);
      } finally {
        rmSync(gistDir, { recursive: true, force: true });
      }
    }

    // Build the overview, then submit it as the review body (Copilot-style). Issue
    // comments appear only as fallbacks: a create-review failure already posted one in
    // postReview (PATCH it with the final body), a submit failure is handled inside
    // submitReview, and rounds with no line comments create the review directly (or
    // publish the same overview as a fallback issue comment if that creation fails).
    const flowOptions = {
      outDir: out,
      repo,
      pr,
      reviewId,
      briefUrl,
      payloadPath: resolvePayloadPath(out, payloadPath),
      embedChecklist: result.fallback,
    };
    buildOverview(flowOptions);
    if (reviewId) {
      const status = submitReview(flowOptions);
      if (status === "error") {
        console.log(`warning: keeping pending review ${reviewId} (its findings are only visible to you)`);
      }
    } else {
      const body = readJsonFile<{ body?: string }>(join(out, "overview-comment.json")).body ?? "";
      if (result.fallback) {
        if (!postFallbackComment(out, repo, pr, body)) die("could not publish the review comment");
      } else if (!publishBodyOnlyReview(flowOptions)) {
        die("could not publish the review comment");
      }
    }
    console.log(`Posted the review to ${url}`);
  } else {
    if (existsSync(briefPath) && existsSync(targetsPath)) {
      const postedCommentsPath = join(out, "posted-comments.json");
      writeFileSync(postedCommentsPath, "[]\n");
      if (runAttachReplies({ brief: briefPath, targets: targetsPath, comments: postedCommentsPath }) !== 0) {
        die("attach-replies failed");
      }
    }
    console.log("Not posted (re-run with --post to publish the review).");
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    if (error instanceof SilentExit) {
      process.exitCode = error.code;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.error(error instanceof DieError ? `error: ${message}` : message);
      process.exitCode = 1;
    }
  }
}
