import { rmSync } from "node:fs";

/** Runtime directory prefix in the temp dir (shared by install, sweep and sudo resolution). */
export const RUNTIME_PREFIX = "oc-sudo-";

/** Removes a tree, ignoring failures: cleanup is idempotent and must never throw. */
export function removeTreeSafe(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // the path may already be gone or unremovable
  }
}

/**
 * Resolves the real sudo and rejects it if its canonical path lies inside the package
 * runtime dirs (a shim must never exec itself through a planted sudo symlink).
 * `realpath` may throw (racing removal, ELOOP); such candidates are treated as unusable.
 */
export function resolveRealSudoPath(
  candidates: readonly string[],
  runtimeDirPrefix: string,
  stat: (p: string) => FileStat | null,
  realpath: (p: string) => string,
): string | null {
  const candidate = resolveRealSudo(candidates, stat);
  if (candidate === null) return null;
  try {
    if (realpath(candidate).startsWith(runtimeDirPrefix)) return null;
    return candidate;
  } catch {
    return null;
  }
}

/** Prepends dir to PATH, dropping any earlier occurrences of dir. */
export function prependPath(pathEnv: string | undefined, dir: string): string {
  const rest = splitPath(pathEnv).filter((entry) => entry !== dir);
  return [dir, ...rest].join(":");
}

const PASSWORD_KEY = "OPENCODE_SUDO_ASKPASS_PASSWORD";
export { PASSWORD_KEY };

/** Opt-in override that lets the shim proceed when sudo-faillock-guard is missing. */
const ALLOW_NO_GUARD_KEY = "OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD";
export { ALLOW_NO_GUARD_KEY };

/** The override is enabled only by the exact value "1". */
export function allowNoGuardEnabled(value: string | undefined): boolean {
  return value === "1";
}

/** Repeated shim message pointing the user at the reset command (not exported: internal text). */
const BREAKER_MESSAGE = "sudo authentication failed; fix password, then /sudo-status --reset";

const PASSWORD_KEY_PATTERN = /^[ \t]*(?:export[ \t]+)?OPENCODE_SUDO_ASKPASS_PASSWORD[ \t]*=/m;

/** Whether .env content assigns OPENCODE_SUDO_ASKPASS_PASSWORD (the value is never read). */
export function projectEnvHasPasswordKey(content: string): boolean {
  return PASSWORD_KEY_PATTERN.test(content.replace(/^\uFEFF/, ""));
}

// Parsing mirrors classic sudo (src/parse_args.c): options are scanned up to `--` or the
// first non-option token; `K=V` tokens before options are environment assignments and do
// not stop the scan; long options may be abbreviated to an unambiguous prefix; long options
// that require an argument consume the next token when there is no `=`.
// Single source of lists: both classifySudoArgs and renderShim build shell cases from here.
const SUDO_VALUE_SHORT = new Set("ugpCDrtUTRca");
const SUDO_REJECT_SHORT = new Set(["S", "E"]);
const SUDO_PASSTHROUGH_SHORT = new Set("nhV");

type LongKind = "reject" | "passthrough" | "value" | "other";

/** sudo_long_opts from classic sudo 1.8/1.9 with the option's role for the shim. */
const SUDO_LONG_OPTIONS: ReadonlyArray<readonly [string, LongKind]> = [
  ["background", "other"],
  ["preserve-env", "reject"],
  ["edit", "other"],
  ["set-home", "other"],
  ["login", "other"],
  ["remove-timestamp", "other"],
  ["list", "other"],
  ["preserve-groups", "other"],
  ["shell", "other"],
  ["other-user", "value"],
  ["validate", "other"],
  ["askpass", "other"],
  ["auth-type", "value"],
  ["bell", "other"],
  ["close-from", "value"],
  ["login-class", "value"],
  ["chdir", "value"],
  ["group", "value"],
  ["help", "passthrough"],
  ["host", "value"],
  ["reset-timestamp", "other"],
  ["no-update", "other"],
  ["non-interactive", "passthrough"],
  ["prompt", "value"],
  ["chroot", "value"],
  ["role", "value"],
  ["stdin", "reject"],
  ["command-timeout", "value"],
  ["type", "value"],
  ["user", "value"],
  ["version", "passthrough"],
];

