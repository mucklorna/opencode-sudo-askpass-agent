import { Plugin } from "@opencode/plugin/tui";
import { SudoAskpassAgent } from "./rpc.ts";
import { formatSudoStatus, type SudoStatusReport } from "./core.ts";

const MAX_TOAST_WARNINGS = 2;

function describeError(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(err);
}

function warningLines(report: SudoStatusReport): string[] {
  const lines: string[] = [];
  if (report.reason !== "") lines.push(`shim inactive: ${report.reason}`);
  if (report.breakerOpen) lines.push("circuit breaker open; run /sudo-status --reset");
  for (const w of report.warnings) lines.push(w);
  return lines;
}

/**
 * TUI part: the `/sudo-status` slash command (names-only dialog) and warning toasts
 * pushed from the server part's `updated` event. The sudo shim is Linux-only; on other
 * platforms (e.g. Windows) the part is a complete no-op.
 */
export function defineSudoAskpassAgentTui(deps: { platform?: string } = {}) {
  return Plugin.define({
    id: "sudo-askpass-agent.tui",
    async setup(context) {
      if ((deps.platform ?? process.platform) !== "linux") return;

      const client = context.client.rpc(SudoAskpassAgent);
      const location = context.location?.directory;

      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "sudo-askpass-agent.status",
            title: "Sudo askpass: show status",
            group: "Sudo",
            palette: true,
            slash: { name: "sudo-status", aliases: ["sudostatus"], arguments: true },
            enabled: () => true,
            run: async (input) => {
              const arg = (input ?? "").trim();
              try {
                const raw = arg === "--reset" ? await client.reset({}) : await client.status({});
                const report = raw as unknown as SudoStatusReport | undefined;
                if (!report) {
                  await context.ui.dialog.alert({
                    title: "Sudo askpass",
                    message: "Status unavailable: the sudo-askpass-agent server part is not active.",
                  });
                  return;
                }
                await context.ui.dialog.alert({
                  title: "Sudo askpass",
                  message: arg === "--reset" ? `circuit breaker reset\n\n${formatSudoStatus(report)}` : formatSudoStatus(report),
                });
              } catch (err) {
                await context.ui.dialog.alert({ title: "Sudo askpass", message: describeError(err) });
              }
            },
          },
        ],
      }));

      const unsubscribe = client.events.on("updated", (event) => {
        if (location && event.location?.directory && event.location.directory !== location) return;
        const report = event.data as unknown as SudoStatusReport | undefined;
        if (!report) return;
        const all = warningLines(report);
        if (all.length === 0) return;
        const lines = all.slice(0, MAX_TOAST_WARNINGS);
        const more = all.length - lines.length;
        context.ui.toast.show({
          title: "Sudo askpass",
          message: more > 0 ? `${lines.join("; ")}; and ${more} more` : lines.join("; "),
          variant: "warning",
        });
      });

      return () => unsubscribe();
    },
  });
}

/** Defaults for OpenCode's loader; tests inject deps through `defineSudoAskpassAgentTui`. */
export default defineSudoAskpassAgentTui();
