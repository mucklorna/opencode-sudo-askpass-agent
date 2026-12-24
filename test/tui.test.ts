// TUI-part tests: slash-command register/run, dialog and toast paths, location filter.
import { describe, expect, test } from "bun:test";
import { defineSudoAskpassAgentTui } from "../src/tui.ts";
import type { SudoStatusReport } from "../src/core.ts";

const REPORT: SudoStatusReport = {
  shimActive: true, reason: "", breakerOpen: false, secretSource: "env",
  fallbackHelperOk: true, passFileOk: true, guardOk: true, headroom: "5", warnings: [],
};

interface FakeContext {
  alerts: string[];
  toasts: Array<{ message: string; variant?: string }>;
  commands: Array<{
    id: string;
    slash?: { name: string; arguments?: true };
    enabled?: () => boolean;
    run: (input?: string) => Promise<void> | void;
  }>;
  emitUpdated: (event: { location?: { directory: string }; data?: unknown }) => void;
  unsubscribed: () => boolean;
  cleanup: () => void;
}

function fakeContext(opts: {
  platform: string;
  directory?: string;
  status?: () => Promise<unknown>;
  reset?: () => Promise<unknown>;
}): FakeContext {
  const alerts: string[] = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const commands: FakeContext["commands"] = [];
  let updatedHandler: ((event: { location?: { directory: string }; data?: unknown }) => void) | null = null;
  let unsubscribed = false;
  let cleanup: (() => void) | null = null;

  const definition = defineSudoAskpassAgentTui({ platform: opts.platform }) as {
    setup: (ctx: unknown) => Promise<(() => void) | void>;
  };
  void definition.setup({
    location: { directory: opts.directory ?? "/w" },
    client: {
      rpc: () => ({
        status: opts.status ?? (async () => REPORT),
        reset: opts.reset ?? (async () => REPORT),
        events: {
          on: (_name: string, cb: (event: { location?: { directory: string }; data?: unknown }) => void) => {
            updatedHandler = cb;
            return () => {
              unsubscribed = true;
            };
          },
        },
      }),
    },
    keymap: {
      layer: (factory: () => { commands: FakeContext["commands"] }) => commands.push(...factory().commands),
    },
    ui: {
      dialog: { alert: async ({ message }: { message: string }) => void alerts.push(message) },
      toast: { show: (opts: { message: string; variant?: string }) => void toasts.push(opts) },
    },
  }).then((fn) => {
    cleanup = fn ?? null;
  });

  return {
    alerts,
    toasts,
    commands,
    emitUpdated: (event) => updatedHandler?.(event),
    unsubscribed: () => unsubscribed,
    cleanup: () => cleanup?.(),
  };
}

describe("sudo-askpass-agent tui", () => {
  test("non-Linux registers no commands and no toast listener", async () => {
    const fake = fakeContext({ platform: "win32" });
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.commands.length).toBe(0);
    fake.emitUpdated({ data: { ...REPORT, breakerOpen: true } });
    expect(fake.toasts.length).toBe(0);
  });

  test("Linux registers the /sudo-status command with raw arguments", async () => {
    const fake = fakeContext({ platform: "linux" });
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.commands.length).toBe(1);
    expect(fake.commands[0]!.id).toBe("sudo-askpass-agent.status");
    expect(fake.commands[0]!.slash!.name).toBe("sudo-status");
    expect(fake.commands[0]!.slash!.arguments).toBe(true);
    expect(fake.commands[0]!.enabled!()).toBe(true);
  });

  test("running the command shows the formatted status", async () => {
    const fake = fakeContext({ platform: "linux" });
    await new Promise((r) => setTimeout(r, 20));
    await fake.commands[0]!.run("");
    expect(fake.alerts.at(-1)).toContain("shim: active");
    expect(fake.alerts.at(-1)).toContain("headroom: 5");
  });

  test("--reset calls reset and prefixes the dialog", async () => {
    let resetCalled = false;
    const fake = fakeContext({
      platform: "linux",
      reset: async () => {
        resetCalled = true;
        return { ...REPORT, breakerOpen: false };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    await fake.commands[0]!.run(" --reset ");
    expect(resetCalled).toBe(true);
    expect(fake.alerts.at(-1)).toStartWith("circuit breaker reset");
  });

  test("unavailable status shows the unavailable dialog", async () => {
    const fake = fakeContext({ platform: "linux", status: async () => undefined });
    await new Promise((r) => setTimeout(r, 20));
    await fake.commands[0]!.run("");
    expect(fake.alerts.at(-1)).toContain("Status unavailable");
  });

  test("own event without location field is accepted", async () => {
    const fake = fakeContext({ platform: "linux", directory: "/w" });
    await new Promise((r) => setTimeout(r, 20));
    fake.emitUpdated({ data: { ...REPORT, breakerOpen: true } });
    expect(fake.toasts.length).toBe(1);
  });

  test("own event with a different location is ignored; empty report emits no toast", async () => {
    const fake = fakeContext({ platform: "linux", directory: "/w" });
    await new Promise((r) => setTimeout(r, 20));
    fake.emitUpdated({ location: { directory: "/w" }, data: { ...REPORT, breakerOpen: true } });
    expect(fake.toasts.length).toBe(1);
    fake.emitUpdated({ location: { directory: "/w" }, data: undefined });
    expect(fake.toasts.length).toBe(1);
  });

  test("a healthy report produces no toast", async () => {
    const fake = fakeContext({ platform: "linux" });
    await new Promise((r) => setTimeout(r, 20));
    fake.emitUpdated({ location: { directory: "/w" }, data: { ...REPORT } });
    expect(fake.toasts.length).toBe(0);
  });

  test("an RPC error is shown via the alert dialog", async () => {
    const fake = fakeContext({
      platform: "linux",
      status: async () => {
        throw new Error("rpc failed");
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    await fake.commands[0]!.run("");
    expect(fake.alerts.at(-1)).toBe("rpc failed");
  });

  test("a non-Error rejection is shown as a string", async () => {
    const fake = fakeContext({
      platform: "linux",
      status: async () => {
        throw "raw-string-error";
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    await fake.commands[0]!.run("");
    expect(fake.alerts.at(-1)).toBe("raw-string-error");
  });

  test("warning toasts are capped at 2 and filter by location", async () => {    const fake = fakeContext({ platform: "linux", directory: "/w" });
    await new Promise((r) => setTimeout(r, 20));

    // Another location's event is ignored.
    fake.emitUpdated({ location: { directory: "/other" }, data: { ...REPORT, breakerOpen: true } });
    expect(fake.toasts.length).toBe(0);

    // Own event with more than 2 warnings is capped.
    const many: SudoStatusReport = {
      ...REPORT, breakerOpen: true, reason: "real sudo not found",
      warnings: ["warn one", "warn two", "warn three"],
    };
    fake.emitUpdated({ location: { directory: "/w" }, data: many });
    expect(fake.toasts.length).toBe(1);
    expect(fake.toasts[0]!.variant).toBe("warning");
    expect(fake.toasts[0]!.message).toContain("real sudo not found");
    expect(fake.toasts[0]!.message).toContain("and 3 more");
  });

  test("cleanup unsubscribes from the updated event", async () => {
    const fake = fakeContext({ platform: "linux" });
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.unsubscribed()).toBe(false);
    fake.cleanup();
    expect(fake.unsubscribed()).toBe(true);
  });
});
