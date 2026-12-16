// Owns the long-running `agy acp` process, the unix socket the MCP shim talks
// to, and one persistent ACP session per OpenCode session and directory.
import type { ChildProcess } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcPeer } from "./jsonrpc.js";
import { DEFAULT_APP_DATA_DIR, killGroup, spawnAgy } from "./process.js";
import { EventQueue, openSession, type Session, type SessionConfig } from "./session.js";
import { SessionStore } from "./store.js";
import { plan, type Msg } from "../context/history.js";
import { McpServer } from "../tools/server.js";
import { permissionResponse } from "../tools/permissions.js";

export interface AgyOptions {
  agyPath?: string;
  /** Node binary used to run the MCP shim (default: `node` on PATH). */
  nodePath?: string;
  agent?: string;
  cwd?: string;
  /**
   * agy's data directory, relative to ~/.gemini (default "antigravity-opencode-bridge").
   * Keeps the bridge's conversations, artifacts and any memory/knowledge agy keeps
   * apart from your own agy use, in both directions. Sign-in is shared (keyring).
   * `false` uses agy's default directory (~/.gemini/antigravity-cli).
   */
  appDataDir?: string | false;
  /** Close an ACP session after this long without a turn (default 30 min). It is resumed on next use. */
  idleMs?: number;
  /** JSON file mapping OpenCode session ids to agy session ids, so sessions survive restarts. */
  stateFile?: string;
  /**
   * Run agy's own /compact before a turn when its last reported context
   * occupancy reaches this limit (default 400_000) or 80% of the reported window.
   * 0 turns it off.
   */
  compactAt?: number;
  /** After a cancel, stop the agy process if the turn hasn't ended within this many ms (default 10_000). */
  cancelGraceMs?: number;
  log?: (m: string) => void;
}

const DEFAULT_COMPACT_AT = 400_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
const COMPACT_PROMPT = [{ type: "text", text: "/compact" }];

export class AgyHost {
  private proc?: ChildProcess;
  private acp?: JsonRpcPeer;
  private ready?: Promise<void>;
  readonly sessions = new Map<string, Session>();
  private byAcpId = new Map<string, Session>();
  private turns = new Map<string, Promise<void>>();
  private windows = new Map<string, number>();
  private store: SessionStore;
  private mcp: McpServer;

  constructor(private opts: AgyOptions) {
    this.store = new SessionStore(opts.stateFile, this.log);
    this.mcp = new McpServer(this.sessions, opts.nodePath, this.log);
  }

  log = (m: string) => { this.opts.log?.(m); };

