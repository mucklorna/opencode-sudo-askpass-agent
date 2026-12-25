import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const dependabot = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
const autoMerge = readFileSync(new URL("../.github/workflows/dependabot-auto-merge.yml", import.meta.url), "utf8");
const releasePlease = readFileSync(new URL("../.github/workflows/release-please.yml", import.meta.url), "utf8");
const releaseConfig = JSON.parse(
  readFileSync(new URL("../release-please-config.json", import.meta.url), "utf8"),
) as { "changelog-sections"?: { type: string; hidden?: boolean }[] };

describe("GitHub flow workflow wiring", () => {
  test("CI runs on pushes to main only", () => {
    expect(ci).toMatch(/branches:\s*\[main\]/);
    expect(ci).not.toContain("develop");
  });

  test("CI runs on pull requests and can be dispatched manually", () => {
    expect(ci).toMatch(/^  pull_request:\s*$/m);
    expect(ci).toMatch(/^  workflow_dispatch:\s*$/m);
  });

  test("manual dispatch does not cancel a branch push CI run", () => {
    expect(ci).toContain("group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}");
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  test("CI runs on Linux only without a separate typecheck job", () => {
    expect(ci).not.toMatch(/^  typecheck:\s*$/m);
    expect(ci).not.toContain("windows-latest");
    expect(ci).not.toContain("matrix:");
    expect(ci).toMatch(/  test:\s*\n\s+timeout-minutes: 15\s*\n\s+runs-on: ubuntu-latest/);
    expect(ci).toContain("bun test --coverage");
    expect(ci).toContain("bun run typecheck");
    expect(ci.match(/bun install --frozen-lockfile/g)?.length).toBe(1);
  });

  test("workflow and dependency-review jobs run on the slim runner", () => {
    expect(ci).toMatch(/  workflows:\s*\n\s+timeout-minutes: 10\s*\n\s+runs-on: ubuntu-slim/);
    expect(ci).toMatch(/  dependency-review:\s*\n\s+if: github\.event_name == 'pull_request'\s*\n\s+timeout-minutes: 10\s*\n\s+runs-on: ubuntu-slim/);
  });

  test("Dependabot targets the default branch", () => {
    expect(dependabot).not.toContain("target-branch");
  });

  test("Dependabot keeps routine dev updates separate from dev majors", () => {
    expect(dependabot).toMatch(
      /development-minor:\s*\n\s+dependency-type:\s*development\s*\n\s+update-types:\s*\[\s*"minor",\s*"patch"\s*\]/,
    );
    expect(dependabot).toMatch(
      /development-major:\s*\n\s+dependency-type:\s*development\s*\n\s+update-types:\s*\[\s*"major"\s*\]/,
    );
  });

  test("publish uses a relative tarball path and disables bun caching", () => {
    const publish = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
    expect(publish).toContain("TARBALL=$(ls ./dist/*.tgz)");
    expect(publish).toContain("no-cache: true");
  });

  test("auto-merge runs after CI for Dependabot pull requests in this repository", () => {
    expect(autoMerge).toMatch(/^  workflow_run:/m);
    expect(autoMerge).not.toMatch(/^  pull_request:/m);
    expect(autoMerge).not.toMatch(/^  pull_request_target:/m);
    expect(autoMerge).toContain("workflows: [CI]");
    expect(autoMerge).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(autoMerge).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(autoMerge).toContain("startsWith(github.event.workflow_run.head_branch, 'dependabot/')");
    expect(autoMerge).toContain("github.repository == 'mucklorna/opencode-sudo-askpass-agent'");
  });

  test("auto-merge covers all Dependabot updates and never checks out PR code", () => {
    expect(autoMerge).toContain("gh pr merge --auto --squash");
    expect(autoMerge).not.toContain("dependency-group");
    expect(autoMerge).not.toContain("fetch-metadata");
    expect(autoMerge).not.toContain("actions/checkout");
  });

  test("release automation needs no repository secrets", () => {
    expect(autoMerge).not.toContain("secrets.");
    expect(autoMerge).not.toContain("actions/create-github-app-token@");
    expect(releasePlease).not.toContain("secrets.");
    expect(releasePlease).not.toContain("actions/create-github-app-token@");
    expect(releasePlease).not.toContain("pull_request_target");
  });

  test("release-please tests, merges, and finalizes release PRs with GITHUB_TOKEN", () => {
    expect(releasePlease).toMatch(/^  push:\s*\n\s+branches: \[main\]/m);
    expect(releasePlease).toMatch(/^  workflow_dispatch:\s*$/m);
    expect(releasePlease).toContain("autorelease: pending");
    expect(releasePlease).toContain("steps.release.outputs.pr");
    expect(releasePlease).toContain("gh workflow run ci.yml --repo \"$GITHUB_REPOSITORY\" --ref \"$branch\"");
    expect(releasePlease).toContain("actions/workflows/ci.yml/runs?head_sha=$head");
    expect(releasePlease).toContain("gh pr checks \"$pr\" --repo \"$GITHUB_REPOSITORY\" --required");
    expect(releasePlease).toContain("gh pr merge \"$pr\" --repo \"$GITHUB_REPOSITORY\" --squash --delete-branch");
    expect(releasePlease).toContain("gh pr update-branch \"$pr\" --repo \"$GITHUB_REPOSITORY\"");
    expect(releasePlease).toContain("id: release-finalize");
    expect(releasePlease).toContain("gh workflow run publish.yml");
    expect(releasePlease.match(/googleapis\/release-please-action@/g)?.length).toBe(2);
  });

  test("docs commits are release-worthy alongside feat and fix", () => {
    const visible = (releaseConfig["changelog-sections"] ?? [])
      .filter((s) => s.hidden !== true)
      .map((s) => s.type);
    expect(visible).toEqual(expect.arrayContaining(["feat", "fix", "docs"]));
    expect(visible).not.toContain("ci");
  });

  test("CI validates Conventional Commit PR titles in the required workflows job", () => {
    expect(ci).toContain("Validate Conventional Commit PR title");
    expect(ci).toContain("github.event.pull_request.title");
  });
});
