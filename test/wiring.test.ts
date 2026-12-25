// Wiring tests for src/index.ts against a fake OpenCode plugin context: lazy install via the
// shell hook, breaker reset per session, status report. The plugin is driven through injected
// deps (`platform`, `tmpRoot`), so most behavior is testable on any OS with a POSIX shell.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSudoAskpassAgent } from "../src/index.ts";
import { PASSWORD_KEY, type SudoStatusReport } from "../src/core.ts";

// The sweep prefix is needed by the sweep test.
const RUNTIME_PREFIX = "oc-sudo-";

type ShellEvent = { command: string; cwd: string; timeout: number; shell: string; env: Record<string, string | undefined> };
type ShellHook = (event: ShellEvent) => void;

interface RpcRegistration {
  dispose: () => Promise<void>;
  events: { emit: (name: string, data: unknown) => Promise<void> };
}

/** Minimal fake of the OpenCode plugin context: only what the plugin touches. */
function fakeContext(opts: {
  platform: string;
  directory: string;
  tmpRoot?: string;
  sudoCandidates?: readonly string[];
  /** When set, `event.subscribe` throws this error (covers the loop's catch). */
  eventError?: Error;
}) {
  let shellHook: ShellHook | null = null;
  let rpcHandlers: { status: () => Promise<unknown>; reset: () => Promise<unknown> } | null = null;
  let disposed = false;
  const emitted: Array<{ name: string; data: unknown }> = [];
  let pushEventImpl: (event: { type: string; sessionID?: string; data?: { parentID?: string } }) => void = () => {};

  const controller = new AbortController();

  const definition = defineSudoAskpassAgent({
    platform: opts.platform,
    tmpRoot: opts.tmpRoot,
    sudoCandidates: opts.sudoCandidates,
  });
  let setupCleanup: (() => void) | null = null;
  const setupPromise = (definition.setup({
    location: { directory: opts.directory },
    shell: {
      hook: async (_name: string, cb: ShellHook) => {
        shellHook = cb;
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: async function* (_o: { types?: string[]; signal?: AbortSignal }) {
        if (opts.eventError) throw opts.eventError;
        const queue: Array<{ type: string; sessionID?: string; data?: { parentID?: string } }> = [];
        let notify: (() => void) | null = null;
        pushEventImpl = (event) => {
          queue.push(event);
          notify?.();
        };
        while (!controller.signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              notify = resolve;
              controller.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            if (controller.signal.aborted) return;
          }
          yield queue.shift()!;
        }
      },
    },
    rpc: {
      register: async (_def: unknown, handlers: { status: () => Promise<unknown>; reset: () => Promise<unknown> }) => {
        rpcHandlers = handlers;
        return {
          dispose: async () => {
            disposed = true;
          },
          events: { emit: async (name: string, data: unknown) => void emitted.push({ name, data }) },
        } satisfies RpcRegistration;
      },
    },
  } as never) as Promise<unknown>).then((cleanup) => {
    setupCleanup = cleanup as unknown as (() => void) | null;
  });

  return {
    setupPromise,
    get shellHook() {
      if (shellHook === null) throw new Error("shell hook not registered");
      return shellHook;
    },
    get rpc() {
      if (rpcHandlers === null) throw new Error("rpc not registered");
      return rpcHandlers;
    },
    get disposed() {
      return disposed;
    },
    get emitted() {
      return emitted;
    },
    /** Delivers a real event into the plugin's subscription stream. */
    pushEvent: (event: { type: string; sessionID?: string; data?: { parentID?: string } }) => pushEventImpl(event),
    cleanup: () => {
      controller.abort();
      if (setupCleanup !== null) setupCleanup();
    },
  };
}

/** Fake HOME with the companion files the plugin checks. */
async function withFakeHome<T>(fn: (home: string, tmpRoot: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "oc-sudo-wiring-"));
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  const sudoConfig = join(home, ".config", "sudo");
  for (const dir of [bin, sudoConfig]) mkdirSync(dir, { recursive: true });
  const guard = join(bin, "sudo-faillock-guard");
  writeFileSync(guard, "#!/bin/sh\nif [ \"$1\" = \"--headroom\" ]; then echo 5; fi\nexit 0\n");
  chmodSync(guard, 0o755);
  const fallbackHelper = join(bin, "sudo-askpass-agent");
  writeFileSync(fallbackHelper, "#!/bin/sh\nexit 0\n");
  chmodSync(fallbackHelper, 0o755);
  const passFile = join(sudoConfig, "pass");
  writeFileSync(passFile, "secret\n");
  chmodSync(passFile, 0o600);

  const tmpRoot = join(root, "tmp");
  mkdirSync(tmpRoot);

  const prev = { HOME: process.env.HOME, OPENCODE_SUDO_ASKPASS_PASSWORD: process.env.OPENCODE_SUDO_ASKPASS_PASSWORD };
  process.env.HOME = home;
  process.env.OPENCODE_SUDO_ASKPASS_PASSWORD = "pw";
  try {
    return await fn(home, tmpRoot);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort on Windows
    }
  }
}

