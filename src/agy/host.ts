// Owns the long-running `agy acp` process, the unix socket the MCP shim talks
// to, and one persistent ACP session per OpenCode session and directory.
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcPeer } from "./jsonrpc.js";
import { DEFAULT_APP_DATA_DIR, killGroup, spawnAgy } from "./process.js";
import { EventQueue, openSession, sessionKey, type Session, type SessionConfig } from "./session.js";
import { SessionStore } from "./store.js";
import { checkpoint, checkpointFiles, decide, plan, type Msg } from "../context/history.js";
import { fingerprints, replySignature } from "../context/fingerprint.js";
import { AgyError, spawnError } from "../language-model/agy-error.js";
import { fileBlock, userBlocks } from "../language-model/messages.js";
import { TurnMetrics } from "../metrics/collector.js";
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
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  streamTimeoutMs?: number;
  metricsFile?: string;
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
  readonly windows = new Map<string, number>();
  readonly windowListeners = new Set<() => void>();
  private turnDirectories = new Map<string, string>();
  private removed = new Set<string>();
  private store: SessionStore;
  private mcp: McpServer;

  constructor(private opts: AgyOptions) {
    this.store = new SessionStore(opts.stateFile, this.log);
    this.mcp = new McpServer(this.sessions, opts.nodePath, this.log);
  }

  log = (m: string) => {
    try { this.opts.log?.(m); }
    catch {
      this.opts.log = undefined;
      console.warn("antigravity: debug logging disabled; check logger or use a writable private file (0600)");
    }
  };

  metrics() { return this.opts.metricsFile ? new TurnMetrics(this.opts.metricsFile) : undefined; }
  get busy() { return this.turns.size > 0; }

  async idle(id: string, background: boolean, child: boolean) {
    for (const s of this.sessions.values()) {
      if (s.key !== sessionKey(id, s.cwd)) continue;
      s.background = background;
      if (background || s.events || this.turns.has(s.key)) continue;
      if (child) await this.close(s, "subagent finished");
      else this.touch(s);
    }
  }

  async remove(id: string) {
    for (const [key, cwd] of this.turnDirectories) {
      if (key === sessionKey(id, cwd)) this.removed.add(key);
    }
    const closing = [...this.sessions.values()].filter(s => s.key === sessionKey(id, s.cwd))
      .map(s => this.close(s, "deleted"));
    this.store.remove(id);
    await Promise.all(closing);
  }

  /** Hold the slot until ACP finishes, including time spent waiting for OpenCode tools. */
  async acquire(key: string, cwd: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const previous = this.turns.get(key);
    let unlock!: () => void;
    const slot = new Promise<void>(resolve => { unlock = resolve; });
    this.turns.set(key, slot);
    this.turnDirectories.set(key, cwd);
    const release = () => {
      if (this.turns.get(key) === slot) {
        this.turns.delete(key);
        this.turnDirectories.delete(key);
        this.removed.delete(key);
      }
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
    proc.stderr!.resume();
    proc.on("exit", (code, signal) => this.processGone(proc, `agy acp exited (${code ?? signal})`));
    const peer = new JsonRpcPeer(proc.stdout!, proc.stdin!, this.log, this.opts.requestTimeoutMs ?? 60_000);
    this.acp = peer;
    proc.once("error", e => peer.close(spawnError(e)));
    // stdout closes before "exit" fires: forget the process right away so the
    // next turn starts a new one instead of writing to a dead connection.
    this.acp.onClose = () => this.processGone(proc, "agy acp connection closed");
    this.acp.onNotification("session/update", (p) => this.onUpdate(p));
    this.acp.onRequest("session/request_permission", (p) => {
      const session = this.byAcpId.get(p?.sessionId);
      session?.activity?.();
      return permissionResponse(session, p, this.log);
    });

    const init = await peer.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, this.opts.startupTimeoutMs ?? 30_000).catch(error => {
      if (this.proc === proc) this.stopProcess();
      peer.close();
      throw error;
    });
    if (init?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) {
      this.stopProcess();
      peer.close();
      throw new AgyError("CLI_INCOMPATIBLE", "agy acp does not advertise systemPrompt.append support; update agy.");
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
  async ensureSession(key: string, cfg: SessionConfig, prior: Msg[], metrics?: TurnMetrics) {
    const cold = !this.ready;
    await this.start();
    if (this.removed.has(key)) throw new AgyError("SESSION_FAILED", "Session deleted");
    const live = this.sessions.get(key);
    const known = live ?? this.store.lookup(key, cfg.legacyKey);
    const groups = fingerprints(prior);
    const history = decide(known, prior, groups);
    const forceNew = history.kind === "restart";
    if (live && live.sig === cfg.sig && !forceNew) {
      clearTimeout(live.idleTimer);
      if (metrics) metrics.mode = "warm";
      return { session: live, history, groups };
    }

    if (live) await this.close(live, forceNew ? "history diverged" : "config changed");
    const s = await openSession(this.acp!, this.mcp, key, cfg, forceNew ? undefined : known, this.log, metrics);
    if (this.removed.has(key)) {
      await this.close(s, "deleted during setup");
      throw new AgyError("SESSION_FAILED", "Session deleted");
    }
    if (metrics) metrics.mode = metrics.resumeMs != null ? "resume" : cold ? "cold" : "new";
    try {
      this.store.setSeen(s, s.seen, cfg.legacyKey);
    } catch (error) {
      await this.close(s, "state write failed");
      throw error;
    }
    this.sessions.set(key, s);
    this.byAcpId.set(s.acpId, s);
    // A failed resume falls back to a blank session that needs the prior messages.
    const fallback = known && !forceNew && s.acpId !== known.acpId;
    return { session: s, history: fallback ? plan(prior, []) : history, groups };
  }

  /**
   * A side request that is not part of the conversation (OpenCode "generate"):
   * a new ACP session with no tools, not saved, closed when its turn ends.
   * It never touches the main session, so that session needs no rebuild.
   * Not an agent turn, so it writes no passive metrics.
   */
  async oneShot(cwd: string, system: string, model: string, thought: string | undefined, blocks: unknown[]) {
    await this.start();
    const meta = system ? { _meta: { antigravity: { systemPrompt: { append: system } } } } : {};
    const { sessionId } = await this.acp!.request("session/new", { cwd, mcpServers: [], ...meta });
    return this.sideTurn("one-shot", sessionId, cwd, model, thought, blocks);
  }

  /**
   * A "generate" request answered in a fork of the main session, which has agy's
   * full native context and keeps the main session's system prompt. The fork is
   * a side session like oneShot()'s. Returns undefined, for oneShot(), when the
   * main session is unknown, deleted, busy (waiting could deadlock: code mode's
   * llm() may come from a tool of the running turn), its history diverged, or
   * session/fork fails. The main session is held only while agy copies it.
   */
  async fork(key: string, legacyKey: string, cwd: string, prior: Msg[], last: Msg, model: string, thought?: string) {
    await this.start();
    // No await between these checks and acquire() claiming the slot.
    const source = this.forkSource(key, legacyKey, prior);
    if (typeof source === "string") {
      this.log(`generate: one-shot (${source})`);
      return undefined;
    }
    const release = await this.acquire(key, cwd);
    let sessionId: string;
    try {
      ({ sessionId } = await this.acp!.request("session/fork", { sessionId: source.acpId, cwd, mcpServers: [] }));
    } catch (error: any) {
      this.log(`generate: one-shot (fork failed: ${error?.message ?? error})`);
      return undefined;
    } finally {
      release();
    }
    const { history } = source;
    this.log(`generate: forked from ${key} (${history.kind})`);
    const blocks = userBlocks(last);
    if (history.kind === "catch-up" && history.missed.length) {
      blocks.unshift({ type: "text", text: checkpoint(history.missed) }, ...checkpointFiles(history.missed).map(fileBlock));
    }
    return this.sideTurn("fork", sessionId, cwd, model, thought, blocks);
  }

  /** The main session to fork and its plan, or why not to fork. Synchronous. */
  private forkSource(key: string, legacyKey: string, prior: Msg[]) {
    if (this.removed.has(key)) return "deleted";
    const live = this.sessions.get(key);
    if (this.turns.has(key) || live?.events) return "main session busy";
    let known;
    try { known = live ?? this.store.lookup(key, legacyKey); } catch { return "state file unreadable"; }
    if (!known) return "no main session";
    const history = decide(known, prior);
    if (history.kind === "restart") return "history diverged";
    return { acpId: known.acpId, history };
  }

  /** Runs one turn in an unsaved side session, then closes it. */
  private async sideTurn(kind: string, sessionId: string, cwd: string, model: string, thought: string | undefined, blocks: unknown[]) {
    const s: Session = {
      key: `${kind}:${sessionId}`, acpId: sessionId, serverName: "", socketToken: randomBytes(32).toString("hex"),
      toolNames: new Set(), cwd, sig: "", seen: [], held: new Map(), ephemeral: true,
    };
    this.sessions.set(s.key, s);
    this.byAcpId.set(s.acpId, s);
    this.log(`session ${s.key}: new acp`);
    const done = () => void this.close(s, `${kind} finished`);
    try {
      await this.setModel(s, model, thought);
      return { session: s, events: this.prompt(s, blocks, [], [], done) };
    } catch (error) {
      done();
      throw error;
    }
  }

  /** Closes the ACP session (frees agy + the MCP shim). It stays resumable. */
  async close(s: Session, why: string) {
    clearTimeout(s.idleTimer);
    if (s.events) this.cancel(s);
    this.sessions.delete(s.key);
    this.byAcpId.delete(s.acpId);
    this.log(`close acp (${why})`);
    await this.acp?.request("session/close", { sessionId: s.acpId }).catch(() => this.log("close failed"));
  }

  /** Only arm idle close after the whole turn finishes. */
  touch(s: Session) {
    if (this.sessions.get(s.key) !== s) return;
    clearTimeout(s.idleTimer);
    const ms = this.opts.idleMs ?? 30 * 60_000;
    s.idleTimer = setTimeout(() => {
      // Don't close while OpenCode is running our tools or a turn is streaming.
      if (this.turns.has(s.key) || s.events || s.background) return this.touch(s);
      void this.close(s, "idle");
    }, ms);
    s.idleTimer.unref();
  }

  async setModel(s: Session, model: string, thought?: string) {
    const configure = async (configId: string, value: string) => {
      const result = await this.acp!.request("session/set_config_option", { sessionId: s.acpId, configId, value });
      const actual = result?.configOptions?.find((c: any) => c.id === configId)?.currentValue;
      if (actual != null && actual !== value) throw new AgyError("MODEL_UNAVAILABLE", `agy selected ${configId} ${actual} instead of ${value}`);
    };
    if (s.model !== model) {
      // A failed RPC may have changed the worker. Re-select explicitly on the next turn.
      s.model = s.thought = undefined;
      await configure("model", model);
      s.model = model;
      if (s.contextModel !== model) s.contextSize = this.windows.get(model);
      s.contextModel = model;
    }
    if (thought && thought !== s.thought) {
      s.thought = undefined;
      await configure("thought_level", thought);
      s.thought = thought;
    }
    this.log(`session ${s.key}: model configured`);
  }

  /**
   * Starts an ACP prompt; events stream into the returned queue until an "end"
   * or "error" event. Runs agy's /compact first when the session is over
   * `compactAt` (shown as a short reasoning block).
   */
  prompt(s: Session, blocks: unknown[], seen: string[], groups: string[], release: () => void, metrics?: TurnMetrics) {
    if (this.sessions.get(s.key) !== s) throw new AgyError("SESSION_FAILED", "Session closed during setup");
    clearTimeout(s.idleTimer);
    clearTimeout(s.cancelTimer);
    s.cancelled = false;
    const q = new EventQueue();
    s.events = q;
    s.metrics = metrics;
    s.streamed = "";
    s.turnContext = undefined;
    s.turnTools = false;
    metrics?.ready();
    const limit = this.opts.streamTimeoutMs ?? 300_000;
    let timer: NodeJS.Timeout | undefined;
    let timeout: AgyError | undefined;
    s.activity = () => {
      clearTimeout(timer);
      if (!limit || s.held.size || s.cancelled) return;
      timer = setTimeout(() => {
        timeout = new AgyError("TIMEOUT", `No ACP activity for ${limit}ms`);
        q.push({ type: "error", error: timeout });
        this.cancel(s);
      }, limit);
    };
    s.activity();
    (async () => {
      await this.compactIfNeeded(s, q);
      if (s.cancelled) return { stopReason: "cancelled" };
      const result = await this.acp!.request("session/prompt", { sessionId: s.acpId, prompt: blocks });
      if (!s.ephemeral && !s.cancelled && result?.stopReason !== "cancelled") {
        s.fingerprints = groups;
        s.reply = replySignature(s.streamed ?? "");
        this.store.setSeen(s, seen);
      }
      return result;
    })()
      .then(result => {
        metrics?.finish(timeout ? "error" : s.cancelled || result?.stopReason === "cancelled" ? "cancelled" : "ok", result?.usage);
        return result;
      })
      .finally(() => {
        clearTimeout(timer);
        s.activity = undefined;
        s.metrics = undefined;
        s.streamed = undefined;
        s.events = undefined;
        for (const unwatch of s.aborts?.values() ?? []) unwatch();
        s.aborts?.clear();
        clearTimeout(s.cancelTimer);
        this.touch(s);
        release();
      })
      .then(r => q.push({ type: "end", stopReason: r?.stopReason ?? "end_turn", usage: r?.usage, context: s.turnContext, tools: s.turnTools }))
      .catch(error => {
        metrics?.finish(s.cancelled && !timeout ? "cancelled" : "error");
        q.push({ type: "error", error });
      });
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
      this.log(`session ${s.key}: compaction at ${before} tokens -> ${ok ? "done" : "incomplete"} in ${Date.now() - started}ms`);
      q.push({ type: "reasoning", delta: ok ? ` done in ${((Date.now() - started) / 1000).toFixed(1)}s.` : ` did not complete (${r?.stopReason}); continuing.` });
    } catch (e: any) {
      this.log(`session ${s.key}: compaction failed`);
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
    s.activity?.();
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
      s.events?.push({ type: "error", error: new AgyError("ACP_DISCONNECTED", why) });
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
    s.activity?.();
    if (s.compacting) return; // our own /compact turn: not shown, its usage isn't occupancy
    if (u.sessionUpdate === "usage_update") {
      if (Number.isFinite(u.used) && u.used >= 0) {
        s.contextUsed = u.used;
        if (s.events) s.turnContext = u.used;
      }
      if (Number.isSafeInteger(u.size) && u.size > 0) {
        s.contextSize = u.size;
        if (s.model && this.windows.get(s.model) !== u.size) {
          this.windows.set(s.model, u.size);
          for (const notify of this.windowListeners) notify();
        }
      }
    }
    if (!s.events) return;
    const text = u.content?.type === "text" ? u.content.text : undefined;
    if (text && (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk"))
      s.metrics?.output(u.sessionUpdate === "agent_message_chunk");
    if (u.sessionUpdate === "agent_message_chunk" && text) {
      s.streamed = (s.streamed ?? "") + text;
      s.events.push({ type: "text", delta: text });
    }
    else if (u.sessionUpdate === "agent_thought_chunk" && text) s.events.push({ type: "reasoning", delta: text });
    else if (u.sessionUpdate === "tool_call") {
      s.turnTools = true;
      this.log(u.name === "read_file" ? "agy tool_call read_file" : "agy tool_call");
    }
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
