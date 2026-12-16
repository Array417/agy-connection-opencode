import type { Session } from "../agy/session.js";

// Only the bridge routes calls through OpenCode's permission checks.
export function permissionResponse(s: Session | undefined, p: any, log: (message: string) => void) {
  const tc = p?.toolCall ?? {};
  const ours = s?.events && !s.cancelled && !s.compacting &&
    tc.rawInput?.ServerName === s.serverName && s.toolNames.has(tc.rawInput.ToolName);
  const want = ours ? "allow_once" : "reject_once";
  const opt = p?.options?.find((o: any) => o.kind === want);
  log(`permission ${tc.title ?? tc.name}: ${want}`);
  return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
}
