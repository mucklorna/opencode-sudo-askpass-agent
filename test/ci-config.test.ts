import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const dependabot = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
const automation = readFileSync(new URL("../.github/workflows/pr-automation.yml", import.meta.url), "utf8");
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

  test("PR automation runs after CI for Dependabot branches in this repository", () => {
    expect(automation).toMatch(/^  workflow_run:/m);
    expect(automation).not.toMatch(/^  pull_request:/m);
    expect(automation).not.toMatch(/^  pull_request_target:/m);
    expect(automation).toContain("workflows: [CI]");
    expect(automation).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(automation).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(automation).toContain("startsWith(github.event.workflow_run.head_branch, 'dependabot/')");
    expect(automation).not.toContain("release-please--");
    expect(automation).toContain("github.repository == 'mucklorna/opencode-sudo-askpass-agent'");
  });

  test("PR automation verifies PR identity and never checks out PR code", () => {
    expect(automation).toContain("gh pr merge \"$pr\" --repo \"$GITHUB_REPOSITORY\" --squash --delete-branch");
    expect(automation).toContain("dependabot[bot]");
    expect(automation).not.toContain("dependency-group");
    expect(automation).not.toContain("fetch-metadata");
    expect(automation).not.toContain("actions/checkout");
  });

  test("release automation needs no repository secrets and is event-driven", () => {
    for (const workflow of [automation, releasePlease, ci]) {
      expect(workflow).not.toContain("secrets.");
      expect(workflow).not.toContain("actions/create-github-app-token@");
    }
    expect(releasePlease).not.toContain("pull_request_target");
    expect(releasePlease).not.toContain("while [");
    expect(releasePlease).not.toContain("gh pr merge");
  });

  test("release-please dispatches CI for release PRs and hands off publishing", () => {
    expect(releasePlease).toMatch(/^  push:\s*\n\s+branches: \[main\]/m);
    expect(releasePlease).toMatch(/^  workflow_dispatch:\s*$/m);
    expect(releasePlease).toContain("autorelease: pending");
    expect(releasePlease).toContain("steps.release.outputs.pr");
    expect(releasePlease).toContain("gh workflow run ci.yml --repo \"$GITHUB_REPOSITORY\" --ref \"$branch\"");
    expect(releasePlease).toContain("actions/workflows/ci.yml/runs?head_sha=$head");
    expect(releasePlease).toContain("gh workflow run publish.yml");
    expect(releasePlease.match(/googleapis\/release-please-action@/g)?.length).toBe(1);
  });

  test("CI merges tested release PRs and dispatches release-please", () => {
    expect(ci).toMatch(/  release-pr-automation:\s*\n\s+#[\s\S]*?if: >-\s*\n\s+github\.event_name == 'workflow_dispatch' &&\s*\n\s+startsWith\(github\.ref_name, 'release-please--'\)/);
    expect(ci).toContain("needs: [test, workflows]");
    expect(ci).toContain("autorelease: pending");
    expect(ci).toContain("gh pr update-branch \"$pr\" --repo \"$GITHUB_REPOSITORY\"");
    expect(ci).toContain("gh workflow run ci.yml --repo \"$GITHUB_REPOSITORY\" --ref \"$BRANCH\"");
    expect(ci).toContain("gh workflow run release-please.yml --repo \"$GITHUB_REPOSITORY\" --ref main");
  });

  test("PR automation merges Dependabot PRs and dispatches release-please", () => {
    expect(automation).toContain("gh pr update-branch \"$pr\" --repo \"$GITHUB_REPOSITORY\"");
    expect(automation).toContain("gh workflow run ci.yml --repo \"$GITHUB_REPOSITORY\" --ref \"$BRANCH\"");
    expect(automation).toContain("gh workflow run release-please.yml --repo \"$GITHUB_REPOSITORY\" --ref main");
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
