---
name: Feature request
about: Suggest an improvement
labels: enhancement
---

## Problem

What workflow is hard or impossible today?

## Proposal

What should change? Keep the plugin's guarantees in mind: the password never appears
in diagnostics, RPC payloads or the status report; auth calls stay fail-closed behind
the guard and the one-shot askpass; the server's `process.env` stays untouched.

## Alternatives

Anything you considered, including workarounds you use today.
