import type { JsonRpcPeer } from "./jsonrpc.js";
import type { McpServer } from "../tools/server.js";

export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-call"; id: string; name: string; input: unknown }
  | { type: "end"; stopReason: string; usage?: any }
  | { type: "error"; error: unknown };

/** Async queue of events for the turn that is currently running in a session. */
export class EventQueue {
  private items: TurnEvent[] = [];
  private waiter?: (e: TurnEvent) => void;
  push(e: TurnEvent) {
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(e); }
    else this.items.push(e);
  }
  /** Put an event back at the front (it was read too early). */
  unshift(e: TurnEvent) {
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(e); }
    else this.items.unshift(e);
  }
  next(): Promise<TurnEvent> {
    const e = this.items.shift();
    return e ? Promise.resolve(e) : new Promise((r) => (this.waiter = r));
  }
  /** Non-blocking: next event if one arrives within ms, else undefined. */
  async nextWithin(ms: number): Promise<TurnEvent | undefined> {
    const e = this.items.shift();
    if (e) return e;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiter = undefined; resolve(undefined); }, ms);
      this.waiter = (ev) => { clearTimeout(t); resolve(ev); };
    });
  }
}

interface Registration {
  serverName: string;
  socketToken: string;
}

export interface Session extends Registration {
  key: string;
  acpId: string;
  toolNames: Set<string>;
  cwd: string;
  model?: string;
  thought?: string;
  /** Hash of the tools + system prompt the ACP session was configured with. */
  sig: string;
  /** Local user-message hashes for detecting edits, including turns skipped by agy. */
  seen: string[];
  /** Present while an ACP prompt is running. */
  events?: EventQueue;
  /** MCP calls handed to OpenCode, waiting for tool results. */
  held: Map<string, { name: string; resolve: (r: unknown) => void }>;
  idleTimer?: NodeJS.Timeout;
  /** Armed by cancel(): kills agy if the turn hasn't ended by then. */
  cancelTimer?: NodeJS.Timeout;
  /** Set by cancel() so a pending compaction doesn't go on to send the prompt. */
  cancelled?: boolean;
  /** agy's last reported context occupancy (usage_update.used) after a normal turn. */
  contextUsed?: number;
  contextSize?: number;
  /** True while our own /compact turn runs; its updates are not shown or counted. */
  compacting?: boolean;
  /** Abort listeners of this turn's steps; removed when the turn ends. */
  aborts?: Map<AbortSignal, () => void>;
}

/** What OpenCode wants the session to look like for this turn. */
export interface SessionConfig {
  legacyKey: string;
  tools: { name: string }[];
  system: string;
  cwd: string;
  sig: string;
}

export type ResumeState = Pick<Session, "acpId" | "contextUsed" | "contextSize"> & { seen?: string[] };

export async function openSession(
  acp: JsonRpcPeer, mcp: McpServer, key: string, cfg: SessionConfig,
  known: ResumeState | undefined,
  log: (message: string) => void,
): Promise<Session> {
  const { registration, params } = mcp.register(key, cfg);
  const toolNames = new Set(cfg.tools.map(t => t.name));
  const base = { key, ...registration, toolNames, cwd: cfg.cwd, sig: cfg.sig, held: new Map() };
  if (known) {
    let resumed = false;
    try {
      await acp.request("session/resume", { sessionId: known.acpId, ...params });
      resumed = true;
    } catch (e: any) {
      log(`resume ${known.acpId} failed (${e?.message}); starting new session`);
    }
    if (resumed) {
      log(`session ${key} resumed acp ${known.acpId}`);
      const { acpId, seen, contextUsed, contextSize } = known;
      return { ...base, acpId, seen: seen ?? [], contextUsed, contextSize };
    }
  }
  const res = await acp.request("session/new", params);
  log(`session ${key} -> new acp ${res.sessionId} (cwd ${cfg.cwd})`);
  return { ...base, acpId: res.sessionId, seen: [] };
}
