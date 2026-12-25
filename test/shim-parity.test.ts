// Differential test: the shim ≡ classifySudoArgs (spec §6).
// For each vector: (a) class from classifySudoArgs; (b) the shim's actual branch
// (SUDO/GUARD stubs, env under control); (c) comparison. Skipped without a POSIX shell.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySudoArgs, renderHelper, renderShim } from "../src/core.ts";

const SHELL = findShell();

function findShell(): string {
  const override = process.env.OC_TEST_SHELL;
  if (override) return existsSync(override) ? override : "";
  if (process.platform !== "win32") return existsSync("/bin/sh") ? "/bin/sh" : "";
  const found: string[] = [];
  try {
    const probe = spawnSync("where.exe", ["sh.exe"], { encoding: "utf8" });
    if (probe.status === 0)
      found.push(...(probe.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch {
    // where.exe unavailable — fall back to typical paths
  }
  found.push(
    "C:/Program Files/Git/usr/bin/sh.exe",
    "C:/Program Files/Git/bin/sh.exe",
    "C:/Program Files/Git/usr/bin/bash.exe",
  );
  for (const p of found) if (p && existsSync(p)) return p;
  return "";
}

const toPosix = (p: string): string => p.replaceAll("\\", "/");

// Stubs: sudo logs every argument on its own [arg] line; guard answers 3.
const SUDO_STUB = `#!/bin/sh
printf 'ARGS %s\\n' "$#" >> "$SHIM_SUDO_LOG"
for a in "$@"; do printf '[%s]\\n' "$a" >> "$SHIM_SUDO_LOG"; done
exit 0
`;
const GUARD_STUB = `#!/bin/sh
if [ "$1" = "--headroom" ]; then echo 3; fi
exit 0
`;
const ASKPASS_STUB = `#!/bin/sh
exit 0
`;

interface Fixture {
  dir: string;
  shim: string;
  log: string;
}

function makeFixture(over?: {
  sudoStub?: string;
}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "oc-shim-parity-"));
  const runtime = join(dir, "rt");
  mkdirSync(runtime);
  const files: Array<[string, string]> = [
    ["sudo-stub.sh", over?.sudoStub ?? SUDO_STUB],
    ["guard-stub.sh", GUARD_STUB],
    ["askpass-stub.sh", ASKPASS_STUB],
    ["fallback-stub.sh", ASKPASS_STUB],
    ["pass", "pass-content"],
  ];
  for (const [name, content] of files) {
    const path = join(dir, name);
    writeFileSync(path, content);
    // Linux enforces the executable bit when the shim execs a stub; Git Bash on Windows does not.
    if (name.endsWith(".sh")) chmodSync(path, 0o755);
  }
  const log = join(dir, "sudo.log");
  const shim = join(dir, "shim.sh");
  writeFileSync(
    shim,
    renderShim({
      sudoPath: toPosix(join(dir, "sudo-stub.sh")),
      guardPath: toPosix(join(dir, "guard-stub.sh")),
      askpassHelperPath: toPosix(join(dir, "askpass-stub.sh")),
      runtimeDir: toPosix(runtime),
      fallbackHelperPath: toPosix(join(dir, "fallback-stub.sh")),
      passFilePath: toPosix(join(dir, "pass")),
    }),
  );
  return { dir, shim, log };
}

function withFixture<T>(fn: (fx: Fixture) => T, over?: { sudoStub?: string }): T {
  const fx = makeFixture(over);
  try {
    return fn(fx);
  } finally {
    // A spawn may still hold the directory on Windows (EBUSY); cleanup is best-effort.
    try {
      rmSync(fx.dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/** Actual shim outcome: the branch class, or null if sudo was never called (reject). */
function runShim(fx: Fixture, args: readonly string[], env?: Record<string, string | undefined>, shell = SHELL) {
  rmSync(fx.log, { force: true });
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, OPENCODE_SUDO_ASKPASS_PASSWORD: "sentinel", OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: "", SHIM_SUDO_LOG: toPosix(fx.log), ...env }))
    if (v !== undefined) merged[k] = v;
  const r = spawnSync(shell, [fx.shim, ...args], { encoding: "utf8", env: merged });
  return { status: r.status, argv: readInvocation(fx.log), stderr: r.stderr ?? "" };
}

function readInvocation(logPath: string): string[] | null {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, "utf8").replace(/\r$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  const m = /^ARGS (\d+)$/.exec(lines[0] ?? "");
  if (!m) return [];
  const argc = Number(m[1]);
  return lines.slice(1, 1 + argc).map((l) => (l.startsWith("[") && l.endsWith("]") ? l.slice(1, -1) : l));
}

function sameArgs<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function shimClass(fx: Fixture, args: readonly string[]): "reject" | "auth" | "passthrough" {
  const { status, argv, stderr } = runShim(fx, args);
  if (argv === null) {
    expect(status).toBe(1);
    // Reject must carry the classifier's reason (also guards against an unrelated early refusal).
    const expected = classifySudoArgs(args);
    expect(expected.kind).toBe("reject");
    expect(stderr).toContain(`oc-sudo: ${expected.reason}`);
    return "reject";
  }
  if (sameArgs(argv, ["-A", ...args])) return "auth";
  if (sameArgs(argv, [...args])) return "passthrough";
  throw new Error(`unexpected sudo call: ${JSON.stringify(argv)} for args=${JSON.stringify(args)}`);
}

const VECTORS: readonly (readonly string[])[] = [
  ["-n", "true"], ["-h"], ["-V"], ["--help"], ["--version"], ["--non-interactive", "-l"], ["-nV"],
  ["-n", "-S", "cmd"], ["-SE", "cmd"], ["-S", "cmd"], ["-E", "cmd"], ["--stdin"],
  ["--preserve-env=FOO", "cmd"], ["--preserve-env", "cmd"], ["-u", "root", "systemctl", "status"],
  ["-u", "root", "--", "-S", "x"], ["-p", "Password:", "-l"], ["-l"], ["-k"], ["-uroot", "cmd"],
  ["-v"], ["-"], ["--", "-S", "x"], ["cmd", "-S"], ["-nu", "root", "-n"], ["-hn"], ["-Xn"],
  ["-uS"], ["-S"], [], [""], ["-n", ""], ["--help=x"], ["--version=2"], ["--stdin=x"],
  ["--foo=bar", "cmd"], ["--helpfoo", "cmd"], ["-n", "-"], ["-u", "-S"], ["-C", "4", "-n"],
  ["-A", "-n"], ["-A"], ["-lS"], ["-nsE"], ["-E", "-n"], ["--", "-l"], ["-r0", "-n"], ["-t90", "cmd"],
  // env assignments before options (including =x / !=x / /=x which are NOT assignments)
  ["FOO=1", "-E", "cmd"], ["FOO=1", "--preserve-env=X", "cmd"], ["FOO=1", "-S", "cmd"],
  ["FOO=1", "--help"], ["-u", "root", "X=1", "-E"], ["/usr/bin/env", "-E"],
  ["=x", "-S", "cmd"], ["!=x", "-S", "cmd"], ["/=x", "-S", "cmd"],
  // ambiguous long prefixes are not options: they are not passthrough
  ["--h"], ["--p"], ["--pre"], ["--v"], ["--lo"], ["--login", "x", "-n"],
  // long-option abbreviations
  ["--preserve-en", "cmd"], ["--preserve-en=FOO", "cmd"], ["--preserve-e=FOO", "cmd"],
  ["--stdi", "cmd"], ["--non-int", "cmd"], ["--hel"], ["--vers"],
  // long options with a required value
  ["--user", "-n", "id"], ["--prompt", "-n", "id"], ["--prompt", "--help", "cmd"],
  ["--prompt", "--stdin", "cmd"], ["--group", "-V", "id"], ["--user=root", "-S"],
  // -h as remote host (and remaining options still scanned, so -E is rejected)
  ["-h", "host", "cmd"], ["-hhost", "cmd"], ["-h", "--", "cmd"], ["-h", "host"],
  ["-h", "host", "-E", "id"], ["-h", "host", "--preserve-env", "id"], ["-h", "host", "-S", "id"],
  ["-h", "host", "-n", "id"], ["-h", "FOO=1"], ["-h", ""], ["-hh"], ["-hV"], ["-hS"],
  // paths and dashes as option values
  ["-u", "root", "-n"], ["-u", "-n"], ["-n", "-u"], ["-u", "-u", "x"], ["-p", "--", "cmd"],
  // whitespace and unicode
  [" "], ["  "], ["\t"], [" -S"], ["\t-S"], ["-S "], ["-\tS"], ["-éS"], ["-é"],
  // misc bundles
  ["-pfoo", "cmd"], ["-up"], ["-puS"], ["-pS"], ["-hS"], ["-xV"], ["-Vx"], ["-Sfoo"], ["-Efoo"],
  ["--help="], ["--non-interactive=x"], ["--preserve-env="], ["--stdin="], ["---stdin"],
  ["-u", ""], ["-p", ""], ["-u"], ["-nh"], ["-nVh"],
];

describe.skipIf(SHELL === "")("shim parity", () => {
  test("shim ≡ classifySudoArgs: explicit vectors (§6)", { timeout: 120_000 }, () => {
    withFixture((fx) => {
      for (const vec of VECTORS) {
        expect(shimClass(fx, vec)).toBe(classifySudoArgs(vec).kind);
      }
    });
  });

  // Deterministic fuzz: the same LCG seed — the vector set is reproducible.
  test("shim ≡ classifySudoArgs: 120-vector fuzz", { timeout: 120_000 }, () => {
    const POOL = ["-n", "-S", "-E", "-h", "-V", "-u", "-p", "-C", "-c", "-a", "-l", "-v", "-k", "--",
                  "-", "--stdin", "--preserve-env=LC_ALL", "--help", "--non-interactive", "--foo",
                  "cmd", "ls", "root", "Password:", "-nS", "-SE", "-uS", "-t", "-r", "",
                  "--preserve-en", "--stdi", "--user", "--prompt", "-hhost", "FOO=1", " ",
                  "--non-int", "--hel", "--group", "--user=root", "-pfoo", "-up"];
    let seed = 20261220;
    const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
    withFixture((fx) => {
      for (let i = 0; i < 120; i++) {
        const len = 1 + Math.floor(next() * 4);
        const vec = Array.from({ length: len }, () => POOL[Math.floor(next() * POOL.length)]!);
        expect(shimClass(fx, vec)).toBe(classifySudoArgs(vec).kind);
      }
    });
  });

  // §6.2: fallback preflight; §6.3 (rev.): HELPER is checked unconditionally before sudo.
  test("shim: fallback preflight and a missing HELPER refuse before sudo", { timeout: 60_000 }, () => {
    // env unset + fallback helper and pass present → auth reaches sudo
    withFixture((fx) => {
      const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_PASSWORD: undefined });
      expect(r.argv).toEqual(["-A", "-l"]);
    });
    // fallback helper missing → refusal without calling sudo
    withFixture((fx) => {
      rmSync(join(fx.dir, "fallback-stub.sh"), { force: true });
      const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_PASSWORD: undefined });
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
    });
    // pass file missing → refusal
    withFixture((fx) => {
      rmSync(join(fx.dir, "pass"), { force: true });
      const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_PASSWORD: undefined });
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
    });
    // pass file empty ([ -s ]) → refusal
    withFixture((fx) => {
      writeFileSync(join(fx.dir, "pass"), "");
      const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_PASSWORD: undefined });
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
    });
    // HELPER missing with env set → refusal before sudo (instead of a burned attempt)
    withFixture((fx) => {
      rmSync(join(fx.dir, "askpass-stub.sh"), { force: true });
      const r = runShim(fx, ["-l"]);
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
    });
  });

  // §7: atomic one-shot, strict once.<digits>.<digits> format, secret sources.
  test("helper: one-shot, strict ONCE format and source selection", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      const runtime = toPosix(join(fx.dir, "rt"));
      const helper = toPosix(join(fx.dir, "helper.sh"));
      writeFileSync(
        helper,
        renderHelper({ runtimeDir: runtime, fallbackHelperPath: toPosix(join(fx.dir, "fallback-stub.sh")) }),
      );
      const run = (once: string | undefined, password: string | undefined) => {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
        delete env.OPENCODE_SUDO_ASKPASS_PASSWORD;
        delete env.OPENCODE_SUDO_ASKPASS_ONCE;
        if (once !== undefined) env.OPENCODE_SUDO_ASKPASS_ONCE = once;
        if (password !== undefined) env.OPENCODE_SUDO_ASKPASS_PASSWORD = password;
        const r = spawnSync(SHELL, [helper], { encoding: "utf8", env });
        return { status: r.status, stdout: r.stdout };
      };

      // valid ONCE: the secret goes to stdout, the marker is created
      expect(run("once.123.456", "pw")).toEqual({ status: 0, stdout: "pw\n" });
      expect(existsSync(join(fx.dir, "rt", "once.123.456"))).toBe(true);
      // repeated call with the same ONCE: refusal with empty stdout
      expect(run("once.123.456", "pw")).toEqual({ status: 1, stdout: "" });
      // malformed/invalid ONCE values are rejected
      for (const bad of [undefined, "", "once.1x.2", "once.1.2y", "once.1.2.3", "once..2", "../evil", "once.1."])
        expect(run(bad, "pw").status).toBe(1);
      // empty env — refusal without fallback
      expect(run("once.7.7", "")).toEqual({ status: 1, stdout: "" });
    });
  });

  // Behavioral coverage: exit codes, breaker creation on headroom drop, guard/secret refusals.
  test("shim: passes the real sudo exit code through", { timeout: 60_000 }, () => {
    withFixture(
      (fx) => {
        expect(runShim(fx, ["-l"]).status).toBe(7);
        expect(runShim(fx, ["-n", "-l"]).status).toBe(7);
      },
      { sudoStub: "#!/bin/sh\nexit 7\n" },
    );
  });

  test("shim: headroom drop opens the breaker and keeps the sudo exit code", { timeout: 60_000 }, () => {
    withFixture(
      (fx) => {
        // Stateful guard: first `--headroom` in a run prints 3 and marks; the second prints 2.
        const guard = [
          "#!/bin/sh",
          'if [ "$1" = "--headroom" ]; then',
          '  if [ -f "$SHIM_SUDO_LOG.seen" ]; then echo 2; else : > "$SHIM_SUDO_LOG.seen"; echo 3; fi',
          "fi",
          "exit 0",
        ].join("\n");
        writeFileSync(join(fx.dir, "guard-stub.sh"), guard);
        chmodSync(join(fx.dir, "guard-stub.sh"), 0o755);
        writeFileSync(join(fx.dir, "sudo-stub.sh"), "#!/bin/sh\nexit 7\n");
        chmodSync(join(fx.dir, "sudo-stub.sh"), 0o755);

        const first = runShim(fx, ["-l"]);
        expect(first.status).toBe(7); // the exit code is not lost when the breaker trips
        expect(first.stderr).toContain("sudo authentication failed");
        expect(existsSync(join(fx.dir, "rt", "breaker"))).toBe(true);
      },
    );
  });

  test("shim: an open breaker refuses auth but lets passthrough through", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      writeFileSync(join(fx.dir, "rt", "breaker"), "");
      const refused = runShim(fx, ["-l"]);
      expect(refused.status).toBe(1);
      expect(refused.argv).toBeNull();
      expect(refused.stderr).toContain("sudo authentication failed");
      expect(runShim(fx, ["-n", "-l"]).argv).toEqual(["-n", "-l"]);
      expect(runShim(fx, ["--help"]).argv).toEqual(["--help"]);
    });
  });

  test("shim: empty password, missing guard and missing helper refuse before sudo", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_PASSWORD: "" });
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
      expect(r.stderr).toContain("is set but empty");
    });
    withFixture((fx) => {
      rmSync(join(fx.dir, "guard-stub.sh"), { force: true });
      const r = runShim(fx, ["-l"]);
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
      expect(r.stderr).toContain("sudo-faillock-guard");
    });
    withFixture((fx) => {
      rmSync(join(fx.dir, "askpass-stub.sh"), { force: true });
      const r = runShim(fx, ["-l"]);
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
      expect(r.stderr).toContain("askpass helper");
    });
  });

  test("shim: the explicit no-guard override skips a missing guard only", { timeout: 60_000 }, () => {
    const allow = { OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: "1" };
    // Missing guard + flag=1 → sudo runs, warning on stderr, breaker never created.
    withFixture((fx) => {
      rmSync(join(fx.dir, "guard-stub.sh"), { force: true });
      const r = runShim(fx, ["-l"], allow);
      expect(r.status).toBe(0);
      expect(r.argv).toEqual(["-A", "-l"]);
      expect(r.stderr).toContain("ALLOW_NO_GUARD");
      expect(r.stderr).toContain("without pam_faillock");
      expect(existsSync(join(fx.dir, "rt", "breaker"))).toBe(false);
    });
    // Missing guard without the exact value "1" → still fail-closed.
    for (const value of [undefined, "", "0", "true", " 1"]) {
      withFixture((fx) => {
        rmSync(join(fx.dir, "guard-stub.sh"), { force: true });
        const r = runShim(fx, ["-l"], { OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD: value });
        expect(r.status).toBe(1);
        expect(r.argv).toBeNull();
        expect(r.stderr).toContain("sudo-faillock-guard");
      });
    }
    // A present guard still runs and can refuse even with the flag set.
    withFixture((fx) => {
      writeFileSync(join(fx.dir, "guard-stub.sh"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(fx.dir, "guard-stub.sh"), 0o755);
      const r = runShim(fx, ["-l"], allow);
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
    });
    // An open breaker still refuses with the flag set.
    withFixture((fx) => {
      rmSync(join(fx.dir, "guard-stub.sh"), { force: true });
      writeFileSync(join(fx.dir, "rt", "breaker"), "");
      const r = runShim(fx, ["-l"], allow);
      expect(r.status).toBe(1);
      expect(r.argv).toBeNull();
      expect(r.stderr).toContain("sudo authentication failed");
    });
    // Passthrough does not involve the guard at all.
    withFixture((fx) => {
      rmSync(join(fx.dir, "guard-stub.sh"), { force: true });
      const r = runShim(fx, ["-n", "-l"], allow);
      expect(r.argv).toEqual(["-n", "-l"]);
      expect(r.stderr).toBe("");
    });
  });

  test("shim: leading zeros and huge headroom do not break the comparison", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      const guard = '#!/bin/sh\nif [ "$1" = "--headroom" ]; then echo 09; fi\nexit 0\n';
      writeFileSync(join(fx.dir, "guard-stub.sh"), guard);
      chmodSync(join(fx.dir, "guard-stub.sh"), 0o755);
      const r = runShim(fx, ["-l"]);
      expect(r.argv).toEqual(["-A", "-l"]);
      expect(existsSync(join(fx.dir, "rt", "breaker"))).toBe(false);
      expect(r.stderr).toBe("");
    });
    withFixture((fx) => {
      const guard = '#!/bin/sh\nif [ "$1" = "--headroom" ]; then echo 99999999999999999999; fi\nexit 0\n';
      writeFileSync(join(fx.dir, "guard-stub.sh"), guard);
      chmodSync(join(fx.dir, "guard-stub.sh"), 0o755);
      const r = runShim(fx, ["-l"]);
      expect(r.argv).toEqual(["-A", "-l"]);
      expect(r.stderr).toBe("");
    });
  });

  test("shim: a vanished runtime on headroom drop still exits with the sudo code", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      // A stale runtime dir is removed between the two headroom reads by rmdir'ing it in the
      // guard's second call — the breaker write then fails, and the shim must still exit $rc.
      const guard = [
        "#!/bin/sh",
        'if [ "$1" = "--headroom" ]; then',
        '  if [ -f "$SHIM_SUDO_LOG.seen" ]; then rm -rf "$SHIM_RUNTIME" 2>/dev/null; echo 2; else : > "$SHIM_SUDO_LOG.seen"; echo 3; fi',
        "fi",
        "exit 0",
      ].join("\n");
      writeFileSync(join(fx.dir, "guard-stub.sh"), guard);
      chmodSync(join(fx.dir, "guard-stub.sh"), 0o755);
      writeFileSync(join(fx.dir, "sudo-stub.sh"), "#!/bin/sh\nexit 5\n");
      chmodSync(join(fx.dir, "sudo-stub.sh"), 0o755);
      const r = runShim(fx, ["-l"], { SHIM_RUNTIME: toPosix(join(fx.dir, "rt")) });
      expect(r.status).toBe(5);
      expect(r.stderr).toContain("sudo authentication failed");
    });
  });

  // Integration: the shim exports SUDO_ASKPASS and the one-shot marker; the real helper answers once.
  test("shim → askpass helper: one-shot password, marker shape and cleanup", { timeout: 60_000 }, () => {
    withFixture((fx) => {
      const askpassOut = join(fx.dir, "askpass.out");
      const sudoStub = [
        "#!/bin/sh",
        'if [ -n "$SUDO_ASKPASS" ] && [ -x "$SUDO_ASKPASS" ]; then',
        '  "$SUDO_ASKPASS" > "$SHIM_ASKPASS_OUT" 2>/dev/null || echo FAIL >> "$SHIM_ASKPASS_OUT"',
        '  "$SUDO_ASKPASS" >> "$SHIM_ASKPASS_OUT" 2>/dev/null || echo SECOND_REFUSED >> "$SHIM_ASKPASS_OUT"',
        "fi",
        "exit 0",
      ].join("\n");
      writeFileSync(join(fx.dir, "sudo-stub.sh"), sudoStub);
      chmodSync(join(fx.dir, "sudo-stub.sh"), 0o755);
      const helper = renderHelper({
        runtimeDir: toPosix(join(fx.dir, "rt")),
        fallbackHelperPath: toPosix(join(fx.dir, "fallback-stub.sh")),
      });
      writeFileSync(join(fx.dir, "askpass-stub.sh"), helper);
      chmodSync(join(fx.dir, "askpass-stub.sh"), 0o755);

      const r = runShim(fx, ["-l"], { SHIM_ASKPASS_OUT: toPosix(askpassOut) });
      expect(r.status).toBe(0);
      const out = readFileSync(askpassOut, "utf8");
      expect(out).toContain("sentinel");
      expect(out).toContain("SECOND_REFUSED");
      // the shim cleans the one-shot marker after the call
      const leftovers = readdirSync(join(fx.dir, "rt")).filter((e) => e.startsWith("once."));
      expect(leftovers).toEqual([]);
    });
  });
});
