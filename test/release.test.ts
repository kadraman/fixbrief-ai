import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type RunResult } from "../src/shell.ts";
import {
  buildReleaseFiles, compareVersions, parseArgs, prepareRelease, releaseBranch, renderChangelog,
  renderDecisions, repoFromRemote, versionParts, type ReleaseOptions, type ReleaseRunner,
} from "../scripts/release.ts";

interface Fixture {
  temp: string;
  root: string;
  origin: string;
  baseSha: string;
  calls: Array<{ command: string; args: string[] }>;
  logs: string[];
  runner: ReleaseRunner;
  ci: { status: string; conclusion: string };
  releaseExists: boolean;
  releaseError: string;
  pushRemoteUrl: string;
  engineVersion: string;
  prBody: string;
  onNpm: (() => void) | undefined;
  options: (overrides?: Partial<ReleaseOptions>) => ReleaseOptions;
  deps: () => { root: string; runner: ReleaseRunner; log: (message: string) => void; now: () => Date };
}

function git(cwd: string, args: string[]): string {
  const result = run("git", args, { cwd });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function createFixture(t: TestContext): Fixture {
  const temp = mkdtempSync(join(tmpdir(), "fixbrief-release-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repo");
  const origin = join(temp, "origin.git");
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.3.0", private: true }, null, 2) + "\n");
  writeFileSync(join(root, "CHANGELOG.md"), `# Changelog

Notable changes. Versions are tagged in git (\`v1.0.0\` – \`v1.3.0\`, plus a floating \`v1\` tag).

## [Unreleased]

### Added

- Draft pull request skipping.

## [v1.3.0] - 2026-12-24

### Added

- Token accounting.
`);
  writeFileSync(join(root, "SECURITY.md"), "The latest release (currently v1.3.0) receives security fixes.\n");
  writeFileSync(join(root, "docs", "decisions.md"), `# Decisions

## 13. Draft pull requests

- **Introduced:** Unreleased (post-v1.3.0).
- **Decision:** Skip drafts.

## 12. Pricing

- **Introduced:** v1.3.0 (2026-12-24).
`);
  writeFileSync(join(root, "src", "fixbrief-ai.ts"), "console.log('fixture');\n");
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Release Test"]);
  git(root, ["config", "user.email", "release@example.test"]);
  git(root, ["add", "--", "package.json", "CHANGELOG.md", "SECURITY.md", "docs/decisions.md", "src/fixbrief-ai.ts"]);
  git(root, ["commit", "-m", "Initial fixture"]);
  git(root, ["init", "--bare", origin]);
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["remote", "add", "origin", origin]);
  git(root, ["push", "-u", "origin", "main"]);
  git(root, ["tag", "-a", "v1", "-m", "v1"]);
  git(root, ["push", "origin", "refs/tags/v1:refs/tags/v1"]);
  git(root, ["fetch", "origin"]);
  const baseSha = git(root, ["rev-parse", "HEAD"]);
  const calls: Array<{ command: string; args: string[] }> = [];
  const logs: string[] = [];
  const fixture: Fixture = {
    temp,
    root,
    origin,
    baseSha,
    calls,
    logs,
    ci: { status: "completed", conclusion: "success" },
    releaseExists: false,
    releaseError: "release not found",
    pushRemoteUrl: "https://github.com/owner/repo.git",
    engineVersion: "1.4.0",
    prBody: "",
    onNpm: undefined,
    runner: () => ({ status: 1, stdout: "", stderr: "not initialized" }),
    options: (overrides = {}) => ({
      version: "1.4.0",
      baseSha,
      date: "2026-12-27",
      dryRun: true,
      repo: "owner/repo",
      ...overrides,
    }),
    deps: () => ({
      root,
      runner: fixture.runner,
      log: (message) => logs.push(message),
      now: () => new Date("2026-12-27T12:00:00.000Z"),
    }),
  };
  fixture.runner = (command, args, options): RunResult => {
    calls.push({ command, args: [...args] });
    if (command === "gh") {
      if (args[0] === "auth" && args[1] === "status") return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "run" && args[1] === "list") {
        return {
          status: 0,
          stdout: JSON.stringify([{
            headSha: baseSha,
            status: fixture.ci.status,
            conclusion: fixture.ci.conclusion,
            url: "https://example.test/ci/1",
          }]),
          stderr: "",
        };
      }
      if (args[0] === "release" && args[1] === "view") {
        return fixture.releaseExists
          ? { status: 0, stdout: "existing release\n", stderr: "" }
          : { status: 1, stdout: "", stderr: `${fixture.releaseError}\n` };
      }
      if (args[0] === "pr" && args[1] === "create") {
        const bodyIndex = args.indexOf("--body-file");
        fixture.prBody = readFileSync(args[bodyIndex + 1], "utf8");
        return { status: 0, stdout: "https://example.test/pull/1\n", stderr: "" };
      }
      return { status: 2, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    }
    if (command === "npm" || command === "npm.cmd") {
      fixture.onNpm?.();
      return { status: 0, stdout: "fixture tests passed\n", stderr: "" };
    }
    if (command === process.execPath) {
      return { status: 0, stdout: `${fixture.engineVersion}\n`, stderr: "" };
    }
    if (command === "git" && args[0] === "remote" && args[1] === "get-url") {
      const url = args.includes("--push") ? fixture.pushRemoteUrl : "https://github.com/owner/repo.git";
      return { status: 0, stdout: `${url}\n`, stderr: "" };
    }
    return run(command, args, options);
  };
  return fixture;
}

function remoteSha(fixture: Fixture, ref: string): string {
  return git(fixture.root, ["ls-remote", "origin", ref]).split(/\s+/)[0] ?? "";
}

test("release argument and version parsing is strict", () => {
  assert.deepEqual(versionParts("1.4.0"), [1, 4, 0]);
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("1.4.0", "1.4.0"), 0);
  assert.equal(releaseBranch("1.4.0"), "release/v1-4-0");
  assert.deepEqual(
    parseArgs(["prepare", "--version", "1.4.0", "--base-sha", "a".repeat(40), "--date", "2026-12-27", "--dry-run"]),
    { version: "1.4.0", baseSha: "a".repeat(40), date: "2026-12-27", dryRun: true },
  );
  assert.throws(() => parseArgs(["prepare", "--version", "1.4.0"]), /--base-sha is required/);
  assert.throws(() => parseArgs(["prepare", "--version", "v1.4.0", "--dry-run"]), /invalid version/);
  assert.throws(() => parseArgs(["prepare", "--version", "1.4.0", "--date", "2026-02-30", "--dry-run"]), /real YYYY-MM-DD/);
  assert.throws(() => parseArgs(["publish", "--version", "1.4.0"]), /Usage:/);
});