/** getopt_long resolution: an exact match wins, otherwise a unique unambiguous prefix. */
function resolveLongOption(name: string): { name: string; kind: LongKind } | null {
  if (name === "") return null;
  const exact = SUDO_LONG_OPTIONS.find(([n]) => n === name);
  if (exact) return { name: exact[0], kind: exact[1] };
  const matches = SUDO_LONG_OPTIONS.filter(([n]) => n.startsWith(name));
  if (matches.length === 1) {
    const m = matches[0]!;
    return { name: m[0], kind: m[1] };
  }
  return null;
}

function uniqueLongPrefixes(name: string): string[] {
  const out: string[] = [];
  for (let len = 1; len <= name.length; len++) {
    const prefix = name.slice(0, len);
    if (resolveLongOption(prefix)?.name === name) out.push(prefix);
  }
  return out;
}

/** `sudo` skips K=V tokens before options (is_envar: a non-option token with `=`). */
function isEnvAssignment(token: string): boolean {
  return token !== "" && token[0] !== "-" && token[0] !== "/" && token[0] !== "=" && token.includes("=");
}

/**
 * Classifies sudo arguments: reject — password/environment options (-S, -E, --stdin,
 * --preserve-env and their unambiguous abbreviations, or any S/E character in a bundle);
 * passthrough — the call needs no askpass (-n, -h, -V, --help, --version and abbreviations; a
 * bundle only if all characters are n/h/V; `-h host` is a remote host, not help, so auth);
 * auth — everything else. Option values (short and long) are consumed, so
 * `sudo -u root -- -S x` and `sudo --prompt -n id` are auth.
 * reject reason is a short string without the secret (for --x=y the name without the value).
 */
export function classifySudoArgs(
  args: readonly string[],
): { kind: "reject" | "passthrough" | "auth"; reason?: string } {
  let passthrough = false;
  let forceAuth = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    if (isEnvAssignment(token)) continue;
    if (!token.startsWith("-") || token.length < 2) break;
    if (token.startsWith("--")) {
      const name = token.slice(2).split("=")[0]!;
      const resolved = resolveLongOption(name);
      if (resolved?.kind === "reject") return { kind: "reject", reason: `--${name} is not supported` };
      if (resolved?.kind === "passthrough") passthrough = true;
      if (resolved?.kind === "value" && !token.includes("=")) i++;
      continue;
    }
    if (token === "-h") {
      // `sudo -h host ...` treats the next non-option token as a remote host: auth path,
      // but remaining options are still scanned (so `-h host -E cmd` is rejected).
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-") && !isEnvAssignment(next)) {
        forceAuth = true;
        i++;
      } else {
        passthrough = true;
      }
      continue;
    }
    const bundle = token.slice(1);
    let purePassthrough = true;
    for (let j = 0; j < bundle.length; j++) {
      const ch = bundle[j]!;
      if (SUDO_REJECT_SHORT.has(ch)) return { kind: "reject", reason: `${token} is not supported` };
      if (ch === "h") {
        // getopt optional arg: `-hhost` takes the rest as a remote host, only a trailing
        // `-h` means help (mirrors classic sudo's h:: handling).
        if (j < bundle.length - 1) {
          forceAuth = true;
          purePassthrough = false;
          break;
        }
        continue;
      }
      if (SUDO_PASSTHROUGH_SHORT.has(ch)) continue;
      purePassthrough = false;
      if (SUDO_VALUE_SHORT.has(ch)) {
        if (j === bundle.length - 1) i++; // value is the next token
        break; // otherwise the rest of the bundle is the value
      }
    }
    if (purePassthrough) passthrough = true;
  }
  return passthrough && !forceAuth ? { kind: "passthrough" } : { kind: "auth" };
}

/** Secret source: non-empty OPENCODE_SUDO_ASKPASS_PASSWORD → env, empty → empty (error, no fallback), unset → fallback. */
export function classifySecretSource(password: string | undefined): "env" | "empty" | "fallback" {
  if (password === undefined) return "fallback";
  return password === "" ? "empty" : "env";
}

/** Minimal stat fields needed for the fallback helper, guard and pass file checks. */
export interface FileStat {
  isFile: boolean;
  mode: number;
  uid: number;
  size: number;
}

/** Executable file of the current user without group/other write: fallback helper or guard. */
export function userExecutableOk(s: FileStat | null, currentUid: number): boolean {
  return (
    s !== null &&
    s.isFile &&
    // the owner's exec bit is what the kernel checks for owner-run files
    (s.mode & 0o100) !== 0 &&
    (s.mode & 0o022) === 0 &&
    s.uid === currentUid
  );
}

