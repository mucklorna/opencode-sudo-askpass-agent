# @mucklorna/opencode-sudo-askpass-agent

[![CI](https://github.com/mucklorna/opencode-sudo-askpass-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/mucklorna/opencode-sudo-askpass-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![OpenCode plugin](https://img.shields.io/badge/opencode-plugin-blue)](https://opencode.ai/docs/plugins/)
[![npm version](https://img.shields.io/npm/v/@mucklorna/opencode-sudo-askpass-agent)](https://www.npmjs.com/package/@mucklorna/opencode-sudo-askpass-agent)
[![npm downloads](https://img.shields.io/npm/dw/@mucklorna/opencode-sudo-askpass-agent)](https://www.npmjs.com/package/@mucklorna/opencode-sudo-askpass-agent)
[![Tests](https://img.shields.io/badge/tests-69%20passing-brightgreen)](test)
[![Coverage](https://img.shields.io/badge/coverage-100%25-brightgreen)](bunfig.toml)
[![OpenCode 2.6+](https://img.shields.io/badge/OpenCode-2.6%2B-blue)](https://opencode.ai/docs/)
[![Runtime: Bun >=1.4](https://img.shields.io/badge/runtime-Bun%20%3E%3D1.4-black?logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](package.json)
[![Platform: Linux](https://img.shields.io/badge/platform-Linux-fcc624?logo=linux&logoColor=black)](#requirements)
[![Zero prompt footprint](https://img.shields.io/badge/prompt%20footprint-zero-blueviolet)](#how-it-works)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196?logo=conventionalcommits&logoColor=white)](https://conventionalcommits.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Passwordless `sudo` for [OpenCode](https://opencode.ai) agent sessions on Linux — with zero prompt footprint.**

This OpenCode plugin lets the agent run `sudo` without ever asking the user for a password, while
adding **nothing** to the system prompt or the tool list. The agent just runs `sudo ...` and it works.

It is a thin, defensive wrapper around the real `sudo` and the `sudo-askpass-agent` companion: a
per-session `PATH` shim that supplies the password through `SUDO_ASKPASS`, guards against locking
yourself out with `pam_faillock`, and keeps the secret out of arguments, logs and files.

> **Platform:** Linux only. On Windows and macOS both plugin parts are complete no-ops.

## How it works

```text
~/.config/opencode/.env (600) ──@mucklorna/opencode-env-loader──► shell env snapshot
                                                     │
shell.create.before hook (Linux only)                │
  lazy mkdtemp 0700: <runtime>/sudo + <runtime>/askpass-helper
  prepend <runtime> to event.env.PATH ───────────────┘
        │
shell tool: `sudo ...`
        ▼
<runtime>/sudo shim
  1. parse options        reject -S/-E, pass through -n/-h/-V, otherwise auth path
  2. circuit breaker      refuse if <runtime>/breaker exists
  3. secret preflight     env set & non-empty → ok
                          env set & empty     → error, no fallback
                          env not set         → fallback helper + pass file must be ready
  4. helper check         askpass helper must be executable
  5. guard                sudo-faillock-guard --min 3 (fail-closed if absent)
  6. run sudo             SUDO_ASKPASS=<runtime>/askpass-helper
                          OPENCODE_SUDO_ASKPASS_ONCE=once.<pid>.<time>
                          "$REAL_SUDO" -A "$@"
  7. headroom after       if after < before → create <runtime>/breaker
```

Differences from the pi version this was ported from:

- **Env delivery via the shell hook.** OpenCode shell children receive a prepared env snapshot;
  `process.env` mutations from a plugin never reach them. The shim's runtime dir is prepended to
  `event.env.PATH` (case-insensitively) per shell call, and the secret is read from the same
  snapshot — `process.env` of the server is never touched.
- **The runtime installs lazily** on the first shell command and survives across sessions;
  stale runtimes of crashed sessions are swept on load and on every session start (only
  directories whose owning process is dead are removed).
- **The circuit breaker resets on every `session.created`** — one session, one breaker.
- **No `values` RPC.** Diagnostics are names-only (`status`/`reset` methods and the `updated`
  event); the secret value never leaves the server part by any path.

## Requirements

- **OpenCode ≥ 2.6**, **Bun ≥ 1.4** runtime for tests.
- **Linux** (no-op elsewhere).
- **`sudo-askpass-agent`** companion installed for your user:
  - `~/.local/bin/sudo-faillock-guard` — required for every auth call (fail-closed);
  - `~/.local/bin/sudo-askpass-agent` — fallback askpass helper;
  - `~/.config/sudo/pass` — fallback pass file (mode `600` or `400`, non-empty).
- **[`@mucklorna/opencode-env-loader`](https://github.com/mucklorna/opencode-env-loader)**
  (strongly recommended) to load `OPENCODE_SUDO_ASKPASS_PASSWORD` from
  `~/.config/opencode/.env` into the shell env snapshot, or export it manually before starting
  OpenCode.
- In `sudoers`: `Defaults env_reset`; do **not** add the password key to `env_keep`.

## Installation

```sh
opencode plugin add @mucklorna/opencode-sudo-askpass-agent
```

or in `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@mucklorna/opencode-sudo-askpass-agent"]
}
```

Put the password in `~/.config/opencode/.env` with mode `600`:

```sh
install -m 600 /dev/null ~/.config/opencode/.env
# edit ~/.config/opencode/.env:
#   OPENCODE_SUDO_ASKPASS_PASSWORD=<your sudo password>
```

## Verify it works

After starting an OpenCode session on Linux, run these from the agent's shell tool:

```sh
sudo true      # auth path: breaker → preflight → guard → askpass → real sudo
sudo true      # optionally: second call re-verifies the cached credential
```

Then check the status: run `/sudo-status` in the TUI (or `/sudo-status --reset` to clear the
breaker).

A healthy output looks like:

```text
shim: active
breaker: closed
secret: env
fallback helper: ok
pass file: ok
guard: ok
headroom: 7
```

## Security model and limitations

- **The secret lives in the shell env snapshot.** env-loader delivers
  `OPENCODE_SUDO_ASKPASS_PASSWORD` into every shell command; `env` or `printenv` inside a shell
  can reveal it. This package does not make it worse: the value is never put into argv, stderr,
  logs, files or the status report.
- **`Defaults env_reset` is required.** The shim rejects `-E`, `--preserve-env*` (including
  unambiguous abbreviations such as `--preserve-en`), `-S`/`--stdin`, and skips `K=V` environment
  assignments the same way sudo does — `sudo FOO=1 -E cmd` is rejected too.
- **Long options with a value are parsed like sudo.** `--prompt -n id` consumes `-n` as the prompt
  value (auth path, never passthrough), and `-h host` is a remote host (auth path), not help.
- **Project `.env` is discouraged.** If `<cwd>/.opencode/.env` assigns the password key, a
  warning is shown in the status report (keep the key in `~/.config/opencode/.env`). Unlike the
  pi version, this warns but does not disable the shim.
- **One-shot markers are cleaned up** after each sudo call; the askpass helper refuses (and says
  why) on a malformed or missing marker, a missing runtime dir, or an empty password.
- **Headroom is normalized** (leading zeros stripped, >9 digits treated as `unknown`), and a
  headroom drop writes the breaker with a non-fatal redirect so the real sudo exit code survives
  even if the runtime directory vanished (dash-safe).
- **Missing guard is fail-closed.** Without an executable `sudo-faillock-guard`, auth calls are
  refused.
- **Empty variable is an error, not a fallback.** Unset the variable to use the fallback helper.
- **Bypasses.** `sudoedit` and direct calls to `/usr/bin/sudo` go around the shim.
- **Same-user threat model.** Another process running as the same user can read the shell env
  anyway; that is out of scope.
- **Known limitation (inherited from the pi version).** When `sudo-faillock-guard --headroom`
  reports `unknown`, the circuit breaker cannot trip; `--min 3` and the one-shot marker still
  apply. `sudo-rs` is not verified live — one-shot marker delivery relies on classic sudo
  inheriting `OPENCODE_SUDO_ASKPASS_ONCE` into its prompt helper before `env_reset`.

## Development

```sh
bun install
bun test            # unit + differential shim tests (POSIX shell required for the shell suite)
bun run test:coverage
bun run typecheck
```

The differential harness executes the real rendered `/bin/sh` shim against stub
`sudo`/`guard`/`askpass` programs and compares its branch with `classifySudoArgs` on hand-picked
vectors and a deterministic fuzz set; behavioral tests cover exit codes, the circuit breaker on
a headroom drop, guard/secret refusals and dash-specific redirect safety. Linux-only wiring
tests skip on non-Linux hosts. Set `OC_TEST_SHELL=/usr/bin/dash` to run the shell suite against
a specific shell.

## License

[MIT](LICENSE)
