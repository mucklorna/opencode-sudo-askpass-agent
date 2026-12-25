import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const dependabot = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
const autoMerge = readFileSync(new URL("../.github/workflows/dependabot-auto-merge.yml", import.meta.url), "utf8");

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

  test("typecheck runs in the Linux test job without a second install", () => {
    expect(ci).not.toMatch(/^  typecheck:\s*$/m);
    expect(ci).toContain("if: runner.os == 'Linux'");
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

  test("auto-merge runs for every Dependabot pull request in this repository", () => {
    expect(autoMerge).toMatch(/^  pull_request_target:/m);
    expect(autoMerge).not.toMatch(/^  pull_request:/m);
    expect(autoMerge).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");
    expect(autoMerge).toContain("github.repository == 'mucklorna/opencode-sudo-askpass-agent'");
  });

  test("auto-merge covers all Dependabot updates and never checks out PR code", () => {
    expect(autoMerge).toContain("gh pr merge --auto --squash");
    expect(autoMerge).not.toContain("dependency-group");
    expect(autoMerge).not.toContain("fetch-metadata");
    expect(autoMerge).not.toContain("actions/checkout");
  });
});
