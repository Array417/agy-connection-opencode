// Owns the long-running `agy acp` process, the unix socket the MCP shim talks
// to, and one persistent ACP session per OpenCode session and directory.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcPeer } from "./jsonrpc.js";

export const MCP_SERVER_NAME = "opencode";
/** Relative to ~/.gemini; agy rejects absolute paths here. */
export const DEFAULT_APP_DATA_DIR = "antigravity-opencode-bridge";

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
  /** Close an ACP session after this long without a turn (default 5 min). It is resumed on next use. */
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

type Store = Record<string, { acpId: string; cwd: string; at: number; seen?: string[]; contextUsed?: number; contextSize?: number }>;

const DEFAULT_COMPACT_AT = 400_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
const COMPACT_PROMPT = [{ type: "text", text: "/compact" }];

/** Processes to stop when this (OpenCode's) process exits. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;
export function killGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/** Starts agy in its own process group, stopped with OpenCode if still running. */
export function spawnAgy(agyPath: string | undefined, args: string[]): ChildProcess {
  const proc = spawn(agyPath ?? "agy", args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
  if (proc.pid) liveGroups.add(proc.pid);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => { for (const pid of liveGroups) killGroup(pid, "SIGKILL"); });
  }
  proc.on("exit", () => { if (proc.pid) liveGroups.delete(proc.pid); });
  return proc;
}

const here = dirname(fileURLToPath(import.meta.url));
let callSeq = 0;

export class AgyHost {
  private proc?: ChildProcess;
  private acp?: JsonRpcPeer;
  private ready?: Promise<void>;
  private server?: Server;
  private socketPath = "";
  /** Socket and tool files; created on boot, removed on shutdown. */
  private dir = "";
  readonly sessions = new Map<string, Session>();
  private byAcpId = new Map<string, Session>();
  private turns = new Map<string, Promise<void>>();
  private windows = new Map<string, number>();

  constructor(private opts: AgyOptions) {}

