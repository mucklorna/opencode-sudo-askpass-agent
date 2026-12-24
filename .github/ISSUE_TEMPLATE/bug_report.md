---
name: Bug report
about: Something does not work as documented
labels: bug
---

## What happened

A clear description of the problem.

## What you expected

The behavior you expected instead.

## Environment

- OpenCode version (`opencode --version`):
- OS (`uname -a`):
- Plugin version (npm tag, git ref, or local path):
- Companion versions (`sudo --version | head -1`, `~/.local/bin/sudo-faillock-guard --help` if present):

## Reproduction

Minimal steps or the relevant `opencode.json(c)` snippet and the `sudo` command line involved.
Do **not** paste the password or variable values — key names are enough, and the plugin never
needs the values to diagnose.

## Diagnostics

Output of `/sudo-status` (TUI) or the status RPC is helpful:

```sh
opencode api post "/api/rpc/sudo-askpass-agent/status" --data '{"input":{}}'
```
