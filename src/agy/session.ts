import type { JsonRpcPeer } from "./jsonrpc.js";
import type { McpServer } from "../tools/server.js";
import { AgyError } from "../language-model/agy-error.js";
import { createHash } from "node:crypto";
import type { TurnMetrics } from "../metrics/collector.js";

export function sessionKey(id: string, cwd: string) {
  return createHash("sha256").update(JSON.stringify([id, cwd])).digest("hex");
}

/** State file key from before sessions were shared across models; still read for old mappings. */
export function legacySessionKey(id: string, cwd: string, model: string) {
  return createHash("sha256").update(JSON.stringify([id, cwd, model])).digest("hex");
}

export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-call"; id: string; name: string; input: unknown }
  | { type: "end"; stopReason: string; usage?: any; context?: number; tools?: boolean }
  | { type: "error"; error: unknown };

/** Async queue of events for the turn that is currently running in a session. */
export class EventQueue {
  private items: TurnEvent[] = [];
  private waiter?: (e: TurnEvent) => void;
  push(e: TurnEvent) {
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(e); }
    else this.items.push(e);
  }
  next(): Promise<TurnEvent> {
    const e = this.items.shift();
    return e ? Promise.resolve(e) : new Promise((r) => (this.waiter = r));
  }
  takeToolCall() {
    const e = this.items[0];
    if (e?.type !== "tool-call") return;
    this.items.shift();
    return e;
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
  activity?: () => void;
  metrics?: TurnMetrics;
  background?: boolean;
  fingerprints?: string[];
  /** replySignature of agy's reply to the last seen user message; saved with `seen`. */
  reply?: string;
  /** Text agy has streamed in the running turn. */
  streamed?: string;
  /** Context occupancy agy last reported in the running turn (usage_update.used). */
  turnContext?: number;
  /** The running turn called a tool, so agy made more than one model call. */
  turnTools?: boolean;
  /** Armed by cancel(): kills agy if the turn hasn't ended by then. */
  cancelTimer?: NodeJS.Timeout;
  /** Set by cancel() so a pending compaction doesn't go on to send the prompt. */
  cancelled?: boolean;
  /** agy's last reported context occupancy (usage_update.used) after a normal turn. */
  contextUsed?: number;
  contextSize?: number;
  contextModel?: string;
  /** True while our own /compact turn runs; its updates are not shown or counted. */
  compacting?: boolean;
  /** Abort listeners of this turn's steps; removed when the turn ends. */
  aborts?: Map<AbortSignal, () => void>;
  /** One-off session (OpenCode "generate"): never saved to the state file. */
  ephemeral?: boolean;
}

/** What OpenCode wants the session to look like for this turn. */
export interface SessionConfig {
  legacyKey: string;
  tools: { name: string }[];
  system: string;
  cwd: string;
  sig: string;
}

export type ResumeState = Pick<Session, "acpId" | "contextUsed" | "contextSize" | "contextModel" | "fingerprints" | "reply"> & { seen?: string[] };

export async function openSession(
  acp: JsonRpcPeer, mcp: McpServer, key: string, cfg: SessionConfig,
  known: ResumeState | undefined,
  log: (message: string) => void,
  metrics?: TurnMetrics,
): Promise<Session> {
  const { registration, params } = mcp.register(key, cfg);
  const toolNames = new Set(cfg.tools.map(t => t.name));
  const base = { key, ...registration, toolNames, cwd: cfg.cwd, sig: cfg.sig, held: new Map() };
  if (known) {
    let resumed = false;
    const started = performance.now();
    try {
      await acp.request("session/resume", { sessionId: known.acpId, ...params });
      resumed = true;
    } catch (e: any) {
      if (e instanceof AgyError && e.code !== "SESSION_FAILED") throw e;
      log("resume failed; starting new session");
    }
    if (resumed) {
      const elapsed = performance.now() - started;
      if (metrics) metrics.resumeMs = elapsed;
      log(`session ${key} resumed acp in ${elapsed.toFixed(2)}ms`);
      const { acpId, seen, contextUsed, contextSize } = known;
      return { ...base, acpId, seen: seen ?? [], contextUsed, contextSize, contextModel: known.contextModel, fingerprints: known.fingerprints, reply: known.reply };
    }
  }
  const res = await acp.request("session/new", params);
  log(`session ${key} -> new acp`);
  return { ...base, acpId: res.sessionId, seen: [] };
}
