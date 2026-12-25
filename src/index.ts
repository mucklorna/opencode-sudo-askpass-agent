import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import {
  ALLOW_NO_GUARD_KEY,
  allowNoGuardEnabled,
  classifySecretSource,
  PASSWORD_KEY,
  passFileOk,
  prependPath,
  projectEnvHasPasswordKey,
  removeTreeSafe,
  renderHelper,
  renderShim,
  resolveRealSudoPath,
  RUNTIME_PREFIX,
  userExecutableOk,
  type FileStat,
  type SudoStatusReport,
} from "./core.ts";
import { SudoAskpassAgent } from "./rpc.ts";

// OpenCode plugin: on Linux installs a `PATH` shim for `sudo` for shell commands and serves
// the `sudo-status` RPC. Non-Linux is a complete no-op. State lives in the setup closure.

const REAL_SUDO_CANDIDATES = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"] as const;
const RUNTIME_DIR_MODE = 0o700;
const SCRIPT_FILE_MODE = 0o700;
const PROJECT_ENV_WARNING =
  `project .opencode/.env defines ${PASSWORD_KEY}; move it to ~/.config/opencode/.env`;
const GLOBAL_ENV_WARNING =
  "~/.config/opencode/.env is accessible by group/other; run chmod 600";
const NO_GUARD_OVERRIDE_WARNING =
  `sudo-faillock-guard is missing or not trusted; running without pam_faillock protection because ${ALLOW_NO_GUARD_KEY}=1`;

/** Home directory for baked-in askpass paths (HOME wins over passwd). */
function homeDir(): string {
  return process.env.HOME || homedir();
}

