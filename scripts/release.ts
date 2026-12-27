#!/usr/bin/env node

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run as runProcess, type RunResult } from "../src/shell.ts";

export class ReleaseError extends Error {}

export interface ReleaseOptions {
  version: string;
  baseSha?: string;
  date?: string;
  dryRun: boolean;
  repo?: string;
}

export interface ReleaseResult {
  dryRun: boolean;
  branch: string;
  tag: string;
  baseSha: string;
  currentVersion: string;
  files: string[];
  pullRequestUrl?: string;
}

export type ReleaseRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; input?: string },
) => RunResult;

export interface ReleaseDeps {
  root: string;
  runner?: ReleaseRunner;
  log?: (message: string) => void;
  now?: () => Date;
}

interface ReleaseFile {
  path: string;
  content: string;
}

interface RemoteState {
  refs: Map<string, string>;
  floatingV1: string;
}

export const RELEASE_USAGE = `Usage:
  node --experimental-strip-types scripts/release.ts prepare --version X.Y.Z [--base-sha SHA] [--date YYYY-MM-DD] [--repo OWNER/NAME] [--dry-run]

Preflight and dry-run are read-only. A real prepare requires --base-sha, creates a
--no-track release branch from that exact main commit, updates release documents,
runs verification, commits, pushes only that branch, and opens a PR against main.

This increment does not create or move tags and does not publish GitHub Releases.`;

function fail(message: string): never {
  throw new ReleaseError(message);
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function versionParts(value: string): [number, number, number] {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) fail(`invalid version '${value}'; expected X.Y.Z`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function releaseBranch(version: string): string {
  const [major, minor, patch] = versionParts(version);
  return `release/v${major}-${minor}-${patch}`;
}

export function parseArgs(argv: string[]): ReleaseOptions {
  const [command, ...rest] = argv;
  if (command !== "prepare") fail(RELEASE_USAGE);
  let version = "";
  let baseSha: string | undefined;
  let date: string | undefined;
  let repo: string | undefined;
  let dryRun = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = (): string => {
      const next = rest[index + 1];
      if (next === undefined) fail(`${arg} needs a value`);
      index++;
      return next;
    };
    switch (arg) {
      case "--version": version = value(); break;
      case "--base-sha": baseSha = value(); break;
      case "--date": date = value(); break;
      case "--repo": repo = value(); break;
      case "--dry-run": dryRun = true; break;
      default: fail(`unknown option: ${arg}`);
    }
  }
  if (!version) fail("--version X.Y.Z is required");
  versionParts(version);
  if (baseSha !== undefined && !/^[0-9a-f]{40}$/.test(baseSha)) fail("--base-sha must be a full lowercase commit SHA");
  if (date !== undefined && !validDate(date)) fail("--date must be a real YYYY-MM-DD date");
  if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail("--repo must be OWNER/NAME");
  if (!dryRun && !baseSha) fail("--base-sha is required for a real prepare; use --dry-run for preflight");
  return { version, ...(baseSha ? { baseSha } : {}), ...(date ? { date } : {}), ...(repo ? { repo } : {}), dryRun };
}

export function repoFromRemote(url: string): string {
  let path = "";
  if (url.startsWith("git@github.com:")) path = url.slice("git@github.com:".length);
  else {
    const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/)(.+)$/.exec(url.trim());
    if (match) path = match[1];
  }
  path = path.replace(/\.git$/, "").replace(/\/+$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(path)) fail(`origin is not a GitHub OWNER/NAME remote: ${url}`);
  return path;
}

export function renderChangelog(text: string, currentVersion: string, nextVersion: string, date: string): string {
  if (!validDate(date)) fail(`invalid release date '${date}'`);
  if (text.includes(`## [v${nextVersion}]`)) fail(`CHANGELOG.md already contains v${nextVersion}`);
  const range = /(`v1\.0\.0` – `)v(\d+\.\d+\.\d+)(`)/.exec(text);
  if (!range || range[2] !== currentVersion) {
    fail(`CHANGELOG.md release range does not match package.json v${currentVersion}`);
  }
  let rendered = text.slice(0, range.index) + `${range[1]}v${nextVersion}${range[3]}` + text.slice(range.index + range[0].length);
  const unreleased = /## \[Unreleased\]\n([\s\S]*?)\n## \[v(\d+\.\d+\.\d+)\] - /.exec(rendered);
  if (!unreleased) fail("CHANGELOG.md needs an Unreleased section followed by a versioned release");
  if (unreleased[2] !== currentVersion) fail(`CHANGELOG.md latest release does not match package.json v${currentVersion}`);
  const body = unreleased[1].trim();
  if (!body) fail("CHANGELOG.md Unreleased section is empty; add release notes for maintainer review");
  const replacement = `## [Unreleased]\n\n## [v${nextVersion}] - ${date}\n\n${body}\n\n## [v${unreleased[2]}] - `;
  rendered = rendered.slice(0, unreleased.index) + replacement + rendered.slice(unreleased.index + unreleased[0].length);
  return rendered;
}

