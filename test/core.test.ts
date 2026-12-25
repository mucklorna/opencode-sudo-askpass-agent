import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOW_NO_GUARD_KEY,
  allowNoGuardEnabled,
  classifySecretSource,
  classifySudoArgs,
  formatSudoStatus,
  projectEnvHasPasswordKey,
  removeTreeSafe,
  resolveRealSudoPath,
  userExecutableOk,
  passFileOk,
  prependPath,
  renderHelper,
  renderShim,
  resolveRealSudo,
  type FileStat,
  type SudoStatusReport,
} from "../src/core.ts";

describe("path helpers", () => {
  test("prependPath puts the directory first and is idempotent", () => {
    expect(prependPath("/a:/b", "/x")).toBe("/x:/a:/b");
    expect(prependPath("/x:/a", "/x")).toBe("/x:/a");
    expect(prependPath(undefined, "/x")).toBe("/x");
    // earlier duplicates are dropped; empty segments are skipped
    expect(prependPath("/x:/a:/x", "/x")).toBe("/x:/a");
    expect(prependPath("/usr/bin::/bin", "/x")).toBe("/x:/usr/bin:/bin");
  });
});

test("projectEnvHasPasswordKey catches the key by name and ignores comments", () => {
  expect(projectEnvHasPasswordKey("OPENCODE_SUDO_ASKPASS_PASSWORD=zzz\n")).toBe(true);
  expect(projectEnvHasPasswordKey('  export OPENCODE_SUDO_ASKPASS_PASSWORD="q"\n')).toBe(true);
  expect(projectEnvHasPasswordKey("# OPENCODE_SUDO_ASKPASS_PASSWORD=old\nFOO=1\n")).toBe(false);
  expect(projectEnvHasPasswordKey("FOO=OPENCODE_SUDO_ASKPASS_PASSWORD=1\n")).toBe(false);
  // another key name must not match
  expect(projectEnvHasPasswordKey("SOME_OTHER_PASSWORD=zzz\n")).toBe(false);
  // CRLF, BOM and whitespace around `=` still match
  expect(projectEnvHasPasswordKey("OPENCODE_SUDO_ASKPASS_PASSWORD=x\r\n")).toBe(true);
  expect(projectEnvHasPasswordKey("\uFEFFOPENCODE_SUDO_ASKPASS_PASSWORD=x\n")).toBe(true);
  expect(projectEnvHasPasswordKey("  export\tOPENCODE_SUDO_ASKPASS_PASSWORD = x\n")).toBe(true);
});

describe("classifySudoArgs", () => {
  test("reject: -S/--stdin/-E/--preserve-env and bundles containing S/E", () => {
    for (const a of [["-S","cmd"], ["--stdin"], ["-E","cmd"], ["--preserve-env=FOO","cmd"], ["-nS","cmd"]])
      expect(classifySudoArgs(a).kind).toBe("reject");
  });

  test("reject: unambiguous long-option abbreviations of reject options", () => {
    for (const a of [["--preserve-en","cmd"], ["--preserve-en=FOO","cmd"], ["--preserve-e=FOO","cmd"], ["--stdi","cmd"]])
      expect(classifySudoArgs(a).kind).toBe("reject");
  });

  test("reject: env assignments before options do not stop the scan", () => {
    for (const a of [["FOO=1","-E","cmd"], ["FOO=1","--preserve-env=X","cmd"], ["FOO=1","-S","cmd"], ["FOO=1","-E"]])
      expect(classifySudoArgs(a).kind).toBe("reject");
    // a path command stops the scan: -E is the command's own argument
    expect(classifySudoArgs(["/usr/bin/env","-E"]).kind).toBe("auth");
  });

  test("passthrough: -n/-h/-V and their long forms, abbreviations too", () => {
    for (const a of [["-n","true"], ["-h"], ["-V"], ["--help"], ["--version"], ["--non-interactive","-l"], ["-nV"], ["--hel"], ["--vers"], ["--non-int","-l"], ["FOO=1","--help"]])
      expect(classifySudoArgs(a).kind).toBe("passthrough");
  });

  test("auth: long options with a required value consume the next token", () => {
    for (const a of [["--prompt","-n","id"], ["--user","-n","id"], ["--group","-V","id"], ["--prompt","--help","cmd"]])
      expect(classifySudoArgs(a).kind).toBe("auth");
    // with `=value` the next token is a command: passthrough options still count
    expect(classifySudoArgs(["--user=root","-n","cmd"]).kind).toBe("passthrough");
  });

  test("auth: -h host is a remote host, not help", () => {
    for (const a of [["-h","host","cmd"], ["-h","host"], ["-hhost","cmd"]])
      expect(classifySudoArgs(a).kind).toBe("auth");
    // `-h` followed by an option or `--` stays help
    expect(classifySudoArgs(["-h","--","cmd"]).kind).toBe("passthrough");
  });

  test("auth: option values are not confused with command options", () => {
    expect(classifySudoArgs(["-u", "root", "systemctl", "status"]).kind).toBe("auth");
    expect(classifySudoArgs(["-u", "root", "--", "-S", "x"]).kind).toBe("auth");
    expect(classifySudoArgs(["-p", "Password:", "-l"]).kind).toBe("auth");
    expect(classifySudoArgs(["-l"]).kind).toBe("auth");
    expect(classifySudoArgs(["-k"]).kind).toBe("auth");
  });
});

