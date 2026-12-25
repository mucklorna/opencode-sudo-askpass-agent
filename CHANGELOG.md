# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.2](https://github.com/mucklorna/opencode-sudo-askpass-agent/compare/v0.2.1...v0.2.2) (2026-12-25)


### Bug Fixes

* **ci:** approve gated CI runs for release PRs ([#30](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/30)) ([b897156](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/b897156882b0dc10752d20aacfb550a5342131a08492bc2c1012fd3f68b079c9))
* **ci:** discover release PRs without search index ([#23](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/23)) ([26ac8ea](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/26ac8ea7033f2a4b8d6d24981298f4b46b453d33624427f4c42c0c6264f8c68a))
* **ci:** merge release PR from its pull_request CI run ([#31](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/31)) ([31c8bea](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/31c8bea4963c914c9f305d96b47cdbec9ca5c19d80949ef771453f46f47c655a))
* **ci:** merge release PR inside dispatched CI run ([#29](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/29)) ([fd8147c](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/fd8147c8df74a25f44239db50eee593e8a599e2f19f4aa86a2202ffd6c6593ec))
* **ci:** retry release merge when main moves ([#25](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/25)) ([6da596e](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/6da596ecc40a0123f7ad208e12ce61f57c47363cf636a60dffb5c10bb793c853))
* **ci:** trigger Dependabot auto-merge after CI ([#24](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/24)) ([64a576f](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/64a576f25e2a8954f84a6a5156018c12900940ef59a5df5b928639280024821a))


### Documentation

* **readme:** document automated release flow ([#21](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/21)) ([9f98c2c](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/9f98c2cefae863aa5913440a1dc7bd08e34d2446ed31745e68611267cced0e6a))

## [0.2.1](https://github.com/mucklorna/opencode-sudo-askpass-agent/compare/v0.2.0...v0.2.1) (2026-12-25)


### Bug Fixes

* **ci:** correct release-please commit type comment ([#17](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/17)) ([9db34cb](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/9db34cbf38743f96a6511476bb332c0162a9c589512f1e9dc3be1e08d21f680d))


### Documentation

* **readme:** clarify password source and guard requirements ([#16](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/16)) ([c575d4b](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/c575d4b1d3dd1f6c0a2cfd36853e63d43e275bb20c7fc0251390a8e2f785be91))

## [0.2.0](https://github.com/mucklorna/opencode-sudo-askpass-agent/compare/v0.1.1...v0.2.0) (2026-12-25)


### Features

* add explicit no-guard override ([#14](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/14)) ([e633da2](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/e633da2065050bf91c138d7e11bf7852d94a99eafd91681070cf21a088d0b58e))

## [Unreleased]

### Added

- Explicit `OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1` override: when `sudo-faillock-guard` is
  missing, the shim proceeds without the guard (with a stderr warning and a `/sudo-status`
  warning) instead of refusing. The default stays fail-closed; a present guard is always run,
  and the circuit breaker cannot trip because headroom is `unknown` in that mode.

## [0.1.1](https://github.com/mucklorna/opencode-sudo-askpass-agent/compare/v0.1.0...v0.1.1) (2026-12-24)


### Bug Fixes

* harden sudo option scan and runtime state handling ([#6](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/6)) ([#7](https://github.com/mucklorna/opencode-sudo-askpass-agent/issues/7)) ([fda16fc](https://github.com/mucklorna/opencode-sudo-askpass-agent/commit/fda16fcaa203863e475d04dd1c6ca972fc4c6e14651d203b370e8362ca3eb303))

## [0.1.0] - 2026-12-24

### Added

- Initial release: a Linux-only `sudo` PATH shim delivered through the `shell.create.before`
  hook, with an askpass one-shot helper, `pam_faillock` guard integration and a per-session
  circuit breaker.
- Option classifier mirroring classic sudo: rejects `-S`/`-E`/`--stdin`/`--preserve-env`
  (including unambiguous abbreviations), consumes option values, skips `K=V` env assignments,
  treats `-h host` as a remote host (auth path).
- `/sudo-status` TUI command (names-only dialog, `--reset` support) and warning toasts filtered
  by location.
- `sudo-askpass-agent` RPC: `status` and `reset` methods plus the `updated` event; no method
  carries the secret value.
- Runtime installs lazily on the first shell command and survives across sessions; stale
  runtimes of dead processes are swept using a PID owner marker.
- Circuit breaker resets on every `session.created`; project `.opencode/.env` defining the
  password key produces a status warning instead of disabling the shim.
- Askpass helper refuses with an explanatory message on malformed/missing marker, missing
  runtime dir or empty password; the one-shot marker is cleaned up after each sudo call.
- Dash-safe breaker write (`printf ... || :`) preserving the real sudo exit code; headroom
  normalization for leading zeros and oversized counters.
- Differential shim-parity suite (explicit adversarial vectors + deterministic fuzz) and
  behavioral tests (exit codes, breaker on headroom drop, shim → helper integration).
- CI on Ubuntu and Windows, release-please automation, OIDC npm trusted publishing with cosign
  signing and GitHub build-provenance attestation, Dependabot auto-merge for routine dev updates.

[0.1.0]: https://github.com/mucklorna/opencode-sudo-askpass-agent/releases/tag/v0.1.0