export function renderSecurity(text: string, currentVersion: string, nextVersion: string): string {
  const matches = [...text.matchAll(/currently v(\d+\.\d+\.\d+)/g)];
  if (matches.length !== 1 || matches[0][1] !== currentVersion) {
    fail(`SECURITY.md must contain exactly one 'currently v${currentVersion}' stamp`);
  }
  return text.replace(/currently v\d+\.\d+\.\d+/, `currently v${nextVersion}`);
}

export function renderDecisions(text: string, currentVersion: string, nextVersion: string, date: string): string {
  const rendered = text.replace(
    /^- \*\*Introduced:\*\* Unreleased \(post-v(\d+\.\d+\.\d+)([^)]*)\)\.$/gm,
    (_match, previous: string, suffix: string) => {
      if (previous !== currentVersion) fail(`docs/decisions.md unreleased entry is based on v${previous}, not v${currentVersion}`);
      return `- **Introduced:** v${nextVersion} (${date}${suffix}).`;
    },
  );
  if (/^- \*\*Introduced:\*\* Unreleased/m.test(rendered)) fail("docs/decisions.md contains an unsupported Unreleased entry");
  return rendered;
}

export function buildReleaseFiles(root: string, nextVersion: string, date: string): { currentVersion: string; files: ReleaseFile[] } {
  const packageText = readFileSync(join(root, "package.json"), "utf8");
  const packageJson = JSON.parse(packageText) as { version?: string };
  const currentVersion = packageJson.version ?? "";
  versionParts(currentVersion);
  if (versionParts(currentVersion)[0] !== 1 || versionParts(nextVersion)[0] !== 1) {
    fail("guarded release preparation currently supports only the floating v1 release line");
  }
  if (compareVersions(nextVersion, currentVersion) <= 0) fail(`next version v${nextVersion} must be newer than v${currentVersion}`);
  const candidates = [
    {
      path: "package.json",
      original: packageText,
      content: JSON.stringify({ ...packageJson, version: nextVersion }, null, 2) + "\n",
    },
    {
      path: "CHANGELOG.md",
      original: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
      content: "",
    },
    {
      path: "SECURITY.md",
      original: readFileSync(join(root, "SECURITY.md"), "utf8"),
      content: "",
    },
    {
      path: "docs/decisions.md",
      original: readFileSync(join(root, "docs/decisions.md"), "utf8"),
      content: "",
    },
  ];
  candidates[1].content = renderChangelog(candidates[1].original, currentVersion, nextVersion, date);
  candidates[2].content = renderSecurity(candidates[2].original, currentVersion, nextVersion);
  candidates[3].content = renderDecisions(candidates[3].original, currentVersion, nextVersion, date);
  return {
    currentVersion,
    files: candidates.filter((file) => file.content !== file.original).map(({ path, content }) => ({ path, content })),
  };
}

function remoteRefs(output: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40,64})\t(.+)$/.exec(line);
    if (match) refs.set(match[2], match[1]);
  }
  return refs;
}

function detail(result: RunResult): string {
  return (result.stderr || result.stdout || result.error?.message || "").trim().slice(0, 500);
}

function releasePrBody(version: string, baseSha: string, files: ReleaseFile[]): string {
  return `## Summary

- Prepare v${version} from the reviewed main commit \`${baseSha}\`.
- Update ${files.map((file) => `\`${file.path}\``).join(", ")} through the guarded release helper.

## Type of change

- [ ] Bug fix
- [ ] New feature / enhancement
- [x] Docs / examples
- [x] CI / tooling
- [ ] Breaking change (call out migration notes below)

## Test plan

- [x] \`npm test\` passes
- [x] Manual check: the engine \`--version\` reports \`${version}\`.
- [ ] Maintainer check: review the changelog content and complete final diff.

## Notes

Release preparation only. Creating the annotated version tag, moving the floating \`v1\` tag, and publishing the GitHub Release remain manual steps in \`CONTRIBUTING.md\`.
`;
}