const stat = (over: Partial<FileStat>): FileStat =>
  ({ isFile: true, mode: 0o755, uid: 1000, size: 10, ...over });

test("ALLOW_NO_GUARD_KEY / allowNoGuardEnabled: only the exact value 1 enables the override", () => {
  expect(ALLOW_NO_GUARD_KEY).toBe("OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD");
  expect(allowNoGuardEnabled("1")).toBe(true);
  for (const v of ["", "0", "true", "yes", " 1", "1 ", undefined]) expect(allowNoGuardEnabled(v)).toBe(false);
});

test("classifySecretSource: env/empty/fallback", () => {
  expect(classifySecretSource("pw")).toBe("env");
  expect(classifySecretSource("")).toBe("empty");
  expect(classifySecretSource(undefined)).toBe("fallback");
});

test("userExecutableOk: owner exec bit, permissions, uid, file type, null", () => {
  expect(userExecutableOk(stat({}), 1000)).toBe(true);
  expect(userExecutableOk(stat({ mode: 0o775 }), 1000)).toBe(false);
  expect(userExecutableOk(stat({ mode: 0o644 }), 1000)).toBe(false);
  // group/other exec bits without owner exec are not executable for the owner
  expect(userExecutableOk(stat({ mode: 0o610 }), 1000)).toBe(false);
  expect(userExecutableOk(stat({ mode: 0o601 }), 1000)).toBe(false);
  expect(userExecutableOk(stat({ isFile: false }), 1000)).toBe(false);
  expect(userExecutableOk(stat({ uid: 0 }), 1000)).toBe(false);
  expect(userExecutableOk(null, 1000)).toBe(false);
});

test("passFileOk: owned non-empty 0o600/0o400 only", () => {
  expect(passFileOk(stat({ mode: 0o600 }), 1000)).toBe(true);
  expect(passFileOk(stat({ mode: 0o400 }), 1000)).toBe(true);
  expect(passFileOk(stat({ mode: 0o644 }), 1000)).toBe(false);
  expect(passFileOk(stat({ mode: 0o600, uid: 0 }), 1000)).toBe(false);
  expect(passFileOk(stat({ mode: 0o600, size: 0 }), 1000)).toBe(false);
  expect(passFileOk(stat({ mode: 0o600, isFile: false }), 1000)).toBe(false);
  expect(passFileOk(null, 1000)).toBe(false);
});

const good: FileStat = { isFile: true, mode: 0o755, uid: 0, size: 1 };
const statOf = (map: Record<string, FileStat | null>) => (p: string) => map[p] ?? null;

