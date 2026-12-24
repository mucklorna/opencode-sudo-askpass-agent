# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `/sudo-status --reset` clears the circuit breaker; diagnostics are names-only.

### Changed

- Project `.opencode/.env` defining `OPENCODE_SUDO_ASKPASS_PASSWORD` produces a warning in the
  status report instead of disabling the shim (unlike the pi version).
- The circuit breaker resets on every `session.created`; the runtime installs lazily on the
  first shell command and survives across sessions.
- Long options with a required value (`--prompt`, `--user`, …) consume the next token, `-h host`
  is treated as a remote host (auth path), `K=V` tokens before options do not stop option
  scanning, and unambiguous long-option abbreviations (`--preserve-en`, `--stdi`, …) are
  classified like their full names — mirroring classic sudo's option parser.
- `userExecutableOk` checks the owner exec bit; `passFileOk` requires the current user to own
  the pass file.

### Fixed

- A failed breaker write on headroom drop no longer aborts the shim under dash (`: >` is a
  special-builtin redirect failure); the real sudo exit code and the error message are kept.
- Askpass helper refuses with an explanatory message on a malformed/missing marker, a missing
  runtime dir, or an empty password; the one-shot marker is no longer consumed by an empty
  password and is removed after the sudo call.
- Leading zeros and oversized headroom counters are normalized before comparison.

## [0.1.0] - 2026-12-24

### Added

- Initial OpenCode plugin port of `pi-sudo-askpass-agent`: a Linux-only `sudo` PATH shim
  delivered through the `shell.create.before` hook, with askpass one-shot helper,
  `pam_faillock` guard integration and a per-session circuit breaker.
- `/sudo-status` TUI command (names-only dialog, `--reset` support) and warning toasts.
- `sudo-askpass-agent` RPC: `status` and `reset` methods plus the `updated` event.
- Differential shim-parity test suite (explicit vectors + deterministic fuzz) ported from the
  pi version.

[Unreleased]: https://github.com/mucklorna/opencode-sudo-askpass-agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/mucklorna/opencode-sudo-askpass-agent/releases/tag/v0.1.0
