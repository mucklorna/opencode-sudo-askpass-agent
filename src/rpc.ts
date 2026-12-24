import { Rpc } from "@opencode/plugin/rpc";

const emptyInput = { type: "object", additionalProperties: false } as const;

const reportSchema = {
  type: "object",
  properties: {
    shimActive: { type: "boolean" },
    reason: { type: "string" },
    breakerOpen: { type: "boolean" },
    secretSource: { enum: ["env", "empty", "fallback"] },
    fallbackHelperOk: { type: "boolean" },
    passFileOk: { type: "boolean" },
    guardOk: { type: "boolean" },
    headroom: { type: "string" },
    warnings: { type: "array", items: { type: "string" } },
  },
  required: [
    "shimActive", "reason", "breakerOpen", "secretSource", "fallbackHelperOk",
    "passFileOk", "guardOk", "headroom", "warnings",
  ],
  additionalProperties: false,
} as const;

/**
 * `sudo-askpass-agent` RPC: names-only diagnostics. There is no method carrying the
 * secret value by design — the status report exposes categories only.
 */
export const SudoAskpassAgent = Rpc.define({
  id: "sudo-askpass-agent",
  methods: {
    status: { input: emptyInput, output: reportSchema },
    reset: { input: emptyInput, output: reportSchema },
  },
  events: {
    updated: { schema: reportSchema },
  },
});