describe("resolveRealSudo", () => {
  test("the first valid candidate wins, setuid mode is valid", () => {
    const s = statOf({ "/usr/bin/sudo": good });
    expect(resolveRealSudo(["/usr/bin/sudo", "/bin/sudo"], s)).toBe("/usr/bin/sudo");
    expect(
      resolveRealSudo(["/usr/bin/sudo"], statOf({ "/usr/bin/sudo": { ...good, mode: 0o4755 } })),
    ).toBe("/usr/bin/sudo");
  });

  test("falls through to the next candidate when the first is invalid", () => {
    const s = statOf({ "/bin/sudo": good });
    expect(resolveRealSudo(["/usr/bin/sudo", "/bin/sudo"], s)).toBe("/bin/sudo");
    expect(
      resolveRealSudo(
        ["/usr/bin/sudo", "/bin/sudo"],
        statOf({ "/usr/bin/sudo": { ...good, uid: 1000 }, "/bin/sudo": good }),
      ),
    ).toBe("/bin/sudo");
  });

  test("null when no candidate is valid", () => {
    for (const bad of [null, { ...good, isFile: false }, { ...good, uid: 1000 }, { ...good, mode: 0o777 }, { ...good, mode: 0o644 }, { ...good, mode: 0o700 }]) {
      const s = statOf({ "/usr/bin/sudo": bad });
      expect(resolveRealSudo(["/usr/bin/sudo"], s)).toBeNull();
    }
    expect(resolveRealSudo([], statOf({}))).toBeNull();
  });
});

describe("resolveRealSudoPath", () => {
  const statOf = (map: Record<string, FileStat | null>) => (p: string) => map[p] ?? null;
  const goodSudo: FileStat = { isFile: true, mode: 0o4755, uid: 0, size: 1 };

  test("rejects a canonical path inside the runtime prefix", () => {
    const stat = statOf({ "/usr/bin/sudo": goodSudo });
    expect(resolveRealSudoPath(["/usr/bin/sudo"], "/tmp/oc-sudo-", stat, () => "/usr/bin/sudo")).toBe("/usr/bin/sudo");
    expect(resolveRealSudoPath(["/usr/bin/sudo"], "/tmp/oc-sudo-", stat, () => "/tmp/oc-sudo-abc/sudo")).toBeNull();
  });

  test("an unresolvable (throwing) candidate is treated as unusable", () => {
    const stat = statOf({ "/usr/bin/sudo": goodSudo });
    expect(resolveRealSudoPath(["/usr/bin/sudo"], "/tmp/oc-sudo-", stat, () => { throw new Error("ELOOP"); })).toBeNull();
  });

  test("no candidate → null without calling realpath", () => {
    let called = false;
    expect(resolveRealSudoPath(["/usr/bin/sudo"], "/tmp/oc-sudo-", () => null, () => { called = true; return ""; })).toBeNull();
    expect(called).toBe(false);
  });
});

describe("removeTreeSafe", () => {
  test("removes an existing tree and ignores missing or invalid paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-remove-"));
    writeFileSync(join(dir, "file"), "x");
    removeTreeSafe(dir);
    expect(existsSync(dir)).toBe(false);
    // missing path and a path whose parent is a regular file (ENOTDIR) are swallowed
    removeTreeSafe(dir);
    const file = join(tmpdir(), `oc-remove-file-${process.pid}`);
    writeFileSync(file, "x");
    removeTreeSafe(join(file, "nested", "deeper"));
    expect(existsSync(file)).toBe(true);
    removeTreeSafe(file);
  });
});

const shim = renderShim({ sudoPath: "/usr/bin/sudo", guardPath: "/home/u/.local/bin/sudo-faillock-guard",
                          askpassHelperPath: "/tmp/rt/askpass", runtimeDir: "/tmp/rt",
                          fallbackHelperPath: "/home/u/.local/bin/sudo-askpass-agent",
                          passFilePath: "/home/u/.config/sudo/pass" });
const helper = renderHelper({ runtimeDir: "/tmp/rt", fallbackHelperPath: "/home/u/.local/bin/sudo-askpass-agent" });