function shellEvent(env: Record<string, string | undefined> = {}): ShellEvent {
  return { command: "sudo -l", cwd: "/w", timeout: 30_000, shell: "/bin/sh", env };
}

/** Runs the registered hook; returns event.env after it (the hook may replace the property). */
function runHook(fake: ReturnType<typeof fakeContext>, event: ShellEvent): Record<string, string | undefined> {
  fake.shellHook(event);
  return event.env;
}

// These tests exercise Linux-only install logic (real sudo resolution). On a Linux CI box they
// run fully; elsewhere the runtime can't install, so they are skipped.
const onLinux = process.platform === "linux";

describe("sudo-askpass-agent wiring", () => {
  test("non-Linux platform registers nothing", async () => {
    await withFakeHome(async (home, tmpRoot) => {
      const fake = fakeContext({ platform: "win32", directory: home, tmpRoot });
      await fake.setupPromise;
      let hookAccessThrew = false;
      try {
        void fake.shellHook;
      } catch {
        hookAccessThrew = true;
      }
      expect(hookAccessThrew).toBe(true);
      let rpcAccessThrew = false;
      try {
        void fake.rpc;
      } catch {
        rpcAccessThrew = true;
      }
      expect(rpcAccessThrew).toBe(true);
    });
  });

  test.skipIf(!onLinux)("shell hook lazily installs the runtime and prepends it to PATH (case-insensitive)", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;

        // First shell event: install happens lazily here.
        const env1 = runHook(fake, shellEvent({ PATH: "/usr/bin:/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const runtimeDir = env1.PATH!.split(":")[0]!;
        expect(runtimeDir.startsWith(tmpRoot)).toBe(true);
        expect(runtimeDir).toMatch(/oc-sudo-/);
        expect(statSync(runtimeDir).mode & 0o777).toBe(0o700);
        for (const file of ["sudo", "askpass-helper"]) {
          expect(statSync(join(runtimeDir, file)).mode & 0o777).toBe(0o700);
          expect(readFileSync(join(runtimeDir, file), "utf8")).toMatch(/^#!\/bin\/sh\n/);
        }
        // The prefix is idempotent: a second call does not duplicate it.
        const env2 = runHook(fake, shellEvent({ PATH: env1.PATH }));
        expect(env2.PATH!.split(":").filter((e) => e === runtimeDir).length).toBe(1);

        // A `Path` key (Windows-style) is honored instead of `PATH`.
        const env3 = runHook(fake, shellEvent({ Path: "/usr/bin" }));
        expect(env3.Path!.startsWith(runtimeDir)).toBe(true);
        expect(env3.PATH).toBeUndefined();
      });
    },
  );

  test.skipIf(!onLinux)("RPC status reports the active shim without the secret", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(true);
        expect(report.breakerOpen).toBe(false);
        expect(report.secretSource).toBe("env");
        expect(report.fallbackHelperOk).toBe(true);
        expect(report.passFileOk).toBe(true);
        expect(report.guardOk).toBe(true);
        expect(report.headroom).toBe("5");
        expect(JSON.stringify(report)).not.toContain("pw");
      });
    },
  );

  test.skipIf(!onLinux)("missing companion files: shim installs but status reports missing", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        rmSync(join(home, ".local", "bin", "sudo-faillock-guard"));
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        runHook(fake, shellEvent({ PATH: "/usr/bin" }));
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(true);
        expect(report.guardOk).toBe(false);
        expect(report.headroom).toBe("unknown");
      });
    },
  );

  test.skipIf(!onLinux)("missing guard with the explicit no-guard override adds a status warning", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        rmSync(join(home, ".local", "bin", "sudo-faillock-guard"));
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;

        // Flag arrives only through the shell env snapshot (env-loader).
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: "1" }));
        let report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.guardOk).toBe(false);
        expect(report.headroom).toBe("unknown");
        expect(report.warnings.some((w) => w.includes("ALLOW_NO_GUARD") && w.includes("sudo-faillock-guard"))).toBe(true);

        // Without the flag there is no override warning.
        runHook(fake, shellEvent({ PATH: "/usr/bin" }));
        report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.warnings.some((w) => w.includes("ALLOW_NO_GUARD"))).toBe(false);

        // A non-"1" value in the snapshot is not an override and produces no warning.
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: "true" }));
        report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.warnings.some((w) => w.includes("ALLOW_NO_GUARD"))).toBe(false);

        // The process.env fallback before the first shell snapshot.
        const prev = process.env.OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD;
        process.env.OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD = "1";
        try {
          const fresh = fakeContext({ platform: "linux", directory: home, tmpRoot });
          await fresh.setupPromise;
          const early = (await fresh.rpc.status()) as SudoStatusReport;
          expect(early.warnings.some((w) => w.includes("missing or not trusted") && w.includes("ALLOW_NO_GUARD"))).toBe(true);
        } finally {
          if (prev === undefined) delete process.env.OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD;
          else process.env.OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD = prev;
        }

        // The warning is also gone once the guard exists again, even with the flag set.
        const guard = join(home, ".local", "bin", "sudo-faillock-guard");
        writeFileSync(guard, "#!/bin/sh\nif [ \"$1\" = \"--headroom\" ]; then echo 5; fi\nexit 0\n");
        chmodSync(guard, 0o755);
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: "1" }));
        report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.guardOk).toBe(true);
        expect(report.warnings.some((w) => w.includes("ALLOW_NO_GUARD"))).toBe(false);
      });
    },
  );

  test.skipIf(!onLinux)("project .opencode/.env with the password key is reported as a warning", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const project = join(home, "project");
        mkdirSync(join(project, ".opencode"), { recursive: true });
        writeFileSync(join(project, ".opencode", ".env"), "OPENCODE_SUDO_ASKPASS_PASSWORD=zzz\n");
        const fake = fakeContext({ platform: "linux", directory: project, tmpRoot });
        await fake.setupPromise;
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.warnings.some((w) => w.includes("project .opencode/.env"))).toBe(true);
        // The warning does not disable the shim.
        expect(report.shimActive).toBe(true);
      });
    },
  );

  test.skipIf(!onLinux)("cleanup removes the runtime dir", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin" }));
        const runtimeDir = env.PATH!.split(":")[0]!;
        expect(existsSync(runtimeDir)).toBe(true);
        fake.cleanup();
        // Teardown is async-fire; poll briefly for the removal.
        for (let i = 0; i < 50 && existsSync(runtimeDir); i++) await new Promise((r) => setTimeout(r, 20));
        expect(existsSync(runtimeDir)).toBe(false);
        expect(fake.disposed).toBe(true);
      });
    },
  );

  test.skipIf(!onLinux)("session.created resets the breaker file", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const runtimeDir = env.PATH!.split(":")[0]!;
        writeFileSync(join(runtimeDir, "breaker"), "");
        expect((await fake.rpc.status() as SudoStatusReport).breakerOpen).toBe(true);

        fake.pushEvent({ type: "session.created" });
        await new Promise((r) => setTimeout(r, 50));
        expect((await fake.rpc.status() as SudoStatusReport).breakerOpen).toBe(false);
        expect(existsSync(join(runtimeDir, "breaker"))).toBe(false);
      });
    },
  );

  test.skipIf(!onLinux)("a child session does not reset the breaker", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const runtimeDir = env.PATH!.split(":")[0]!;
        writeFileSync(join(runtimeDir, "breaker"), "");

        fake.pushEvent({ type: "session.created", data: { parentID: "ses_parent" } });
        await new Promise((r) => setTimeout(r, 50));
        expect((await fake.rpc.status() as SudoStatusReport).breakerOpen).toBe(true);
        expect(existsSync(join(runtimeDir, "breaker"))).toBe(true);
      });
    },
  );

  test.skipIf(!onLinux)("a failed install is retried on the next shell call", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        // First call fails: tmpRoot is a regular file, so mkdtemp gets ENOTDIR.
        rmSync(tmpRoot, { recursive: true, force: true });
        writeFileSync(tmpRoot, "not-a-dir");
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const first = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        expect(first.PATH).toBe("/usr/bin");
        expect((await fake.rpc.status() as SudoStatusReport).shimActive).toBe(false);

        // Fix tmpRoot: the very next shell call installs the runtime.
        rmSync(tmpRoot, { force: true });
        mkdirSync(tmpRoot);
        const second = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        expect(second.PATH!.startsWith(tmpRoot)).toBe(true);
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(true);
        expect(report.reason).toBe("");
      });
    },
  );

  test.skipIf(!onLinux)("a missing runtime dir is reported as inactive", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const runtimeDir = env.PATH!.split(":")[0]!;
        expect((await fake.rpc.status() as SudoStatusReport).shimActive).toBe(true);

        rmSync(runtimeDir, { recursive: true, force: true });
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(false);
      });
    },
  );

  test.skipIf(!onLinux)("guard headroom output is normalized in the status report", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const guard = join(home, ".local", "bin", "sudo-faillock-guard");
        writeFileSync(guard, "#!/bin/sh\nif [ \"$1\" = \"--headroom\" ]; then echo 007; fi\nexit 0\n");
        chmodSync(guard, 0o755);
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.headroom).toBe("7");

        writeFileSync(guard, "#!/bin/sh\nif [ \"$1\" = \"--headroom\" ]; then echo 9999999999; fi\nexit 0\n");
        chmodSync(guard, 0o755);
        expect((await fake.rpc.status() as SudoStatusReport).headroom).toBe("unknown");

        writeFileSync(guard, "#!/bin/sh\nif [ \"$1\" = \"--headroom\" ]; then echo abc; fi\nexit 0\n");
        chmodSync(guard, 0o755);
        expect((await fake.rpc.status() as SudoStatusReport).headroom).toBe("unknown");
      });
    },
  );

  test.skipIf(!onLinux)("secret category is read case-insensitively from the shell env", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        runHook(fake, shellEvent({ PATH: "/usr/bin", opencode_sudo_askpass_password: "pw" }));
        expect((await fake.rpc.status() as SudoStatusReport).secretSource).toBe("env");
      });
    },
  );

  test.skipIf(!onLinux)("RPC reset clears the breaker and emits updated", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const runtimeDir = env.PATH!.split(":")[0]!;
        writeFileSync(join(runtimeDir, "breaker"), "");

        const report = (await fake.rpc.reset()) as SudoStatusReport;
        expect(report.breakerOpen).toBe(false);
        expect(existsSync(join(runtimeDir, "breaker"))).toBe(false);
        expect(fake.emitted.some((e) => e.name === "updated")).toBe(true);
      });
    },
  );

  test.skipIf(!onLinux)("sweep keeps live-process runtimes and our own, removes dead ones", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin" }));
        const runtimeDir = env.PATH!.split(":")[0]!;

        // A foreign runtime owned by a dead process is removed by session.created sweep...
        const deadDir = join(tmpRoot, `${RUNTIME_PREFIX}dead`);
        mkdirSync(deadDir);
        writeFileSync(join(deadDir, "owner"), "999999999");
        // ...a live-process runtime (our own pid, different dir) is kept...
        const liveDir = join(tmpRoot, `${RUNTIME_PREFIX}live`);
        mkdirSync(liveDir);
        writeFileSync(join(liveDir, "owner"), String(process.pid));
        // ...and a marker-less directory is never touched.
        const foreignDir = join(tmpRoot, `${RUNTIME_PREFIX}foreign`);
        mkdirSync(foreignDir);

        fake.pushEvent({ type: "session.created" });
        await new Promise((r) => setTimeout(r, 50));
        expect(existsSync(runtimeDir)).toBe(true);      // our own — untouched
        expect(existsSync(liveDir)).toBe(true);         // live process — untouched
        expect(existsSync(foreignDir)).toBe(true);      // no marker — untouched
        expect(existsSync(deadDir)).toBe(false);        // dead process — swept
      });
    },
  );

  test.skipIf(!onLinux)("missing real sudo leaves the shim inactive with a reason", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({
          platform: "linux",
          directory: home,
          tmpRoot,
          sudoCandidates: ["/nonexistent/sudo"],
        });
        await fake.setupPromise;
        const env = runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        expect(env.PATH).toBe("/usr/bin"); // no prefix added
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(false);
        expect(report.reason).toBe("real sudo not found");
      });
    },
  );

  test.skipIf(!onLinux)("unwritable tmpRoot fails installation with a reason", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        // A regular file where the runtime dirs would go makes mkdtemp fail (ENOTDIR).
        rmSync(tmpRoot, { recursive: true, force: true });
        writeFileSync(tmpRoot, "not-a-dir");
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot });
        await fake.setupPromise;
        runHook(fake, shellEvent({ PATH: "/usr/bin", OPENCODE_SUDO_ASKPASS_PASSWORD: "pw" }));
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(false);
        expect(report.reason).toStartWith("failed to install sudo shim:");
      });
    },
  );

  test.skipIf(!onLinux)("an event stream failure is swallowed", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const fake = fakeContext({
          platform: "linux",
          directory: home,
          tmpRoot,
          eventError: new Error("stream broke"),
        });
        await fake.setupPromise;
        await new Promise((r) => setTimeout(r, 30));
        // Plugin still serves RPC after the stream failure.
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(false);
        fake.cleanup();
      });
    },
  );

  test.skipIf(!onLinux)("a missing tmpRoot is tolerated on load and by the sweep", async () => {
      await withFakeHome(async (home, tmpRoot) => {
        const missing = join(home, "no-such-tmp");
        const fake = fakeContext({ platform: "linux", directory: home, tmpRoot: missing });
        await fake.setupPromise;
        fake.pushEvent({ type: "session.created" });
        await new Promise((r) => setTimeout(r, 30));
        // No runtime could install; status reports inactive without throwing.
        const report = (await fake.rpc.status()) as SudoStatusReport;
        expect(report.shimActive).toBe(false);
        fake.cleanup();
      });
    },
  );
});