# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | ✅ |

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report privately through
[GitHub Security Advisories](https://github.com/mucklorna/opencode-sudo-askpass-agent/security/advisories/new).
Include:

- affected version or commit;
- platform and shell (`uname -a`, `sh --version`);
- step-by-step reproduction;
- impact: what an attacker can read, change, or bypass;
- any suggested fix or mitigation.

You will get an acknowledgement as soon as possible. Please give reasonable time for a fix
before public disclosure.

## Scope

In scope:

- `OPENCODE_SUDO_ASKPASS_PASSWORD` or the fallback askpass password leaking into arguments, stdout,
  stderr, logs, generated scripts, runtime files, or the status report;
- bypassing the circuit breaker, the `--min 3` guard, or the one-shot askpass marker;
- a false-positive `sudo` resolution or a `PATH` shim that can be hijacked by another user;
- insecure runtime directory or script permissions.

Out of scope (documented limitations, see the README's security model):

- other processes running as the same user reading the environment or the runtime directory;
- `sudoedit` and direct calls to `/usr/bin/sudo` bypassing the `PATH` shim;
- a project `.opencode/.env` defining `OPENCODE_SUDO_ASKPASS_PASSWORD` (a warning is shown);
- issues in `@mucklorna/opencode-env-loader`, `sudo-askpass-agent`, or `sudo` itself — report
  them to the respective project.