describe("renderShim", () => {
  test("shebang, baked absolute paths, no eval and no PATH lookup for sudo", () => {
    expect(shim.startsWith("#!/bin/sh")).toBe(true);
    for (const lit of ["/usr/bin/sudo", "/home/u/.local/bin/sudo-faillock-guard", "/tmp/rt/askpass",
                       "/home/u/.local/bin/sudo-askpass-agent", "/home/u/.config/sudo/pass"])
      expect(shim.includes(lit)).toBe(true);
    expect(shim.includes("eval ")).toBe(false);
    expect(shim.includes("command -v sudo")).toBe(false);
    expect(shim.includes('exec "$SUDO" "$@"')).toBe(true);
    expect(shim.includes('"$SUDO" -A "$@"')).toBe(true);
  });

  test("order breaker → guard → sudo, headroom is read twice", () => {
    const iBreaker = shim.indexOf('"$RUNTIME/breaker"');
    const iGuard = shim.indexOf('"$GUARD" --min 3');
    const iSudo = shim.indexOf('"$SUDO" -A "$@"');
    expect(iBreaker).toBeGreaterThan(-1);
    expect(iGuard).toBeGreaterThan(iBreaker);
    expect(iSudo).toBeGreaterThan(iGuard);
    expect(shim.split("--headroom").length - 1).toBe(2);
  });

  test("refuses -S/-E with exit 1", () => {
    expect(shim.includes("--stdin")).toBe(true);
    expect(shim.includes("preserve-env")).toBe(true);
  });

  test("fallback preflight — [ -x ] helper and [ -s ] pass, with the sudo-pass-set hint", () => {
    expect(shim.includes("FALLBACK=")).toBe(true);
    expect(shim.includes("PASS=")).toBe(true);
    expect(shim.includes('[ ! -x "$FALLBACK" ]')).toBe(true);
    expect(shim.includes('[ ! -s "$PASS" ]')).toBe(true);
    expect(shim.includes("sudo-pass-set")).toBe(true);
    expect(!/\bstat\b/.test(shim)).toBe(true);
    expect(shim.includes("ls -l ")).toBe(false);
  });

  test("HELPER executability is checked unconditionally before guard and sudo", () => {
    const iHelper = shim.indexOf('[ ! -x "$HELPER" ]');
    const iGuard = shim.indexOf('"$GUARD" --min 3');
    const iSudo = shim.indexOf('"$SUDO" -A "$@"');
    expect(iHelper).toBeGreaterThan(-1);
    expect(iHelper).toBeLessThan(iGuard);
    expect(iGuard).toBeLessThan(iSudo);
    expect(shim.includes('elif [ ! -x "$HELPER" ]')).toBe(false);
  });

  test("reads the OPENCODE_SUDO_ASKPASS_PASSWORD secret only at call time", () => {
    expect(shim.includes("OPENCODE_SUDO_ASKPASS_PASSWORD+set")).toBe(true);
    expect(shim.includes("$OPENCODE_SUDO_ASKPASS_PASSWORD")).toBe(true);
  });

  test("reads the no-guard flag at call time and guards the headroom reads", () => {
    expect(shim.includes("OPENCODE_SUDO_ASKPASS_ALLOW_NO_GUARD")).toBe(true);
    expect(shim.includes('if [ "$guard_active" -eq 1 ]; then')).toBe(true);
    expect(shim.includes("without pam_faillock protection")).toBe(true);
  });
});

describe("renderHelper", () => {
  test("atomic one-shot mkdir, env source, fallback helper", () => {
    expect(helper.startsWith("#!/bin/sh")).toBe(true);
    expect(helper.includes('mkdir "$RUNTIME/$ONCE"')).toBe(true);
    expect(helper.includes("*[!0-9]*")).toBe(true);
    expect(helper.includes(`printf '%s\\n' "$OPENCODE_SUDO_ASKPASS_PASSWORD"`)).toBe(true);
    expect(helper.includes('exec "$FALLBACK_HELPER"')).toBe(true);
    expect(helper.includes("exit 1")).toBe(true);
  });
});

describe("formatSudoStatus", () => {
  test("shows categories without the secret", () => {
    const r: SudoStatusReport = {
      shimActive: false, reason: "sudo not found", breakerOpen: true,
      secretSource: "env", fallbackHelperOk: false, passFileOk: false,
      guardOk: true, headroom: "unknown", warnings: ["project .opencode/.env has the key"],
    };
    const out = formatSudoStatus(r);
    expect(out).toMatch(/sudo not found/);
    expect(out).toMatch(/breaker: open/);
    expect(out).toMatch(/secret: env/);
    expect(out).toMatch(/headroom: unknown/);
    expect(out).toMatch(/project \.opencode\/\.env has the key/);
  });

  test("closed branches and unknown headroom", () => {
    const out = formatSudoStatus({
      shimActive: true, reason: "", breakerOpen: false,
      secretSource: "fallback", fallbackHelperOk: true, passFileOk: true,
      guardOk: false, headroom: "2", warnings: [],
    });
    expect(out).toMatch(/breaker: closed/);
    expect(out).toMatch(/guard: missing|guard: bad/);
    expect(out).toMatch(/headroom: 2/);
    expect(out.includes("undefined")).toBe(false);
  });
});