export function prepareRelease(options: ReleaseOptions, deps: ReleaseDeps): ReleaseResult {
  const root = resolve(deps.root);
  const runner = deps.runner ?? runProcess;
  const log = deps.log ?? console.log;
  const date = options.date ?? (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  versionParts(options.version);
  if (!validDate(date)) fail(`invalid release date '${date}'`);
  if (!options.dryRun && !options.baseSha) fail("--base-sha is required for a real prepare");
  const tag = `v${options.version}`;
  const branch = releaseBranch(options.version);
  const invoke = (command: string, args: string[], allowFailure = false): RunResult => {
    const result = runner(command, args, { cwd: root });
    if (!allowFailure && (result.error || result.status !== 0)) {
      fail(`${command} ${args.join(" ")} failed${detail(result) ? `: ${detail(result)}` : ""}`);
    }
    return result;
  };
  const git = (args: string[], allowFailure = false): RunResult => invoke("git", args, allowFailure);
  const gh = (args: string[], allowFailure = false): RunResult => invoke("gh", args, allowFailure);

  const topLevel = git(["rev-parse", "--show-toplevel"]).stdout.trim();
  if (resolve(topLevel) !== root) fail(`release root ${root} does not match git checkout ${topLevel}`);
  if (git(["status", "--porcelain"]).stdout.trim()) fail("checkout is dirty; commit or stash all changes before release preparation");
  if (git(["branch", "--show-current"]).stdout.trim() !== "main") fail("release preparation must start on the local main branch");
  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const baseSha = options.baseSha ?? head;
  if (!/^[0-9a-f]{40}$/.test(baseSha)) fail("base SHA must be a full lowercase commit SHA");
  if (head !== baseSha) fail(`HEAD ${head} does not match requested base ${baseSha}`);
  const originMain = git(["rev-parse", "origin/main"]).stdout.trim();
  if (originMain !== baseSha) fail(`origin/main ${originMain} does not match requested base ${baseSha}; fetch and review first`);
  const remoteUrl = git(["remote", "get-url", "origin"]).stdout.trim();
  const pushUrl = git(["remote", "get-url", "--push", "origin"]).stdout.trim();
  const originRepo = repoFromRemote(remoteUrl);
  const pushRepo = repoFromRemote(pushUrl);
  if (pushRepo !== originRepo) fail(`origin push URL ${pushRepo} does not match fetch URL ${originRepo}`);
  const repo = options.repo ?? originRepo;
  if (repo !== originRepo) fail(`--repo ${repo} does not match origin ${originRepo}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail("repository must be OWNER/NAME");

  const localBranch = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], true);
  if (localBranch.error || localBranch.status > 1) fail(`could not check local branch ${branch}: ${detail(localBranch)}`);
  if (localBranch.status === 0) fail(`local branch ${branch} already exists`);
  const assertLocalTagAbsent = (): void => {
    const localTag = git(["show-ref", "--verify", "--quiet", `refs/tags/${tag}`], true);
    if (localTag.error || localTag.status > 1) fail(`could not check local tag ${tag}: ${detail(localTag)}`);
    if (localTag.status === 0) fail(`local tag ${tag} already exists`);
  };
  assertLocalTagAbsent();

  const readRemote = (): RemoteState => {
    const output = git([
      "ls-remote", "origin",
      "refs/heads/main", `refs/heads/${branch}`,
      `refs/tags/${tag}`, `refs/tags/${tag}^{}`,
      "refs/tags/v1", "refs/tags/v1^{}",
    ]).stdout;
    const refs = remoteRefs(output);
    if (refs.get("refs/heads/main") !== baseSha) fail("remote main moved or does not match the requested base SHA");
    if (refs.has(`refs/heads/${branch}`)) fail(`remote branch ${branch} already exists`);
    if (refs.has(`refs/tags/${tag}`) || refs.has(`refs/tags/${tag}^{}`)) fail(`remote tag ${tag} already exists`);
    const floatingV1 = refs.get("refs/tags/v1^{}") ?? refs.get("refs/tags/v1") ?? "";
    if (!floatingV1) fail("floating v1 tag is missing; refusing to prepare a release");
    return { refs, floatingV1 };
  };
  const initialRemote = readRemote();

  gh(["auth", "status"]);
  const ciRaw = gh([
    "run", "list", "--repo", repo, "--workflow", "ci.yml", "--event", "push", "--branch", "main",
    "--limit", "100", "--json", "headSha,status,conclusion,url",
  ]).stdout;
  let runs: Array<{ headSha?: string; status?: string; conclusion?: string; url?: string }>;
  try {
    runs = JSON.parse(ciRaw) as Array<{ headSha?: string; status?: string; conclusion?: string; url?: string }>;
  } catch {
    fail("could not parse the CI run list returned by gh");
  }
  const ciRun = runs.find((run) => run.headSha === baseSha);
  if (!ciRun) fail(`no ci.yml push run found for main commit ${baseSha}`);
  if (ciRun.status !== "completed" || ciRun.conclusion !== "success") fail(`CI for ${baseSha} is not green`);

  const assertReleaseAbsent = (): void => {
    const existing = gh(["release", "view", tag, "--repo", repo], true);
    if (existing.status === 0) fail(`GitHub Release ${tag} already exists`);
    const message = `${existing.stderr}\n${existing.stdout}`.trim().toLowerCase();
    if (existing.error || message !== "release not found") {
      fail(`could not verify that GitHub Release ${tag} is absent: ${detail(existing)}`);
    }
  };
  assertReleaseAbsent();

  const { currentVersion, files } = buildReleaseFiles(root, options.version, date);
  const result: ReleaseResult = {
    dryRun: options.dryRun,
    branch,
    tag,
    baseSha,
    currentVersion,
    files: files.map((file) => file.path),
  };
  log(`Preflight passed for ${repo} at ${baseSha}; CI is green and ${tag} is unused.`);
  log(`Floating v1 currently resolves to ${initialRemote.floatingV1}.`);

  if (options.dryRun) {
    log("Dry run: no files, branches, commits, tags, releases, or pushes were changed.");
    log(`Would create ${branch} from ${baseSha} with git switch --no-track.`);
    for (const file of files) log(`Would update ${file.path}`);
    log(`Would verify engine version ${options.version}, run npm test, and inspect the final diff.`);
    log(`Would commit and push only refs/heads/${branch}:refs/heads/${branch}, then open a PR against main.`);
    log(`Would leave ${tag} creation, the floating v1 move, and GitHub Release publishing manual.`);
    return result;
  }

  git(["switch", "--no-track", "-c", branch, baseSha]);
  if (git(["branch", "--show-current"]).stdout.trim() !== branch) fail(`failed to switch to ${branch}`);
  const upstream = git(["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`]).stdout.trim();
  if (upstream) fail(`release branch ${branch} inherited upstream ${upstream}`);

  for (const file of files) writeFileSync(join(root, file.path), file.content);
  const engine = invoke(process.execPath, [
    "--experimental-strip-types", join(root, "src", "fixbrief-ai.ts"), "--version",
  ], true);
  if (engine.error || engine.status !== 0 || engine.stdout.trim() !== options.version) {
    fail(`engine version check failed: expected ${options.version}, got ${engine.stdout.trim() || detail(engine)}`);
  }
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const tests = invoke(npmCommand, ["test"], true);
  if (tests.stdout.trim()) log(tests.stdout.trimEnd());
  if (tests.stderr.trim()) log(tests.stderr.trimEnd());
  if (tests.error || tests.status !== 0) fail("npm test failed; release branch was not committed or pushed");
  git(["diff", "--check"]);
  const changed = git(["status", "--porcelain"]).stdout.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3)).sort();
  const expected = files.map((file) => file.path).sort();
  if (JSON.stringify(changed) !== JSON.stringify(expected)) {
    fail(`unexpected release diff [${changed.join(", ")}]; expected only [${expected.join(", ")}]`);
  }
  git(["add", "--", ...expected]);
  git(["commit", "-m", `Prepare ${tag} release`]);
  if (git(["status", "--porcelain"]).stdout.trim()) fail("release commit left a dirty checkout");

  assertLocalTagAbsent();
  const latestRemote = readRemote();
  if (
    latestRemote.refs.get("refs/tags/v1") !== initialRemote.refs.get("refs/tags/v1") ||
    latestRemote.refs.get("refs/tags/v1^{}") !== initialRemote.refs.get("refs/tags/v1^{}") ||
    latestRemote.floatingV1 !== initialRemote.floatingV1
  ) fail("floating v1 moved during preparation; refusing to push");
  assertReleaseAbsent();
  git(["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  const pushedUpstream = git(["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`]).stdout.trim();
  if (pushedUpstream) fail(`release branch unexpectedly has upstream ${pushedUpstream}`);

  const temp = mkdtempSync(join(tmpdir(), "fixbrief-release-"));
  try {
    const bodyPath = join(temp, "pr-body.md");
    writeFileSync(bodyPath, releasePrBody(options.version, baseSha, files));
    const created = gh([
      "pr", "create", "--repo", repo, "--base", "main", "--head", branch,
      "--title", `Prepare ${tag} release`, "--body-file", bodyPath,
    ]);
    result.pullRequestUrl = created.stdout.trim();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  log(`Prepared ${tag} on ${branch}; no tags or GitHub Releases were changed.`);
  if (result.pullRequestUrl) log(`Release PR: ${result.pullRequestUrl}`);
  log("Review the PR, merge it, then follow the manual publish checklist in CONTRIBUTING.md.");
  return result;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(RELEASE_USAGE);
    return;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  prepareRelease(parseArgs(argv), { root });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
