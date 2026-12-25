# @mucklorna/opencode-sudo-askpass-agent

[![CI](https://github.com/mucklorna/opencode-sudo-askpass-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/mucklorna/opencode-sudo-askpass-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![OpenCode plugin](https://img.shields.io/badge/opencode-plugin-blue)](https://opencode.ai/docs/plugins/)
[![npm version](https://img.shields.io/npm/v/@mucklorna/opencode-sudo-askpass-agent)](https://www.npmjs.com/package/@mucklorna/opencode-sudo-askpass-agent)
[![npm downloads](https://img.shields.io/npm/dw/@mucklorna/opencode-sudo-askpass-agent)](https://www.npmjs.com/package/@mucklorna/opencode-sudo-askpass-agent)
[![Tests](https://img.shields.io/badge/tests-79%20passing-brightgreen)](test)
[![Coverage](https://img.shields.io/badge/coverage-100%25%20(Linux)-brightgreen)](bunfig.toml)
[![OpenCode 2.6+](https://img.shields.io/badge/OpenCode-2.6%2B-blue)](https://opencode.ai/docs/)
[![Runtime: Bun >=1.4](https://img.shields.io/badge/runtime-Bun%20%3E%3D1.4-black?logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](package.json)
[![Platform: Linux](https://img.shields.io/badge/platform-Linux-fcc624?logo=linux&logoColor=black)](#requirements)
[![Zero prompt footprint](https://img.shields.io/badge/prompt%20footprint-zero-blueviolet)](#why-this-exists)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196?logo=conventionalcommits&logoColor=white)](https://conventionalcommits.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Passwordless `sudo` for [OpenCode](https://opencode.ai) agent sessions on Linux — with zero prompt footprint.**

This OpenCode plugin lets the agent run `sudo` without ever asking the user for a password, while
adding **nothing** to the system prompt or the tool list. The agent just runs `sudo ...` and it works.

> **Platform:** Linux only. On Windows and macOS both plugin parts are complete no-ops.

## Contents

- [Why this exists](#why-this-exists)
- [At a glance](#at-a-glance)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Verify it works](#verify-it-works)
- [`/sudo-status`](#sudo-status)
- [How it works](#how-it-works)
- [Security model and limitations](#security-model-and-limitations)
- [Password rotation](#password-rotation)
- [Development](#development)
- [License](#license)

## Why this exists

Giving an AI agent root access is risky if you do it naively. This plugin makes it boring and bounded:

- **No prompt pollution.** No tool, no system-prompt section, no guidance text — the model's
  context stays exactly as it was.
- **One password, one place.** The secret lives in `OPENCODE_SUDO_ASKPASS_PASSWORD`, loaded from
  `~/.config/opencode/.env` by
  [`@mucklorna/opencode-env-loader`](https://github.com/mucklorna/opencode-env-loader) (or exported
  manually). The companion fallback helper and pass file are used only when this variable is
  unset.
- **One try, not three.** The askpass helper answers exactly one password prompt per `sudo` call
  (atomic one-shot marker). A wrong password costs a single `pam_faillock` entry instead of three.
- **Guard before attempt.** `sudo-faillock-guard --min 3` runs before every authentication attempt;
  if there is no headroom left, `sudo` is never started. Without the guard the shim refuses auth
  calls (fail-closed) unless you opt in with `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1`.
- **Automatic stop.** If the faillock headroom drops after a `sudo` call, a per-session circuit
  breaker trips and blocks further authentication attempts until you reset it.
- **Clean cleanup.** Each plugin instance gets its own private runtime directory (`0700`), removed
  on unload. The `PATH` prefix is injected per shell command into the env snapshot, so there is
  nothing to restore afterwards.

## At a glance

- **Shell tool** — every command the agent runs sees the `sudo` shim first on `PATH`, so `sudo ...`
  just works.
- **TUI command** — `/sudo-status` shows a names-only health dialog; `/sudo-status --reset` closes
  the circuit breaker.
- **RPC** — the `sudo-askpass-agent` contract exposes `status` and `reset` methods plus an
  `updated` event; the secret value never leaves the server part.
- **No `process.env` mutation** — the shim path is injected into each shell's env snapshot, never
  written to the server process (its env is only read as a status fallback before the first
  shell snapshot arrives).
- **Never stores the password** — the generated scripts read the variable at call time; it is
  never rendered into a file, an argument, a log or the status report.

## Requirements

**On the machine where OpenCode runs** (Linux):

- **OpenCode ≥ 2.6** and a root-owned real `sudo` in `/usr/bin/sudo`, `/bin/sudo` or
  `/usr/local/bin/sudo` (otherwise the shim is not installed).
- **A sudo password source** — choose one:
  - **Primary (recommended):** set `OPENCODE_SUDO_ASKPASS_PASSWORD` in the shell env snapshot.
    Load it from `~/.config/opencode/.env` with
    [`@mucklorna/opencode-env-loader`](https://github.com/mucklorna/opencode-env-loader), or
    export it manually before starting OpenCode. This path needs **no** fallback helper or pass
    file.
  - **Fallback (only when the variable is unset):** install the `sudo-askpass-agent` companion
    for your user, providing `~/.local/bin/sudo-askpass-agent` (executable helper) and
    `~/.config/sudo/pass` (non-empty pass file, mode `600` or `400`). If the variable is set but
    empty, the call is rejected — unset it to use the fallback.
- **`~/.local/bin/sudo-faillock-guard`** from the same companion — **required for every
  authentication call** (fail-closed), regardless of the secret source. If you cannot install
  it, set `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` (see
  [Running without the guard](#running-without-the-guard)); the default stays fail-closed.
- In `sudoers`: `Defaults env_reset`; do **not** add the password key to `env_keep`.

**For development only** (not needed to use the plugin):

- **Bun ≥ 1.4** and a POSIX shell (`/bin/sh`; on Windows the differential suite probes Git Bash).
- **TypeScript strict** (via `bun run typecheck`).

## Quick start

### 1. Install the plugin

Global, for every project:

```sh
opencode plugin add @mucklorna/opencode-sudo-askpass-agent
```

or per project in `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@mucklorna/opencode-sudo-askpass-agent"]
}
```

### 2. Install the companion guard

Authentication calls are fail-closed without `~/.local/bin/sudo-faillock-guard` from the
`sudo-askpass-agent` companion (see [Requirements](#requirements)). The companion's fallback
helper and pass file are optional when you use the env password below. If you cannot install the
guard, set `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` instead.

### 3. Put the password into the env file

```sh
install -m 600 /dev/null ~/.config/opencode/.env
# edit ~/.config/opencode/.env:
#   OPENCODE_SUDO_ASKPASS_PASSWORD=<your sudo password>
```

Use `@mucklorna/opencode-env-loader` so the value reaches the shell env snapshot; without it you
can export the variable manually before starting OpenCode. The companion fallback helper and
`~/.config/sudo/pass` file are needed only when this variable is unset.

## Verify it works

After starting an OpenCode session on Linux, run from the agent's shell tool:

```sh
sudo true      # auth path: breaker → preflight → guard → askpass → real sudo
```

Then run `/sudo-status` in the TUI. A healthy output looks like:

```text
shim: active
breaker: closed
secret: env
fallback helper: ok
pass file: ok
guard: ok
headroom: 7
```

If the shim is not active, the report includes a `reason:` line explaining why. With
`secret: env`, `fallback helper: missing` and `pass file: missing` are expected and harmless.

## `/sudo-status`

```text
/sudo-status          # read-only report: shim, breaker, secret source, askpass files, guard, headroom
/sudo-status --reset  # clear the circuit breaker
```

- Read-only by default: it does not run `sudo` or the askpass helper.
- Never prints the password, its length or its hash — only categories (`env` / `empty` / `fallback`).
- `warnings:` lists project `.env` notes, loose `~/.config/opencode/.env` permissions, and the
  no-guard override note when `sudo-faillock-guard` is missing and
  `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` is active.
- Possible values:
  - `shim: active | inactive` — `inactive` comes with a `reason:` (for example `real sudo not found`);
  - `breaker: closed | open`;
  - `secret: env | empty | fallback`;
  - `fallback helper: ok | missing` — matters only when `secret: fallback`;
  - `pass file: ok | missing` — matters only when `secret: fallback`;
  - `guard: ok | missing or bad`;
  - `headroom: <number> | unknown` — how many attempts remain before `pam_faillock` would lock
    the account; `unknown` means the guard could not read the counter (fail-open).

## How it works

```text
~/.config/opencode/.env (600) ──opencode-env-loader──► shell env snapshot
                                                        │
shell.create.before hook (Linux only)                   │
  lazy mkdtemp 0700: <runtime>/sudo + <runtime>/askpass-helper
  prepend <runtime> to event.env.PATH ──────────────────┘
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
  5. guard                sudo-faillock-guard --min 3 (fail-closed if absent;
                          ALLOW_NO_GUARD=1 skips an absent guard with a warning)
  6. run sudo             SUDO_ASKPASS=<runtime>/askpass-helper
                          OPENCODE_SUDO_ASKPASS_ONCE=once.<pid>.<time>
                          "$SUDO" -A "$@"
  7. headroom after       if after < before → create <runtime>/breaker
```

The shim, guard, askpass helper, fallback helper and pass file are baked in as absolute paths at
render time; the shim never searches `PATH` for `sudo` and never runs `eval`. (`date`, `mkdir`
and `rm` — standard utilities used for the one-shot marker — are resolved through `PATH`, like
any shell script.) The secret itself is never rendered into a script or written to disk — the
scripts read it from the environment at call time.

### Runtime and lifecycle

- **Env delivery via the shell hook.** OpenCode shell children receive a prepared env snapshot;
  `process.env` mutations from a plugin never reach them. The shim's runtime dir is prepended to
  `event.env.PATH` (case-insensitively) per shell call, and the secret is read from the same
  snapshot — `process.env` of the server is never modified.
- **Lazy install.** The runtime is created on the first shell command and survives across
  sessions; stale runtimes of crashed sessions are swept on load and on every session start
  (only directories whose owning process is dead are removed).
- **Session breaker.** The circuit breaker resets when a top-level `session.created` arrives —
  one user session, one breaker. Child (sub-agent) sessions do not reset it, so an agent cannot
  re-arm auth attempts by spawning sub-agents.
- **Names-only diagnostics.** The RPC exposes only `status` and `reset` plus the `updated`
  event; the secret value never leaves the server part by any path.

### Option classification

Only options before `--` or the first non-option argument are inspected. Option values are
consumed (short and long), so `sudo -u root -- -S x` and `sudo --prompt -n id` are auth calls.
`K=V` tokens before options are environment assignments and do not stop the scan, exactly like
sudo. Long options may be abbreviated to an unambiguous prefix (`--preserve-en`, `--stdi`).

| Options | Behavior |
| --- | --- |
| `-S`, `--stdin`, `-E`, `--preserve-env`, `--preserve-env=...` (and unambiguous abbreviations) | **Rejected** (exit 1): no stdin passwords, no environment passthrough |
| `-n`, `--non-interactive`, `-h`, `--help`, `-V`, `--version` (and abbreviations) | **Passed through** to real sudo without guard or askpass |
| Everything else (`-v`, `-k`, `-l`, `-i`, `-s`, commands) | **Auth path**: breaker → preflight → guard → askpass |

`-h` without a value means help; `-h host` is a remote host (auth path), not help. In a short
bundle `h` means help only when it is the last character (`-nh`); `-hhost` and `-hn` treat the
rest as a host name (auth path), matching classic sudo's optional `-h` argument.

### Circuit breaker

If `before` and `after` are both numbers and `after < before`, the shim writes
`<runtime>/breaker` and warns on stderr. Further auth calls fail fast with:

```text
sudo authentication failed; fix password, then /sudo-status --reset
```

Pass-through commands (`-n`, `--help`, `--version`) keep working. Reset with
`/sudo-status --reset` or a fresh `/reload`.

## Security model and limitations

- **The secret lives in the shell env snapshot.** `opencode-env-loader` delivers
  `OPENCODE_SUDO_ASKPASS_PASSWORD` into every shell command; `env` or `printenv` inside a shell
  can reveal it. This package does not make it worse: the value is never put into argv, stderr,
  logs, files or the status report.
- **`Defaults env_reset` is required.** The shim rejects `-E`, `--preserve-env*` (including
  unambiguous abbreviations such as `--preserve-en`), `-S`/`--stdin`, and skips `K=V` environment
  assignments the same way sudo does — `sudo FOO=1 -E cmd` is rejected too.
- **Long options with a value are parsed like sudo.** `--prompt -n id` consumes `-n` as the prompt
  value (auth path, never passthrough), and `-h host` is a remote host (auth path), not help.
- **Project `.env` is discouraged.** If `<cwd>/.opencode/.env` assigns the password key, a
  warning is shown in the status report (keep the key in `~/.config/opencode/.env`).
- **One-shot markers are cleaned up** after each sudo call; the askpass helper refuses (and says
  why) on a malformed or missing marker, a missing runtime dir, or an empty password.
- **Headroom is normalized** (leading zeros stripped, >9 digits treated as `unknown`), and a
  headroom drop writes the breaker with a non-fatal redirect so the real sudo exit code survives
  even if the runtime directory vanished (dash-safe).
- **Missing guard is fail-closed.** Without an executable `sudo-faillock-guard`, auth calls are
  refused, unless `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` is set (see
  [Running without the guard](#running-without-the-guard)).
- **Empty variable is an error, not a fallback.** Unset the variable to use the fallback helper.
- **Bypasses.** `sudoedit` and direct calls to `/usr/bin/sudo` go around the shim.
- **Same-user threat model.** Another process running as the same user can read the shell env
  anyway; that is out of scope.
- **Known limitation.** When `sudo-faillock-guard --headroom` reports `unknown`, the circuit
  breaker cannot trip; `--min 3` and the one-shot marker still apply. `sudo-rs` is not verified
  live — one-shot marker delivery relies on classic sudo inheriting `OPENCODE_SUDO_ASKPASS_ONCE`
  into its prompt helper before `env_reset`.

### Running without the guard

If the companion guard is not installed, set `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` (for example
in `~/.config/opencode/.env` via `opencode-env-loader`, or exported manually). Only the exact value
`1` enables the override; any other value keeps the fail-closed behavior. The flag is read from
the per-call shell environment, so any shell command can set it when the guard is missing — it is
a user convenience, not a control that restrains the agent.

- The override applies **only when the guard is missing or not executable**. If
  `sudo-faillock-guard` is present and executable, it is always run (`--min 3` and both
  `--headroom` reads), even with the flag set.
- In the degraded mode the shim prints a warning to stderr on each auth call, and `/sudo-status`
  adds a warning such as `sudo-faillock-guard is missing or not trusted; running without
  pam_faillock protection because OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` (and shows
  `guard: missing or bad`).
- `headroom` is reported as `unknown`, so the circuit breaker cannot trip; the one-shot marker
  still limits each `sudo` call to a single password attempt.
- An open circuit breaker still refuses auth calls, and passthrough options (`-n`, `-h`, `-V`)
  are unaffected.

## Password rotation

- **Primary path:** edit `~/.config/opencode/.env`, then start a new OpenCode session (or reload
  the config) so env-loader re-reads the file.
- **Fallback path** (used only when `OPENCODE_SUDO_ASKPASS_PASSWORD` is unset): run
  `~/.local/bin/sudo-pass-set`; keep `~/.config/sudo/pass` at mode `600` or `400`.

## Development

```sh
bun install
bun test            # unit + differential shim tests (POSIX shell required for the shell suite)
bun run test:coverage   # Linux only: Windows skips the Linux wiring tests, so the 99% threshold fails there
bun run typecheck
```

The differential harness executes the real rendered `/bin/sh` shim against stub
`sudo`/`guard`/`askpass` programs and compares its branch with `classifySudoArgs` on hand-picked
vectors and a deterministic fuzz set; behavioral tests cover exit codes, the circuit breaker on
a headroom drop, guard/secret refusals and missing-runtime redirect safety. Linux-only wiring
tests skip on non-Linux hosts. Set `OC_TEST_SHELL=/usr/bin/dash` to run the shell suite against
a specific shell.

## Releases

Releases are automated from Conventional Commit PR titles via
[release-please](https://github.com/googleapis/release-please): merged `feat`, `fix` and `docs`
changes produce a release PR that is tested and merged automatically, then tagged and published
to npm with signed artifacts and build provenance.

## License

[MIT](LICENSE)