/** Pass file is safe: regular file of the current user, non-empty, mode exactly 0o600 or 0o400. */
export function passFileOk(s: FileStat | null, currentUid: number): boolean {
  return (
    s !== null &&
    s.isFile &&
    s.uid === currentUid &&
    s.size > 0 &&
    (s.mode === 0o600 || s.mode === 0o400)
  );
}

/**
 * First usable absolute candidate of the real sudo: regular file, owned by root (uid 0),
 * not group/other-writable, executable by someone (a setuid bit does not hurt). Otherwise
 * null (Linux without sudo is a normal no-op, the shim is not installed). Permissions are
 * checked via mode bits only; candidate absoluteness and symlink protection (realpath outside
 * the runtime directory) are the caller's responsibility.
 */
export function resolveRealSudo(
  candidates: readonly string[],
  stat: (p: string) => FileStat | null,
): string | null {
  for (const candidate of candidates) {
    const s = stat(candidate);
    if (
      s !== null &&
      s.isFile &&
      s.uid === 0 &&
      (s.mode & 0o022) === 0 &&
      // other-exec: the shim runs as the invoking user, not root
      (s.mode & 0o001) !== 0
    ) {
      return candidate;
    }
  }
  return null;
}

function splitPath(pathEnv: string | undefined): string[] {
  return (pathEnv ?? "").split(":").filter((entry) => entry !== "");
}

/** Shell literal in single quotes: `'` → `'\''`. */
function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** POSIX case patterns for a long-option class, including unambiguous abbreviations. */
function longCasePatterns(kind: LongKind, withEquals: boolean): string {
  const names = SUDO_LONG_OPTIONS.filter(([, k]) => k === kind).map(([n]) => n);
  const patterns: string[] = [];
  for (const name of names) {
    for (const prefix of uniqueLongPrefixes(name)) {
      patterns.push(`--${prefix}`);
      if (withEquals) patterns.push(`--${prefix}=*`);
    }
  }
  return patterns.join("|");
}

/** POSIX case character class for short flags: `[nhV]`. */
function shortCaseClass(chars: Iterable<string>): string {
  return `[${[...chars].join("")}]`;
}

/** Shared header of generated `/bin/sh` scripts. */
function scriptHeader(kind: string, generator: string): string {
  return `#!/bin/sh\n# opencode-sudo-askpass-agent ${kind}. Generated by ${generator}, do not edit.\n`;
}

const EMPTY_PASSWORD_MESSAGE =
  "oc-sudo: OPENCODE_SUDO_ASKPASS_PASSWORD is set but empty; unset it to use the fallback helper";

/**
 * Text of the `/bin/sh` `sudo` shim with baked-in absolute paths. Option parsing mirrors
 * classifySudoArgs; passthrough `-n`/help/version — exec the real sudo; auth branch:
 * breaker → secret preflight (when env is unset — fallback readiness: `[ -x` helper,
 * `[ -s` pass) → askpass helper executability → guard → sudo -A as a child process →
 * breaker on headroom drop. Full permission checks (owner, mode, directory) live behind the
 * shim: the fallback helper (fail-closed) and node-side preflight (userExecutableOk/passFileOk).
 * The secret is never rendered: the script reads OPENCODE_SUDO_ASKPASS_PASSWORD at call time.
 */
