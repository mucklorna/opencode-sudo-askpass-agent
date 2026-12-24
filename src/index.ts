import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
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
  classifySecretSource,
  PASSWORD_KEY,
  passFileOk,
  prependPath,
  projectEnvHasPasswordKey,
  renderHelper,
  renderShim,
  resolveRealSudo,
  userExecutableOk,
  type FileStat,
  type SudoStatusReport,
} from "./core.ts";
import { SudoAskpassAgent } from "./rpc.ts";

// OpenCode plugin: on Linux installs a `PATH` shim for `sudo` for shell commands and serves
// the `sudo-status` RPC. Non-Linux is a complete no-op. State lives in the setup closure.

const REAL_SUDO_CANDIDATES = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"] as const;
const RUNTIME_PREFIX = "oc-sudo-";
const RUNTIME_DIR_MODE = 0o700;
const SCRIPT_FILE_MODE = 0o700;
const PROJECT_ENV_WARNING =
  `project .opencode/.env defines ${PASSWORD_KEY}; move it to ~/.config/opencode/.env`;
const GLOBAL_ENV_WARNING =
  "~/.config/opencode/.env is accessible by group/other; run chmod 600";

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
function resolveRealSudoPath(tmpRoot: string, candidates: readonly string[]): string | null {
  const candidate = resolveRealSudo(candidates, readFileStat);
  if (candidate === null) return null;
  const resolved = realpathSync(candidate);
  const prefix = join(tmpRoot, RUNTIME_PREFIX);
  if (resolved === prefix.slice(0, -1) || resolved.startsWith(prefix)) return null;
  return candidate;
}

/** The runtime and scripts are owned by the current user and closed to group/other. */
function assertOwnedAndPrivate(paths: readonly string[], uid: number): void {
  for (const path of paths) {
    const s = statSync(path);
    if (s.uid !== uid || (s.mode & 0o077) !== 0) throw new Error(`insecure runtime path: ${path}`);
  }
}

/** Guard `--headroom`: a number or "unknown" (guard missing/failed/fail-open). */
function readGuardHeadroom(guard: string): string {
  const r = spawnSync(guard, ["--headroom"], { encoding: "utf8", timeout: 2000 });
  const out = (r.stdout ?? "").trim();
  return r.status === 0 && /^[0-9]+$/.test(out) ? out : "unknown";
}

/** Marker file naming the installing process: runtimes of dead processes are stale. */
const OWNER_MARKER = "owner";

function writeOwnerMarker(runtimeDir: string): void {
  writeFileSync(join(runtimeDir, OWNER_MARKER), String(process.pid), { mode: 0o600 });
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
  } catch {
    return;
  }
  for (const entry of readdirSync(tmpRoot)) {
    if (!entry.startsWith(RUNTIME_PREFIX)) continue;
    const dir = join(tmpRoot, entry);
    if (dir === ownRuntimeDir) continue;
    try {
      const pid = Number.parseInt(readFileSync(join(dir, OWNER_MARKER), "utf8").trim(), 10);
      if (!Number.isInteger(pid) || pid <= 0 || processAlive(pid)) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // unreadable marker (foreign or racing install) — leave the directory alone
    }
  }
}

/** Case-insensitive PATH lookup: Windows shells may carry `Path`, not `PATH`. */
function pathEnvKey(env: Record<string, string | undefined>): string | undefined {
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH");
}

/** Case-insensitive get of a password-like key (the runtime always writes one canonical name). */
function readEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  return env[key] ?? env[key.toUpperCase()];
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
      } = { runtimeDir: null, shimInactiveReason: "", secretSource: null };

      const tmpRoot = deps.tmpRoot ?? tmpdir();
      const runtimePrefix = join(tmpRoot, RUNTIME_PREFIX);

      const teardownRuntime = (): void => {
        if (state.runtimeDir === null) return;
        rmSync(state.runtimeDir, { recursive: true, force: true });
        state.runtimeDir = null;
      };

      const installRuntime = (): boolean => {
        const sudoPath = resolveRealSudoPath(tmpRoot, deps.sudoCandidates ?? REAL_SUDO_CANDIDATES);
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
          return true;
        } catch (err) {
          if (newRuntime !== null) rmSync(newRuntime, { recursive: true, force: true });
          const message = err instanceof Error ? err.message : "unknown error";
          state.shimInactiveReason = `failed to install sudo shim: ${message}`;
          return false;
        }
      };

      const collectStatusWarnings = (cwd: string): string[] => {
        const warnings: string[] = [];
        if (projectEnvDefinesPassword(cwd)) warnings.push(PROJECT_ENV_WARNING);
        if (isGlobalEnvTooOpen()) warnings.push(GLOBAL_ENV_WARNING);
        return warnings;
      };

      const buildStatusReport = (cwd: string): SudoStatusReport => {
        const uid = currentUid();
        const paths = askpassFilePaths();
        const guardOk = userExecutableOk(readFileStat(paths.guard), uid);
        const passOk = passFileOk(readFileStat(paths.passFile), uid);
        return {
          shimActive: state.runtimeDir !== null,
          reason: state.shimInactiveReason,
          breakerOpen: state.runtimeDir !== null && existsSync(join(state.runtimeDir, "breaker")),
          secretSource: state.secretSource ?? classifySecretSource(readEnv(process.env, PASSWORD_KEY)),
          fallbackHelperOk: userExecutableOk(readFileStat(paths.fallbackHelper), uid),
          passFileOk: passOk,
          guardOk,
          headroom: guardOk ? readGuardHeadroom(paths.guard) : "unknown",
          warnings: collectStatusWarnings(cwd),
        };
      };

      const runtimeForShell = (): string | null => {
        // Self-healing: an externally removed runtime (tmp cleaner, sweep) re-installs lazily.
        if (state.runtimeDir !== null && !existsSync(state.runtimeDir)) state.runtimeDir = null;
        if (state.shimInactiveReason !== "" && state.runtimeDir === null) return null;
        if (state.runtimeDir === null && !installRuntime()) return null;
        return state.runtimeDir;
      };

      // Delivers the shim PATH prefix into every shell command; the snapshot replaces
      // process.env, so the prefix is set here per call (never on process.env itself).
      // The secret category is observed from the same snapshot — the value is dropped.
      const hookRegistration = await ctx.shell.hook("create.before", (event) => {
        state.secretSource = classifySecretSource(readEnv(event.env, PASSWORD_KEY));
        const runtimeDir = runtimeForShell();
        if (runtimeDir === null) return;
        const pathKey = pathEnvKey(event.env) ?? "PATH";
        const current = event.env[pathKey];
        const next = prependPath(current, runtimeDir);
        if (next !== current) event.env = { ...event.env, [pathKey]: next };
      });

      // New session: reset the breaker (one session = one breaker) and refresh warnings.
      // Sub-agent sessions are created as children too; their reset is harmless (the breaker
      // opens only on a real failed attempt and re-arms on the next drop).
      // Sweep stale runtimes once on load as well as on every session start.
      sweepStaleRuntimes(tmpRoot, state.runtimeDir);
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const _event of ctx.event.subscribe({
            types: ["session.created"],
            signal: controller.signal,
          })) {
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
        await hookRegistration.dispose();
        await registration.dispose();
        teardownRuntime();
      };
    },
  };
}

/** Defaults for OpenCode's loader; tests inject deps through `defineSudoAskpassAgent`. */
const plugin = defineSudoAskpassAgent();
export default plugin;