  log(m: string) { this.opts.log?.(m); }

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
    if (!this.server) {
      this.dir = mkdtempSync(join(tmpdir(), "agy-opencode-"));
      this.socketPath = join(this.dir, "bridge.sock");
      this.server = createServer((sock) => {
        const peer = new JsonRpcPeer(sock, sock, (m) => this.log(`[shim] ${m}`));
        peer.onRequest("call", (p) => this.onMcpCall(p));
      });
      await new Promise<void>((r) => this.server!.listen(this.socketPath, r));
    }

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
    this.acp.onRequest("session/request_permission", (p) => this.onPermission(p));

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
   * `forceNew` (history diverged, e.g. undo) skips reuse/resume.
   * A new session starts with `seen = []`.
   */
  async ensureSession(key: string, cfg: SessionConfig, forceNew = false): Promise<Session> {
    await this.start();
    const live = this.sessions.get(key);
    if (live && live.sig === cfg.sig && !forceNew) {
      clearTimeout(live.idleTimer);
      return live;
    }

    // On the first turn after upgrading, reuse the selected model's old session.
    const store = this.readStore();
    const stored = store[key] ?? store[cfg.legacyKey];
    const known = live ?? stored;
    if (live) await this.close(live, forceNew ? "history diverged" : "config changed");
    // One name per session, stable across resume: it is in the system prompt, and
    // changing it invalidates the provider's prompt cache. The token stays random.
    const registration = {
      serverName: `${MCP_SERVER_NAME}_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
      socketToken: randomBytes(32).toString("hex"),
    };
    const params = this.sessionParams(key, cfg, registration);
    if (known && !forceNew) {
      let resumed = false;
      try {
        await this.acp!.request("session/resume", { sessionId: known.acpId, ...params });
        resumed = true;
      } catch (e: any) {
        this.log(`resume ${known.acpId} failed (${e?.message}); starting new session`);
      }
      if (resumed) {
        this.log(`session ${key} resumed acp ${known.acpId}`);
        return this.track(key, known.acpId, cfg, registration, known.seen ?? [], known.contextUsed, known.contextSize);
      }
    }
    const res = await this.acp!.request("session/new", params);
    this.log(`session ${key} -> new acp ${res.sessionId} (cwd ${cfg.cwd})`);
    return this.track(key, res.sessionId, cfg, registration, []);
  }

  /** Persist local history hashes for resume. */
  private setSeen(s: Session, seen: string[]) {
    const store = this.readStore();
    store[s.key] = { acpId: s.acpId, cwd: s.cwd, at: Date.now(), seen, contextUsed: s.contextUsed, contextSize: s.contextSize };
    this.writeStore(store);
    s.seen = seen;
  }

  private sessionParams(key: string, cfg: SessionConfig, { serverName, socketToken }: Registration) {
    const toolsFile = join(this.dir, `tools-${createHash("sha1").update(key).digest("hex").slice(0, 8)}-${cfg.sig}.json`);
    writeFileSync(toolsFile, JSON.stringify(cfg.tools));
    return {
      cwd: cfg.cwd,
      mcpServers: [{
        name: serverName,
        // Not process.execPath: inside OpenCode that is the opencode binary.
        command: this.opts.nodePath ?? "node",
        args: [join(here, "mcp-shim.js")],
        env: [
          { name: "AGY_BRIDGE_SOCKET", value: this.socketPath },
          { name: "AGY_BRIDGE_TOOLS", value: toolsFile },
          { name: "AGY_BRIDGE_SESSION", value: key },
          { name: "AGY_BRIDGE_TOKEN", value: socketToken },
        ],
      }],
      _meta: { antigravity: { systemPrompt: { append: `${cfg.system}\n\nOpenCode MCP server for this session: ${serverName}` } } },
    };
  }

  private track(key: string, acpId: string, cfg: SessionConfig, registration: Registration, seen: string[], contextUsed?: number, contextSize?: number): Session {
    const toolNames = new Set(cfg.tools.map(t => t.name));
    const s: Session = { key, acpId, ...registration, toolNames, cwd: cfg.cwd, sig: cfg.sig, seen, held: new Map(), contextUsed, contextSize };
    this.setSeen(s, seen);
    this.sessions.set(key, s);
    this.byAcpId.set(acpId, s);
    return s;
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
    const ms = this.opts.idleMs ?? 5 * 60_000;
    s.idleTimer = setTimeout(() => {
      // Don't close while OpenCode is running our tools or a turn is streaming.
      if (this.turns.has(s.key) || s.events) return this.touch(s);
      void this.close(s, "idle");
    }, ms);
    s.idleTimer.unref();
  }

  private readStore(): Store {
    let raw: string;
    try { raw = readFileSync(this.stateFile, "utf8"); } catch (error: any) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
    try {
      const store = JSON.parse(raw);
      if (store && typeof store === "object" && !Array.isArray(store)) return store;
    } catch { /* set aside below */ }
    // A damaged file must not fail every turn. Its sessions start new.
    const aside = `${this.stateFile}.corrupt-${Date.now()}`;
    renameSync(this.stateFile, aside);
    this.log(`state file is not a JSON object; moved to ${aside}`);
    return {};
  }

  private writeStore(store: Store) {
    // Keep the newest 500 mappings.
    const entries = Object.entries(store).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temp = `${this.stateFile}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(Object.fromEntries(entries), null, 1), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.stateFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private get stateFile() {
    return this.opts.stateFile ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "opencode-antigravity-acp", "sessions.json");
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
      if (!s.cancelled && result?.stopReason !== "cancelled") this.setSeen(s, seen);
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
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = undefined;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = "";
  }

  private onMcpCall(p: { sessionKey: string; token: string; name: string; arguments: unknown }) {
    const s = this.sessions.get(p.sessionKey);
    if (!s || s.socketToken !== p.token) throw new Error("unauthorized MCP bridge call");
    if (!s.events) throw new Error("no active turn for this session");
    if (s.cancelled || s.compacting || !s.toolNames.has(p.name)) throw new Error("tool unavailable for this turn");
    const id = `agy_${Date.now().toString(36)}_${callSeq++}`;
    return new Promise((resolve) => {
      s.held.set(id, { name: p.name, resolve });
      s.events!.push({ type: "tool-call", id, name: p.name, input: p.arguments });
    });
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

  // Only the bridge routes calls through OpenCode's permission checks.
  private onPermission(p: any) {
    const s = this.byAcpId.get(p?.sessionId);
    const tc = p?.toolCall ?? {};
    const ours = s?.events && !s.cancelled && !s.compacting &&
      tc.rawInput?.ServerName === s.serverName && s.toolNames.has(tc.rawInput.ToolName);
    const want = ours ? "allow_once" : "reject_once";
    const opt = p?.options?.find((o: any) => o.kind === want);
    this.log(`permission ${tc.title ?? tc.name}: ${want}`);
    return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
  }
}