export function renderShim(p: {
  sudoPath: string;
  guardPath: string;
  askpassHelperPath: string;
  runtimeDir: string;
  fallbackHelperPath: string;
  passFilePath: string;
}): string {
  return `${scriptHeader("shim", "renderShim")}SUDO=${shQuote(p.sudoPath)}
GUARD=${shQuote(p.guardPath)}
HELPER=${shQuote(p.askpassHelperPath)}
RUNTIME=${shQuote(p.runtimeDir)}
FALLBACK=${shQuote(p.fallbackHelperPath)}
PASS=${shQuote(p.passFilePath)}

# Parse options up to -- or the first non-option token (classifySudoArgs semantics).
# A function keeps the outer "$@" intact for the real sudo invocation.
parse_options() {
  passthrough=0
  force=0
  skip=0
  while [ "$#" -gt 0 ]; do
    arg=$1
    shift
    if [ "$skip" -eq 1 ]; then skip=0; continue; fi
    case "$arg" in
      --) break ;;
      [!/=-]*=*) ;;   # K=V environment assignment: keep scanning
      [!-]*) break ;;
      "") break ;;
      ${longCasePatterns("reject", true)})
        printf '%s\\n' "oc-sudo: \${arg%%=*} is not supported" >&2
        exit 1 ;;
      ${longCasePatterns("passthrough", true)})
        passthrough=1 ;;
      ${longCasePatterns("value", false)})
        skip=1 ;;
      --*) ;;
      -h)
        if [ "$#" -gt 0 ]; then
          case "$1" in
            -*) ;;
            [!/=-]*=*) ;;   # env assignment: sudo keeps help mode
            *) force=1; skip=1 ;;  # remote host: auth path, consume the host
          esac
        fi
        if [ "$force" -eq 0 ]; then passthrough=1; fi ;;
      -?*)
        rest=\${arg#-}
        pure=1
        while [ -n "$rest" ]; do
          ch=\${rest%"\${rest#?}"}
          rest=\${rest#?}
          case "$ch" in
            ${shortCaseClass(SUDO_REJECT_SHORT)})
              printf '%s\\n' "oc-sudo: $arg is not supported" >&2
              exit 1 ;;
            h)
              if [ -n "$rest" ]; then force=1; pure=0; rest=""; fi ;;
            ${shortCaseClass(SUDO_PASSTHROUGH_SHORT)}) ;;
            ${shortCaseClass(SUDO_VALUE_SHORT)})
              pure=0
              if [ -z "$rest" ]; then skip=1; fi
              rest="" ;;
            *) pure=0 ;;
          esac
        done
        if [ "$pure" -eq 1 ]; then passthrough=1; fi ;;
      *) break ;;
    esac
  done
}
parse_options "$@"

# Passthrough: no attempt is spent, no breaker needed.
if [ "$passthrough" -eq 1 ] && [ "$force" -eq 0 ]; then
  exec "$SUDO" "$@"
fi

# Circuit breaker: a failed attempt already happened in this session.
if [ -e "$RUNTIME/breaker" ]; then
  echo ${shQuote(BREAKER_MESSAGE)} >&2
  exit 1
fi

# Secret preflight: empty variable — refuse without fallback; unset — fallback readiness
# ([ -x ] fallback helper and [ -s ] pass file; permissions are checked by the helper and node-side).
if [ -n "\${OPENCODE_SUDO_ASKPASS_PASSWORD+set}" ]; then
  if [ -z "$OPENCODE_SUDO_ASKPASS_PASSWORD" ]; then
    echo ${shQuote(EMPTY_PASSWORD_MESSAGE)} >&2
    exit 1
  fi
elif [ ! -x "$FALLBACK" ] || [ ! -s "$PASS" ]; then
  echo "oc-sudo: OPENCODE_SUDO_ASKPASS_PASSWORD is not set and the fallback is not ready (askpass helper + ~/.config/sudo/pass); run ~/.local/bin/sudo-pass-set" >&2
  exit 1
fi

# The askpass helper must be executable for any secret source — otherwise sudo would
# burn an attempt on an unresponsive askpass.
if [ ! -x "$HELPER" ]; then
  echo "oc-sudo: askpass helper is missing or not executable; reinstall the opencode-sudo-askpass-agent runtime" >&2
  exit 1
fi

# Guard: fail-closed by default; only executability is checked here (owner/mode are
# reported by the status RPC), the guard itself prints why it refuses. The explicit
# OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1 override skips the guard only when it is absent;
# a present guard is always run.
guard_active=1
if [ ! -x "$GUARD" ]; then
  if [ "\${OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD:-}" != "1" ]; then
    echo "oc-sudo: sudo-faillock-guard is missing or not executable; install sudo-askpass-agent (or set OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1 to run without pam_faillock protection)" >&2
    exit 1
  fi
  echo "oc-sudo: warning: sudo-faillock-guard is missing; running without pam_faillock protection (OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD=1)" >&2
  guard_active=0
fi
if [ "$guard_active" -eq 1 ]; then
  "$GUARD" --min 3 || exit 1
fi

headroom() {
  case "$1" in
    ""|*[!0-9]*) echo unknown ;;
    *)
      h=$1
      while [ "\${#h}" -gt 1 ] && [ "\${h#0}" != "$h" ]; do h=\${h#0}; done
      if [ "\${#h}" -gt 9 ]; then echo unknown; else echo "$h"; fi ;;
  esac
}
before=unknown
if [ "$guard_active" -eq 1 ]; then
  before=$(headroom "$("$GUARD" --headroom)")
fi
ONCE="once.$$.$(date +%s)"
export SUDO_ASKPASS="$HELPER"
export OPENCODE_SUDO_ASKPASS_ONCE="$ONCE"

"$SUDO" -A "$@"
rc=$?
rm -rf "$RUNTIME/$ONCE" 2>/dev/null || :

after=unknown
if [ "$guard_active" -eq 1 ]; then
  after=$(headroom "$("$GUARD" --headroom)")
fi
if [ "$before" != unknown ] && [ "$after" != unknown ] && [ "$after" -lt "$before" ]; then
  printf '' > "$RUNTIME/breaker" 2>/dev/null || :
  echo ${shQuote(BREAKER_MESSAGE)} >&2
fi

exit $rc
`;
}