test("GitHub remote parsing accepts common URL forms and rejects other hosts", () => {
  assert.equal(repoFromRemote("https://github.com/owner/repo.git"), "owner/repo");
  assert.equal(repoFromRemote("git@github.com:owner/repo.git"), "owner/repo");
  assert.equal(repoFromRemote("ssh://git@github.com/owner/repo.git"), "owner/repo");
  assert.throws(() => repoFromRemote("https://example.com/owner/repo.git"), /not a GitHub/);
});

test("release document rendering updates every version surface", () => {
  const changelog = renderChangelog(`# Changelog

Versions are tagged in git (\`v1.0.0\` – \`v1.3.0\`, plus \`v1\`).

## [Unreleased]

### Changed

- Draft behavior.

## [v1.3.0] - 2026-12-24
`, "1.3.0", "1.4.0", "2026-12-27");
  assert.match(changelog, /`v1\.0\.0` – `v1\.4\.0`/);
  assert.match(changelog, /## \[Unreleased\]\n\n## \[v1\.4\.0\] - 2026-12-27\n\n### Changed/);
  assert.match(changelog, /## \[v1\.3\.0\] - 2026-12-24/);
  const decisions = renderDecisions("- **Introduced:** Unreleased (post-v1.3.0; #32).\n", "1.3.0", "1.4.0", "2026-12-27");
  assert.equal(decisions, "- **Introduced:** v1.4.0 (2026-12-27; #32).\n");
  assert.throws(() => renderChangelog("## [Unreleased]\n\n## [v1.3.0] - 2026-12-24\n", "1.3.0", "1.4.0", "2026-12-27"), /release range/);
});

test("dry-run performs preflight without changing files, refs, or remote state", (t) => {
  const fixture = createFixture(t);
  const paths = ["package.json", "CHANGELOG.md", "SECURITY.md", "docs/decisions.md"];
  const before = paths.map((path) => readFileSync(join(fixture.root, path), "utf8"));
  const result = prepareRelease(fixture.options(), fixture.deps());
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.files, paths);
  assert.equal(git(fixture.root, ["branch", "--show-current"]), "main");
  assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), fixture.baseSha);
  assert.deepEqual(paths.map((path) => readFileSync(join(fixture.root, path), "utf8")), before);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && ["switch", "add", "commit", "push", "tag"].includes(call.args[0])), false);
  assert.equal(fixture.calls.some((call) => call.command === "npm" || call.command === process.execPath), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "pr"), false);
  assert.match(fixture.logs.join("\n"), /no files, branches, commits, tags, releases, or pushes were changed/);
  assert.match(fixture.logs.join("\n"), /leave v1\.4\.0 creation, the floating v1 move, and GitHub Release publishing manual/);
});