/** `~/.config/opencode/.env` is accessible to group/other (it must be 600). */
function isGlobalEnvTooOpen(): boolean {
  try {
    return (statSync(join(homeDir(), ".config", "opencode", ".env")).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

function askpassFilePaths(): { fallbackHelper: string; guard: string; passFile: string } {
  const home = homeDir();
  return {
    fallbackHelper: join(home, ".local", "bin", "sudo-askpass-agent"),
    guard: join(home, ".local", "bin", "sudo-faillock-guard"),
    passFile: join(home, ".config", "sudo", "pass"),
  };
}

function readFileStat(path: string): FileStat | null {
  try {
    const s = statSync(path);
    return { isFile: s.isFile(), mode: s.mode & 0o777, uid: s.uid, size: s.size };
  } catch {
    return null;
  }
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/** Project `<cwd>/.opencode/.env` contains the password key (the value is never logged). */
function projectEnvDefinesPassword(cwd: string): boolean {
  try {
    return projectEnvHasPasswordKey(readFileSync(join(cwd, ".opencode", ".env"), "utf8"));
  } catch {
    return false;
  }
}

/** Resolve the real sudo; its canonical path must not be inside the package runtime dirs. */
function resolveRealSudoFor(tmpRoot: string, candidates: readonly string[]): string | null {
  return resolveRealSudoPath(candidates, join(tmpRoot, RUNTIME_PREFIX), readFileStat, realpathSync);
}

/** The runtime and scripts are owned by the current user and closed to group/other. */
function assertOwnedAndPrivate(paths: readonly string[], uid: number): void {
  for (const path of paths) {
    const s = statSync(path);
    if (s.uid !== uid || (s.mode & 0o077) !== 0) throw new Error(`insecure runtime path: ${path}`);
  }
}

/** Guard `--headroom`: a normalized number or "unknown" (guard missing/failed/fail-open). */
function readGuardHeadroom(guard: string): string {
  const r = spawnSync(guard, ["--headroom"], { encoding: "utf8", timeout: 2000 });
  const out = (r.stdout ?? "").trim();
  if (r.status !== 0 || !/^[0-9]+$/.test(out)) return "unknown";
  return normalizeHeadroom(out);
}

/** Mirrors the shim's headroom(): strip leading zeros, treat oversized counters as unknown. */
function normalizeHeadroom(value: string): string {
  const stripped = value.replace(/^0+(?=\d)/, "");
  return stripped.length > 9 ? "unknown" : stripped;
}

/** Marker file naming the installing process: runtimes of dead processes are stale. */
const OWNER_MARKER = "owner";

function writeOwnerMarker(runtimeDir: string): void {
  const marker = join(runtimeDir, OWNER_MARKER);
  writeFileSync(marker, String(process.pid), { mode: 0o600 });
  chmodSync(marker, 0o600); // umask may have restricted the mode further
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes runtime dirs left by dead processes only. Several OpenCode locations share one
 * server (one tmpdir), so deleting by prefix would destroy other live locations' runtimes —
 * including our own. A directory without a readable marker is never touched.
 */
function sweepStaleRuntimes(tmpRoot: string, ownRuntimeDir: string | null): void {
  try {
    if (!statSync(tmpRoot).isDirectory()) return;
    for (const entry of readdirSync(tmpRoot)) {
      if (!entry.startsWith(RUNTIME_PREFIX)) continue;
      const dir = join(tmpRoot, entry);
      if (dir === ownRuntimeDir) continue;
      try {
        if (!lstatSync(dir).isDirectory()) continue;
        const raw = readFileSync(join(dir, OWNER_MARKER), "utf8").trim();
        if (!/^[1-9][0-9]*$/.test(raw)) continue;
        const pid = Number.parseInt(raw, 10);
        if (processAlive(pid)) continue;
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // unreadable marker (foreign or racing install) — leave the directory alone
      }
    }
  } catch {
    // tmpRoot vanished or is unreadable — sweep is best-effort
  }
}

/** Case-insensitive PATH lookup: Windows shells may carry `Path`, not `PATH`. */
function pathEnvKey(env: Record<string, string | undefined>): string | undefined {
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH");
}

/** Case-insensitive get of a password-like key (the runtime always writes one canonical name). */
function readEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const found = Object.keys(env).find((k) => k.toUpperCase() === key);
  return found === undefined ? undefined : env[found];
}

/**
 * OpenCode plugin: on Linux delivers a `sudo` PATH shim into shell commands via the
 * `shell.create.before` hook and serves the names-only `sudo-askpass-agent` RPC.
 * Non-Linux is a complete no-op. The runtime installs lazily on the first session and
 * survives across sessions; the breaker resets on every `session.created`.
 */
export function defineSudoAskpassAgent(deps: {
  platform?: string;
  tmpRoot?: string;
  /** Override the real-sudo candidates (tests: exercise the "sudo not found" path). */
  sudoCandidates?: readonly string[];
} = {}): Parameters<typeof Plugin.define>[0] {
  return {
    id: "sudo-askpass-agent",
    async setup(ctx) {
      const platform = deps.platform ?? process.platform;
      if (platform !== "linux") return;

      let state: {
        runtimeDir: string | null;
        shimInactiveReason: string;
        /** Last secret category observed in a shell env snapshot (never the value). */
        secretSource: SudoStatusReport["secretSource"] | null;
        /** Last no-guard override value observed in a shell env snapshot; null before the first. */
        allowNoGuard: boolean | null;
      } = { runtimeDir: null, shimInactiveReason: "", secretSource: null, allowNoGuard: null };

      const tmpRoot = deps.tmpRoot ?? tmpdir();
      const runtimePrefix = join(tmpRoot, RUNTIME_PREFIX);

      const teardownRuntime = (): void => {
        if (state.runtimeDir === null) return;
        removeTreeSafe(state.runtimeDir);
        state.runtimeDir = null;
      };

      const installRuntime = (): boolean => {
        const sudoPath = resolveRealSudoFor(tmpRoot, deps.sudoCandidates ?? REAL_SUDO_CANDIDATES);
        if (sudoPath === null) {
          state.shimInactiveReason = "real sudo not found";
          return false;
        }
        const paths = askpassFilePaths();
        let newRuntime: string | null = null;
        try {
          newRuntime = mkdtempSync(runtimePrefix);
          chmodSync(newRuntime, RUNTIME_DIR_MODE);
          const shimPath = join(newRuntime, "sudo");
          const askpassHelperPath = join(newRuntime, "askpass-helper");
          writeFileSync(
            shimPath,
            renderShim({
              sudoPath,
              guardPath: paths.guard,
              askpassHelperPath,
              runtimeDir: newRuntime,
              fallbackHelperPath: paths.fallbackHelper,
              passFilePath: paths.passFile,
            }),
            { mode: SCRIPT_FILE_MODE },
          );
          writeFileSync(
            askpassHelperPath,
            renderHelper({ runtimeDir: newRuntime, fallbackHelperPath: paths.fallbackHelper }),
            { mode: SCRIPT_FILE_MODE },
          );
          writeOwnerMarker(newRuntime);
          chmodSync(shimPath, SCRIPT_FILE_MODE);
          chmodSync(askpassHelperPath, SCRIPT_FILE_MODE);
          assertOwnedAndPrivate([newRuntime, shimPath, askpassHelperPath, join(newRuntime, OWNER_MARKER)], currentUid());
          state.runtimeDir = newRuntime;
          state.shimInactiveReason = "";
          return true;
        } catch (err) {
          if (newRuntime !== null) rmSync(newRuntime, { recursive: true, force: true });
          const message = err instanceof Error ? err.message : "unknown error";
          state.shimInactiveReason = `failed to install sudo shim: ${message}`;
          return false;
        }
      };

      const collectStatusWarnings = (cwd: string, guardOk: boolean, allowNoGuard: boolean): string[] => {
        const warnings: string[] = [];
        if (projectEnvDefinesPassword(cwd)) warnings.push(PROJECT_ENV_WARNING);
        if (isGlobalEnvTooOpen()) warnings.push(GLOBAL_ENV_WARNING);
        if (!guardOk && allowNoGuard) warnings.push(NO_GUARD_OVERRIDE_WARNING);
        return warnings;
      };

      const buildStatusReport = (cwd: string): SudoStatusReport => {
        const uid = currentUid();
        const paths = askpassFilePaths();
        const guardOk = userExecutableOk(readFileStat(paths.guard), uid);
        const passOk = passFileOk(readFileStat(paths.passFile), uid);
        const allowNoGuard =
          state.allowNoGuard ?? allowNoGuardEnabled(readEnv(process.env, ALLOW_NO_GUARD_KEY));
        return {
          shimActive: state.runtimeDir !== null && existsSync(state.runtimeDir),
          reason: state.shimInactiveReason,
          breakerOpen: state.runtimeDir !== null && existsSync(join(state.runtimeDir, "breaker")),
          secretSource: state.secretSource ?? classifySecretSource(readEnv(process.env, PASSWORD_KEY)),
          fallbackHelperOk: userExecutableOk(readFileStat(paths.fallbackHelper), uid),
          passFileOk: passOk,
          guardOk,
          headroom: guardOk ? readGuardHeadroom(paths.guard) : "unknown",
          warnings: collectStatusWarnings(cwd, guardOk, allowNoGuard),
        };
      };

      const runtimeForShell = (): string | null => {
        // Self-healing: an externally removed runtime (tmp cleaner, sweep) re-installs lazily.
        if (state.runtimeDir !== null && !existsSync(state.runtimeDir)) state.runtimeDir = null;
        // A failed install is retried on the next shell call; only "sudo not found" is sticky.
        if (state.runtimeDir === null && state.shimInactiveReason === "real sudo not found") return null;
        if (state.runtimeDir === null && !installRuntime()) return null;
        return state.runtimeDir;
      };

      // Delivers the shim PATH prefix into every shell command; the snapshot replaces
      // process.env, so the prefix is set here per call (never on process.env itself).
      // The secret category is observed from the same snapshot — the value is dropped.
      const hookRegistration = await ctx.shell.hook("create.before", (event) => {
        state.secretSource = classifySecretSource(readEnv(event.env, PASSWORD_KEY));
        state.allowNoGuard = allowNoGuardEnabled(readEnv(event.env, ALLOW_NO_GUARD_KEY));
        const runtimeDir = runtimeForShell();
        if (runtimeDir === null) return;
        const pathKey = pathEnvKey(event.env) ?? "PATH";
        const current = event.env[pathKey];
        const next = prependPath(current, runtimeDir);
        if (next !== current) event.env = { ...event.env, [pathKey]: next };
      });

      // New top-level session: reset the breaker (one user session = one breaker) and sweep stale
      // runtimes. Child sessions (sub-agents) do not reset an open breaker — an agent must not be
      // able to re-arm auth attempts by spawning sub-agents.
      sweepStaleRuntimes(tmpRoot, state.runtimeDir);
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.created"],
            signal: controller.signal,
          })) {
            const parentID = (event as { data?: { parentID?: string } }).data?.parentID;
            if (parentID !== undefined) continue;
            sweepStaleRuntimes(tmpRoot, state.runtimeDir);
            if (state.runtimeDir !== null) rmSync(join(state.runtimeDir, "breaker"), { force: true });
            state.shimInactiveReason = "";
          }
        } catch {
          // the stream was aborted or failed — nothing else to do
        }
      })();

      const registration = await ctx.rpc.register(SudoAskpassAgent, {
        status: async () => buildStatusReport(ctx.location.directory) as unknown as Record<string, unknown>,
        reset: async () => {
          if (state.runtimeDir !== null) rmSync(join(state.runtimeDir, "breaker"), { force: true });
          const report = buildStatusReport(ctx.location.directory);
          await registration.events.emit("updated", { ...report } as unknown as Record<string, unknown>);
          return report as unknown as Record<string, unknown>;
        },
      });

      return async () => {
        controller.abort();
        try {
          await hookRegistration.dispose();
        } finally {
          try {
            await registration.dispose();
          } finally {
            teardownRuntime();
          }
        }
      };
    },
  };
}

/** Defaults for OpenCode's loader; tests inject deps through `defineSudoAskpassAgent`. */
const plugin = defineSudoAskpassAgent();
export default plugin;