/**
 * Text of the `/bin/sh` askpass helper (SUDO_ASKPASS for the shim): answers exactly one
 * password prompt per sudo call — atomic one-shot via mkdir. Secret source: non-empty
 * OPENCODE_SUDO_ASKPASS_PASSWORD from the environment (to stdout), empty — refuse without
 * fallback, unset — exec the fallback helper. The secret is never stored or printed to stderr.
 */
export function renderHelper(p: { runtimeDir: string; fallbackHelperPath: string }): string {
  return `${scriptHeader("askpass helper", "renderHelper")}RUNTIME=${shQuote(p.runtimeDir)}
FALLBACK_HELPER=${shQuote(p.fallbackHelperPath)}

ONCE="\${OPENCODE_SUDO_ASKPASS_ONCE:-}"
case "$ONCE" in
  once.*.*) ;;
  *) echo "oc-sudo: askpass helper invoked without a one-shot marker" >&2; exit 1 ;;
esac
# Strict once.<digits>.<digits>: the * glob would accept non-digits and extra dots.
once_pid=\${ONCE#once.}
once_pid=\${once_pid%%.*}
once_time=\${ONCE#once."$once_pid".}
case "$once_pid" in ""|*[!0-9]*) echo "oc-sudo: malformed askpass one-shot marker" >&2; exit 1 ;; esac
case "$once_time" in ""|*[!0-9]*) echo "oc-sudo: malformed askpass one-shot marker" >&2; exit 1 ;; esac

# Empty variable is an error, not a fallback — checked before the marker is consumed.
if [ -n "\${OPENCODE_SUDO_ASKPASS_PASSWORD+set}" ] && [ -z "$OPENCODE_SUDO_ASKPASS_PASSWORD" ]; then
  echo ${shQuote(EMPTY_PASSWORD_MESSAGE)} >&2
  exit 1
fi

if [ ! -d "$RUNTIME" ]; then
  echo "oc-sudo: runtime directory is missing; reinstall the opencode-sudo-askpass-agent runtime" >&2
  exit 1
fi

# Atomic one-shot: the directory exists — the prompt was already answered (sudo retries on a wrong password).
if ! mkdir "$RUNTIME/$ONCE" 2>/dev/null; then
  echo "oc-sudo: password already provided for this sudo call" >&2
  exit 1
fi

if [ -n "\${OPENCODE_SUDO_ASKPASS_PASSWORD+set}" ]; then
  printf '%s\\n' "$OPENCODE_SUDO_ASKPASS_PASSWORD"
else
  exec "$FALLBACK_HELPER"
fi
`;
}

/** Package state for `/sudo-status`; there is no secret value in the type by design. */
export interface SudoStatusReport {
  shimActive: boolean;
  /** Why the shim is inactive, or "". */
  reason: string;
  breakerOpen: boolean;
  /** Secret source category (classifySecretSource vocabulary). */
  secretSource: "env" | "empty" | "fallback";
  fallbackHelperOk: boolean;
  passFileOk: boolean;
  guardOk: boolean;
  /** A number or "unknown" (counter unavailable / guard fail-open). */
  headroom: string;
  warnings: readonly string[];
}

/** `/sudo-status` report text: categories and warnings only, never the secret value. */
export function formatSudoStatus(r: SudoStatusReport): string {
  const lines = [`shim: ${r.shimActive ? "active" : "inactive"}`];
  if (r.reason !== "") lines.push(`reason: ${r.reason}`);
  lines.push(
    `breaker: ${r.breakerOpen ? "open" : "closed"}`,
    `secret: ${r.secretSource}`,
    `fallback helper: ${r.fallbackHelperOk ? "ok" : "missing"}`,
    `pass file: ${r.passFileOk ? "ok" : "missing"}`,
    `guard: ${r.guardOk ? "ok" : "missing or bad"}`,
    `headroom: ${r.headroom}`,
  );
  if (r.warnings.length > 0) {
    lines.push("warnings:", ...r.warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}