test("preflight rejects a dirty checkout before GitHub calls", (t) => {
  const fixture = createFixture(t);
  writeFileSync(join(fixture.root, "dirty.txt"), "dirty\n");
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /checkout is dirty/);
  assert.equal(fixture.calls.some((call) => call.command === "gh"), false);
});

test("preflight rejects a stale base SHA", (t) => {
  const fixture = createFixture(t);
  assert.throws(
    () => prepareRelease(fixture.options({ baseSha: "0".repeat(40) }), fixture.deps()),
    /HEAD .* does not match requested base/,
  );
});

test("preflight rejects a repository that does not match origin", (t) => {
  const fixture = createFixture(t);
  assert.throws(
    () => prepareRelease(fixture.options({ repo: "other/repo" }), fixture.deps()),
    /--repo other\/repo does not match origin owner\/repo/,
  );
  assert.equal(fixture.calls.some((call) => call.command === "gh"), false);
});

test("preflight rejects a mismatched push URL and an ambiguous release lookup", (t) => {
  const fixture = createFixture(t);
  fixture.pushRemoteUrl = "https://github.com/other/repo.git";
  assert.throws(
    () => prepareRelease(fixture.options(), fixture.deps()),
    /origin push URL other\/repo does not match fetch URL owner\/repo/,
  );
  assert.equal(fixture.calls.some((call) => call.command === "gh"), false);
  fixture.pushRemoteUrl = "https://github.com/owner/repo.git";
  fixture.releaseError = "repository not found";
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /could not verify that GitHub Release/);
});

test("preflight rejects failed CI and existing releases", (t) => {
  const fixture = createFixture(t);
  fixture.ci.conclusion = "failure";
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /CI .* is not green/);
  fixture.ci.conclusion = "success";
  fixture.releaseExists = true;
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /GitHub Release v1\.4\.0 already exists/);
});

test("preflight rejects local and remote target tags", (t) => {
  const fixture = createFixture(t);
  git(fixture.root, ["tag", "-a", "v1.4.0", "-m", "v1.4.0"]);
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /local tag v1\.4\.0 already exists/);
  git(fixture.root, ["push", "origin", "refs/tags/v1.4.0:refs/tags/v1.4.0"]);
  git(fixture.root, ["tag", "-d", "v1.4.0"]);
  assert.throws(() => prepareRelease(fixture.options(), fixture.deps()), /remote tag v1\.4\.0 already exists/);
});

test("real prepare updates documents and pushes only a no-track release branch", (t) => {
  const fixture = createFixture(t);
  const result = prepareRelease(fixture.options({ dryRun: false }), fixture.deps());
  const branch = "release/v1-4-0";
  const head = git(fixture.root, ["rev-parse", "HEAD"]);
  assert.equal(result.pullRequestUrl, "https://example.test/pull/1");
  assert.equal(git(fixture.root, ["branch", "--show-current"]), branch);
  assert.notEqual(head, fixture.baseSha);
  assert.equal(git(fixture.root, ["rev-parse", "main"]), fixture.baseSha);
  assert.equal(remoteSha(fixture, "refs/heads/main"), fixture.baseSha);
  assert.equal(remoteSha(fixture, `refs/heads/${branch}`), head);
  assert.equal(remoteSha(fixture, "refs/tags/v1.4.0"), "");
  const upstream = run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: fixture.root });
  assert.notEqual(upstream.status, 0);
  const push = fixture.calls.find((call) => call.command === "git" && call.args[0] === "push");
  assert.deepEqual(push?.args, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "tag"), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "release" && call.args[1] !== "view"), false);
  assert.equal(JSON.parse(readFileSync(join(fixture.root, "package.json"), "utf8")).version, "1.4.0");
  assert.match(readFileSync(join(fixture.root, "CHANGELOG.md"), "utf8"), /## \[v1\.4\.0\] - 2026-12-27/);
  assert.match(readFileSync(join(fixture.root, "SECURITY.md"), "utf8"), /currently v1\.4\.0/);
  assert.match(readFileSync(join(fixture.root, "docs", "decisions.md"), "utf8"), /\*\*Introduced:\*\* v1\.4\.0 \(2026-12-27\)/);
  assert.match(fixture.prBody, /Release preparation only/);
  assert.match(fixture.prBody, /remain manual steps/);
});