  /** Hold the slot until ACP finishes, including time spent waiting for OpenCode tools. */
  async acquire(key: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const previous = this.turns.get(key);
    let unlock!: () => void;
    const slot = new Promise<void>(resolve => { unlock = resolve; });
    this.turns.set(key, slot);
    const release = () => {
      if (this.turns.get(key) === slot) this.turns.delete(key);
      unlock();
    };
    if (previous && signal) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          // Later waiters must still wait for the active turn.
          previous.then(release);
          reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        previous.then(() => { signal.removeEventListener("abort", abort); resolve(); });
      });
    } else await previous;
    return release;
  }

  start(): Promise<void> {
    this.ready ??= this.boot().catch((e) => { this.ready = undefined; throw e; });
    return this.ready;
  }

  private async boot() {
    await this.mcp.start();

    const args = ["acp", "--process-per-session", "--disable-telemetry"];
    const dataDir = this.opts.appDataDir ?? DEFAULT_APP_DATA_DIR;
    if (dataDir) args.push("--app-data-dir", dataDir);
    if (this.opts.agent) args.push("--agent", this.opts.agent);
    // Own process group, so agy and the helpers it starts can be stopped together.
    const proc = spawnAgy(this.opts.agyPath, args);
    this.proc = proc;
    proc.stderr!.on("data", (d) => this.log(`[agy] ${String(d).trimEnd()}`));
    proc.on("exit", (code, signal) => this.processGone(proc, `agy acp exited (${code ?? signal})`));
    this.acp = new JsonRpcPeer(proc.stdout!, proc.stdin!, (m) => this.log(m));
    // stdout closes before "exit" fires: forget the process right away so the
    // next turn starts a new one instead of writing to a dead connection.
    this.acp.onClose = () => this.processGone(proc, "agy acp connection closed");
    this.acp.onNotification("session/update", (p) => this.onUpdate(p));
    this.acp.onRequest("session/request_permission", (p) => permissionResponse(this.byAcpId.get(p?.sessionId), p, this.log));

    const init = await this.acp.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    if (init?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) {
      this.stopProcess();
      throw new Error("antigravity: agy acp does not advertise systemPrompt.append support");
    }
  }

  /**
   * Returns the live session for an OpenCode session, making sure it uses
   * `cfg`'s tools and system prompt. Order of preference:
   *  - live session with the same config: reuse;
   *  - live session with another config (agent switch): close + resume with new config;
   *  - known from the state file (restart / idle close): resume;
   *  - otherwise: new session.
   * Resume never replays history; agy keeps its own transcript.
   * Check history before resuming so an edit doesn't restore a session just to discard it.
   * A new session starts with `seen = []`.
   */
  async ensureSession(key: string, cfg: SessionConfig, prior: Msg[]) {
    await this.start();
    const live = this.sessions.get(key);
    const known = live ?? this.store.lookup(key, cfg.legacyKey);
    const history = plan(prior, known?.seen ?? []);
    const forceNew = history.kind === "restart";
    if (live && live.sig === cfg.sig && !forceNew) {
      clearTimeout(live.idleTimer);
      return { session: live, history };
    }

    if (live) await this.close(live, forceNew ? "history diverged" : "config changed");
    const s = await openSession(this.acp!, this.mcp, key, cfg, forceNew ? undefined : known, this.log);
    this.store.setSeen(s, s.seen);
    this.sessions.set(key, s);
    this.byAcpId.set(s.acpId, s);
    // A failed resume falls back to a blank session that needs the prior messages.
    const fallback = known && !forceNew && s.acpId !== known.acpId;
    return { session: s, history: fallback ? plan(prior, []) : history };
  }

  /** Closes the ACP session (frees agy + the MCP shim). It stays resumable. */
  async close(s: Session, why: string) {
    clearTimeout(s.idleTimer);
    if (s.events) this.cancel(s);
    this.sessions.delete(s.key);
    this.byAcpId.delete(s.acpId);
    this.log(`close acp ${s.acpId} (${why})`);
    await this.acp?.request("session/close", { sessionId: s.acpId }).catch((e) => this.log(`close failed: ${e?.message}`));
  }

  /** Only arm idle close after the whole turn finishes. */
  touch(s: Session) {
    if (this.sessions.get(s.key) !== s) return;
    clearTimeout(s.idleTimer);
    const ms = this.opts.idleMs ?? 30 * 60_000;
    s.idleTimer = setTimeout(() => {
      // Don't close while OpenCode is running our tools or a turn is streaming.
      if (this.turns.has(s.key) || s.events) return this.touch(s);
      void this.close(s, "idle");
    }, ms);
    s.idleTimer.unref();
  }

  async setModel(s: Session, model: string, thought?: string) {
    const configure = async (configId: string, value: string) => {
      const result = await this.acp!.request("session/set_config_option", { sessionId: s.acpId, configId, value });
      const actual = result?.configOptions?.find((c: any) => c.id === configId)?.currentValue;
      if (actual != null && actual !== value) throw new Error(`agy selected ${configId} ${actual} instead of ${value}`);
    };
    if (s.model !== model) {
      // A failed RPC may have changed the worker. Re-select explicitly on the next turn.
      s.model = s.thought = undefined;
      await configure("model", model);
      s.model = model;
      s.contextSize = this.windows.get(model) ?? s.contextSize;
    }
    if (thought && thought !== s.thought) {
      s.thought = undefined;
      await configure("thought_level", thought);
      s.thought = thought;
    }
    this.log(`session ${s.key}: model ${model}, effort ${s.thought ?? "(agy current)"}`);
  }

  /**
   * Starts an ACP prompt; events stream into the returned queue until an "end"
   * or "error" event. Runs agy's /compact first when the session is over
   * `compactAt` (shown as a short reasoning block).
   */
  prompt(s: Session, blocks: unknown[], seen: string[], release: () => void) {
    clearTimeout(s.idleTimer);
    clearTimeout(s.cancelTimer);
    s.cancelled = false;
    const q = new EventQueue();
    s.events = q;
    (async () => {
      await this.compactIfNeeded(s, q);
      if (s.cancelled) return { stopReason: "cancelled" };
      const result = await this.acp!.request("session/prompt", { sessionId: s.acpId, prompt: blocks });
      if (!s.cancelled && result?.stopReason !== "cancelled") this.store.setSeen(s, seen);
      return result;
    })()
      .finally(() => {
        s.events = undefined;
        for (const unwatch of s.aborts?.values() ?? []) unwatch();
        s.aborts?.clear();
        clearTimeout(s.cancelTimer);
        this.touch(s);
        release();
      })
      .then(r => q.push({ type: "end", stopReason: r?.stopReason ?? "end_turn", usage: r?.usage }))
      .catch(error => q.push({ type: "error", error }));
    return q;
  }

  /**
   * Cancels the turn when the abort signal of any of its steps fires, including
   * while OpenCode runs a tool between steps. Listeners go away when the turn ends.
   */
  watchAbort(s: Session, q: EventQueue, signal?: AbortSignal) {
    if (!signal || s.events !== q || s.aborts?.has(signal)) return;
    const cancel = () => { if (s.events === q) this.cancel(s); };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    (s.aborts ??= new Map()).set(signal, () => signal.removeEventListener("abort", cancel));
  }

  private async compactIfNeeded(s: Session, q: EventQueue) {
    const limit = this.opts.compactAt ?? DEFAULT_COMPACT_AT;
    const at = s.contextSize ? Math.min(limit, Math.ceil(s.contextSize * 0.8)) : limit;
    const before = s.contextUsed;
    if (!at || before === undefined || before < at) return;
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    q.push({ type: "reasoning", delta: `Compacting agy's context: ${k(before)} tokens ≥ compactAt ${k(at)}…` });
    const started = Date.now();
    s.compacting = true;
    try {
      const r = await this.acp!.request("session/prompt", { sessionId: s.acpId, prompt: COMPACT_PROMPT });
      const ok = r?.stopReason === "end_turn";
      if (ok) s.contextUsed = undefined; // unknown until the next normal turn reports it
      this.log(`session ${s.key}: compaction at ${before} tokens -> ${r?.stopReason} in ${Date.now() - started}ms`);
      q.push({ type: "reasoning", delta: ok ? ` done in ${((Date.now() - started) / 1000).toFixed(1)}s.` : ` did not complete (${r?.stopReason}); continuing.` });
    } catch (e: any) {
      this.log(`session ${s.key}: compaction failed: ${e?.message}`);
      q.push({ type: "reasoning", delta: ` failed (${e?.message}); continuing.` });
    } finally {
      s.compacting = false;
    }
  }

  /**
   * Cancels the running turn. If agy hasn't ended it within cancelGraceMs, the
   * agy process is stopped; sessions are resumed by the next process.
   */
  cancel(s: Session) {
    for (const h of s.held.values()) h.resolve({ content: [{ type: "text", text: "Cancelled by user." }], isError: true });
    s.held.clear();
    s.cancelled = true;
    this.acp?.notify("session/cancel", { sessionId: s.acpId });
    const q = s.events;
    if (!q || s.cancelTimer) return;
    s.cancelTimer = setTimeout(() => {
      s.cancelTimer = undefined;
      if (s.events !== q) return; // the turn ended
      this.log(`session ${s.key}: turn did not stop ${this.opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS}ms after cancel; stopping agy`);
      this.stopProcess();
    }, this.opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
    s.cancelTimer.unref();
  }

  /** Forget a dead agy process (once). Sessions stay in the state file and are resumed by the next one. */
  private processGone(proc: ChildProcess, why: string) {
    if (this.proc !== proc) return;
    this.log(why);
    for (const s of this.sessions.values()) {
      clearTimeout(s.cancelTimer);
      clearTimeout(s.idleTimer);
      for (const h of s.held.values()) h.resolve({ content: [{ type: "text", text: why }], isError: true });
      s.events?.push({ type: "error", error: new Error(why) });
    }
    this.sessions.clear(); this.byAcpId.clear();
    this.proc = undefined;
    this.acp = undefined;
    this.ready = undefined;
  }

  /** SIGTERM agy's process group, SIGKILL if it is still there 3s later. */
  private stopProcess() {
    const proc = this.proc;
    if (!proc?.pid) return;
    const pid = proc.pid;
    killGroup(pid, "SIGTERM");
    setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) killGroup(pid, "SIGKILL"); }, 3000).unref();
  }

  /** Stops agy and the MCP socket (plugin unload). The host can start again later. */
  async shutdown() {
    const proc = this.proc;
    for (const s of this.sessions.values()) { clearTimeout(s.idleTimer); clearTimeout(s.cancelTimer); }
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((r) => proc.once("exit", r));
      proc.stdin?.end();
      killGroup(proc.pid, "SIGTERM");
      const timer = setTimeout(() => killGroup(proc.pid!, "SIGKILL"), 3000);
      await exited;
      clearTimeout(timer);
    }
    await this.mcp.shutdown();
  }

  private onUpdate(p: any) {
    const s = this.byAcpId.get(p?.sessionId);
    const u = p?.update;
    if (!s || !u) return;
    if (s.compacting) return; // our own /compact turn: not shown, its usage isn't occupancy
    if (u.sessionUpdate === "usage_update") {
      if (Number.isFinite(u.used) && u.used >= 0) s.contextUsed = u.used;
      if (Number.isFinite(u.size) && u.size > 0) {
        s.contextSize = u.size;
        if (s.model) this.windows.set(s.model, u.size);
      }
    }
    if (!s.events) return;
    const text = u.content?.type === "text" ? u.content.text : undefined;
    if (u.sessionUpdate === "agent_message_chunk" && text) s.events.push({ type: "text", delta: text });
    else if (u.sessionUpdate === "agent_thought_chunk" && text) s.events.push({ type: "reasoning", delta: text });
    else if (u.sessionUpdate === "tool_call") this.log(`agy tool_call ${u.name ?? ""} ${u.title ?? ""}`);
    if (u.name === "generate_image" && u.sessionUpdate === "tool_call_update" && u.status === "completed") {
      const image = this.generatedImage(s.acpId, u.rawInput?.ImageName);
      s.events.push({ type: "reasoning", delta: `\nagy generated an image: ${image ?? "(saved in agy's data folder)"}\n` });
    }
  }

  /**
   * agy saves generated images as brain/<session>/<ImageName>_<ms>.<ext> in its
   * data directory, and ACP reports no path. Copying it into the project is left
   * to OpenCode's own tools, so the write goes through OpenCode's permissions.
   */
  private generatedImage(acpId: string, name: unknown): string | undefined {
    if (typeof name !== "string" || !/^[\w.-]+$/.test(name)) return undefined;
    const dataDir = this.opts.appDataDir ?? DEFAULT_APP_DATA_DIR;
    const dir = join(homedir(), ".gemini", dataDir || "antigravity-cli", "brain", acpId);
    try {
      return readdirSync(dir)
        .filter((f) => f.startsWith(`${name}_`) && /\.(png|jpe?g|webp)$/i.test(f))
        .map((f) => join(dir, f))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    } catch { return undefined; }
  }
}
