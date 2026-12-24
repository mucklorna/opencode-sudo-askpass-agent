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

## Verifying release artifacts

Each GitHub release ships the npm tarball, a sigstore bundle (`*.tgz.bundle`) and
`SHASUMS256.txt`. GitHub Actions also records build provenance for the tarball
(`actions/attest`), which `gh attestation verify` checks:

```sh
REPO=mucklorna/opencode-sudo-askpass-agent
VERSION=$(npm view @mucklorna/opencode-sudo-askpass-agent version)
PKG=mucklorna-opencode-sudo-askpass-agent-$VERSION.tgz
TAG="v${VERSION//./[.]}"   # regex-safe dots for the identity check

gh release download "v$VERSION" --repo "$REPO" \
  --pattern "$PKG" --pattern "$PKG.bundle" --pattern SHASUMS256.txt
sha256sum -c SHASUMS256.txt
cosign verify-blob \
  --bundle "$PKG.bundle" \
  --certificate-identity-regexp \
    "^https://github[.]com/mucklorna/opencode-sudo-askpass-agent/[.]github/workflows/publish[.]yml@refs/tags/${TAG}\$" \
  --certificate-oidc-issuer-regexp '^https://token[.]actions[.]githubusercontent[.]com$' \
  "$PKG"
gh attestation verify "$PKG" --repo "$REPO"
```

All checks must pass: the identity pins the exact release tag, so only this repository's publish
workflow running for that tag can have produced the signature. Releases published through npm
trusted publishing (OIDC) additionally carry npm provenance; `0.1.0` was published manually
before trusted publishing was configured, so it has no npm provenance attestation.
