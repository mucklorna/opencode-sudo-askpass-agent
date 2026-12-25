# Contributing

Thank you for considering a contribution to `@mucklorna/opencode-sudo-askpass-agent`!

## Development setup

Prerequisites: **Bun ≥ 1.4** and a POSIX shell (`/bin/sh`; on Windows the differential shell
suite probes Git Bash automatically).

```sh
git clone https://github.com/mucklorna/opencode-sudo-askpass-agent.git
cd opencode-sudo-askpass-agent
bun install
bun test            # unit + differential shim tests + wiring tests
bun run test:coverage
bun run typecheck
```

- The differential suite renders the real `/bin/sh` shim and runs it against stub
  `sudo`/`guard`/`askpass` programs; it is skipped automatically when no POSIX shell is found.
  Use `OC_TEST_SHELL=/path/to/sh` to override the discovery.
- Linux-only wiring tests are skipped on non-Linux hosts; run them on Linux (CI or WSL) before
  changing install/teardown logic.

## Ground rules

- Keep the runtime dependency surface at `@opencode/plugin` only.
- The secret (`OPENCODE_SUDO_ASKPASS_PASSWORD`) must never appear in diagnostics, RPC payloads,
  generated scripts (it is read from the environment at call time), logs or tests.
- Every behavior change comes with a test; the differential suite is the source of truth for
  shim ↔ `classifySudoArgs` parity.
- Conventional Commits; commits are signed off (`git commit -s`).
- Follow GitHub flow: `main` is the only long-lived branch. Create short-lived branches from
  `main` and open a pull request into `main`; use **Squash and merge** and delete the branch
  after merge. Direct pushes are rejected, commits must be GPG-signed
  (`git config commit.gpgsign true`), and the required checks (`test (ubuntu-latest)`,
  `test (windows-latest)`, `workflows`) must pass on an up-to-date branch. The `main`
  ruleset also requires signed commits, linear history and resolved review threads.
- Dependabot updates (including majors and GitHub Actions) target `main` and are auto-merged
  once the required checks pass. The config lives in `.github/dependabot.yml`, auto-merge in
  `.github/workflows/dependabot-auto-merge.yml`.
- Release tags are protected against deletion and force-pushes.

## Releases

Releases are cut by [release-please](https://github.com/googleapis/release-please) from
Conventional Commit messages; a `v*` tag triggers the publish workflow (npm trusted publishing
via OIDC, cosign-signed artifacts and GitHub build-provenance attestation). Do not push version
bumps by hand — open a regular PR and let release-please assemble the release.

- PR titles are validated as Conventional Commits by the required `workflows` CI job; since
  `main` uses squash-merge, the PR title becomes the commit message release-please sees.
- `feat` bumps minor, `fix` and `docs` bump patch; `chore`, `ci`, `refactor`, `test`, `build`,
  `style` are hidden from releases.
- Release automation needs no secrets. `GITHUB_TOKEN` cannot trigger `pull_request` workflows
  for a release PR it created, so `release-please.yml` dispatches `ci.yml` on the release PR
  branch via `workflow_dispatch`, waits for the required checks, merges the release PR, runs
  release-please again to create the tag/release, and dispatches `publish.yml` on that tag.
- Dependabot PRs are armed for auto-merge by `dependabot-auto-merge.yml` after CI passes
  (`workflow_run`, no PR code checkout); required checks still gate the merge.
