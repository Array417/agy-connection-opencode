// Newline-delimited JSON-RPC 2.0 peer over a pair of streams (ACP stdio).
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { AgyError, rpcError } from "../language-model/agy-error.js";

type Handler = (params: any) => unknown | Promise<unknown>;

export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
  private requestHandlers = new Map<string, Handler>();
  private notificationHandlers = new Map<string, Handler>();

  private closed = false;
  /** Called once when the connection closes (peer exited or a write failed). */
  onClose?: () => void;

  constructor(input: Readable, private output: Writable, private log: (m: string) => void = () => {}, private controlMs = 0) {
    createInterface({ input }).on("line", (line) => this.onLine(line));
    input.on("close", () => this.close());
    // A peer that died mid-write (EPIPE) must not become an uncaught error in
    // the host process (OpenCode's server).
    output.on("error", (e) => { this.log(`write failed: ${e.message}`); this.close(); });
  }

  close(error: Error = new AgyError("ACP_DISCONNECTED", "connection closed")) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.onClose?.();
  }

  onRequest(method: string, h: Handler) { this.requestHandlers.set(method, h); }
  onNotification(method: string, h: Handler) { this.notificationHandlers.set(method, h); }

  request<T = any>(method: string, params: unknown, timeout = method === "session/prompt" ? 0 : this.controlMs): Promise<T> {
    if (this.closed) return Promise.reject(new AgyError("ACP_DISCONNECTED", "connection closed"));
    const id = this.nextId++;
    const result = new Promise<T>((resolve, reject) => this.pending.set(id, { method, resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    if (!timeout) return result;
    const timer = setTimeout(() => {
      this.pending.get(id)?.reject(new AgyError("TIMEOUT", `${method} exceeded ${timeout}ms`));
      this.pending.delete(id);
    }, timeout);
    return result.finally(() => clearTimeout(timer));
  }

  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(msg: unknown) {
    if (this.closed || this.output.destroyed || !this.output.writable) return;
    this.output.write(JSON.stringify(msg) + "\n");
  }

  private async onLine(line: string) {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { this.log(`non-JSON line: ${line.slice(0, 200)}`); return; }

    if (msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(rpcError(msg.error, p.method));
      else p.resolve(msg.result);
      return;
    }

    if (msg.id === undefined) {
      this.notificationHandlers.get(msg.method)?.(msg.params);
      return;
    }

    const h = this.requestHandlers.get(msg.method);
    if (!h) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }
    try {
      this.send({ jsonrpc: "2.0", id: msg.id, result: (await h(msg.params)) ?? null });
    } catch (e: any) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(e?.message ?? e) } });
    }
  }
}