test("real prepare refuses unexpected test-generated files before commit or push", (t) => {
  const fixture = createFixture(t);
  fixture.onNpm = () => writeFileSync(join(fixture.root, "unexpected.txt"), "unexpected\n");
  assert.throws(() => prepareRelease(fixture.options({ dryRun: false }), fixture.deps()), /unexpected release diff/);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "commit"), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "pr"), false);
});

test("real prepare refuses to push when remote main moves during verification", (t) => {
  const fixture = createFixture(t);
  fixture.onNpm = () => {
    const other = join(fixture.temp, "other");
    git(fixture.temp, ["clone", fixture.origin, other]);
    git(other, ["config", "user.name", "Other Maintainer"]);
    git(other, ["config", "user.email", "other@example.test"]);
    writeFileSync(join(other, "other.txt"), "new main commit\n");
    git(other, ["add", "--", "other.txt"]);
    git(other, ["commit", "-m", "Move main"]);
    git(other, ["push", "origin", "main"]);
  };
  assert.throws(() => prepareRelease(fixture.options({ dryRun: false }), fixture.deps()), /remote main moved/);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "push"), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "pr"), false);
});

test("real prepare refuses a replacement v1 tag object with the same target", (t) => {
  const fixture = createFixture(t);
  fixture.onNpm = () => {
    const other = join(fixture.temp, "other");
    git(fixture.temp, ["clone", fixture.origin, other]);
    git(other, ["config", "user.name", "Other Maintainer"]);
    git(other, ["config", "user.email", "other@example.test"]);
    git(other, ["tag", "-a", "-f", "v1", "-m", "Replacement tag object", fixture.baseSha]);
    assert.equal(git(other, ["rev-parse", "v1^{}"]), fixture.baseSha);
    git(other, ["push", "--force", "origin", "refs/tags/v1:refs/tags/v1"]);
  };
  assert.throws(() => prepareRelease(fixture.options({ dryRun: false }), fixture.deps()), /floating v1 moved/);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "push"), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "pr"), false);
});

test("real prepare refuses a target tag created during verification", (t) => {
  const fixture = createFixture(t);
  fixture.onNpm = () => git(fixture.root, ["tag", "v1.4.0"]);
  assert.throws(() => prepareRelease(fixture.options({ dryRun: false }), fixture.deps()), /local tag v1\.4\.0 already exists/);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "push"), false);
  assert.equal(fixture.calls.some((call) => call.command === "gh" && call.args[0] === "pr"), false);
});

test("real prepare rejects an engine version mismatch before commit", (t) => {
  const fixture = createFixture(t);
  fixture.engineVersion = "1.3.0";
  assert.throws(() => prepareRelease(fixture.options({ dryRun: false }), fixture.deps()), /engine version check failed/);
  assert.equal(remoteSha(fixture, "refs/heads/release/v1-4-0"), "");
  assert.equal(fixture.calls.some((call) => call.command === "git" && call.args[0] === "commit"), false);
});

test("buildReleaseFiles rejects downgrades and stale document stamps", (t) => {
  const fixture = createFixture(t);
  assert.throws(() => buildReleaseFiles(fixture.root, "1.2.0", "2026-12-27"), /must be newer/);
  assert.throws(() => buildReleaseFiles(fixture.root, "2.0.0", "2026-12-27"), /only the floating v1 release line/);
  writeFileSync(join(fixture.root, "SECURITY.md"), "currently v1.2.0\n");
  assert.throws(() => buildReleaseFiles(fixture.root, "1.4.0", "2026-12-27"), /SECURITY\.md/);
});
