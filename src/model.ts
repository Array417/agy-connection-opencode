// AI SDK LanguageModelV3 backed by a persistent agy ACP session.
//
// One OpenCode step = one doStream call. When agy calls one of OpenCode's tools
// (through the MCP shim) we end the step with finish("tool-calls") and keep the
// MCP call held. OpenCode runs the tool and calls doStream again with the
// result; we release the held call and agy's same turn continues.
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3Usage,
  SharedV3Warning,
} from "@ai-sdk/provider";
import { createHash } from "node:crypto";
import type { AgyHost, EventQueue } from "./agy.js";
import { checkpoint, hashUser, KIND_HEADER, plan, toolSchemaSection, VARIANT_HEADER } from "./history.js";

const SESSION_HEADER = "x-opencode-session-id";
// agy's own tool (enabled in agents/opencode-bridge.md) replaces OpenCode's
// same-purpose tool, so the model sees one of each. Other providers keep it.
const AGY_OWNED_TOOLS = new Set(["generate_image"]);
// Wait this long after a tool call for agy to issue parallel calls before
// handing the batch to OpenCode. agy 1.5.30 runs MCP calls one at a time: it
// starts the next only after the previous result, so a longer wait only adds latency.
const TOOL_BATCH_MS = 150;

export class AgyLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "antigravity";
  readonly supportedUrls = {};
  private readonly model: string;
  private readonly thought?: string;

  constructor(readonly modelId: string, private host: AgyHost, private cwd: (sessionID: string) => Promise<string>) {
    [this.model, this.thought] = modelId.split(":") as [string, string | undefined];
  }

  async doStream(options: LanguageModelV3CallOptions) {
    // Only the plugin's primary agent turns should reach agy.
    const kind = options.headers?.[KIND_HEADER];
    if (kind !== "primary") {
      throw new Error(`antigravity: expected a primary request, got ${kind || "no request kind"}. Load the opencode-antigravity-acp plugin.`);
    }
    const warnings: SharedV3Warning[] = [];
    for (const k of ["temperature", "topP", "topK", "seed", "stopSequences", "presencePenalty", "frequencyPenalty"] as const)
      if (options[k] !== undefined) warnings.push({ type: "unsupported", feature: k });

    const sessionID = options.headers?.[SESSION_HEADER];
    const { prompt } = options;
    const last = prompt[prompt.length - 1];
    const system = prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const tools = (options.tools ?? [])
      .filter((t) => t.type === "function" && !AGY_OWNED_TOOLS.has(t.name))
      .map((t: any) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));

    if (!tools.length) throw new Error("antigravity: primary requests require at least one function tool");
    if (!sessionID?.trim()) throw new Error("antigravity: missing OpenCode session ID");
    const cwd = await this.cwd(sessionID);
    const key = createHash("sha256").update(JSON.stringify([sessionID, cwd])).digest("hex");
    let s = this.host.sessions.get(key);

    let events: EventQueue;
    if (last?.role === "tool") {
      if (!s?.events || !s.held.size) throw new Error("antigravity: no pending tool calls");
      // Continuation: hand OpenCode's tool results back to the held MCP calls.
      const results = new Map<string, ReturnType<typeof toMcpResult>>();
      for (const part of last.content) {
        if (part.type !== "tool-result") continue;
        const h = s.held.get(part.toolCallId);
        if (!h || h.name !== part.toolName || results.has(part.toolCallId)) {
          throw new Error("antigravity: unexpected tool result");
        }
        results.set(part.toolCallId, toMcpResult(part.output));
      }
      if (!results.size) throw new Error("antigravity: missing tool result");
      for (const [id, result] of results) {
        s.held.get(id)!.resolve(result);
        s.held.delete(id);
      }
      events = s.events;
    } else {
      if (last?.role !== "user") throw new Error("antigravity: expected a user message or pending tool result");
      const fullSystem = [system, toolSchemaSection(tools)].filter(Boolean).join("\n\n");
      const sig = createHash("sha1").update(JSON.stringify([fullSystem, tools])).digest("hex").slice(0, 12);
      const legacyKey = createHash("sha256").update(JSON.stringify([sessionID, cwd, this.model])).digest("hex");
      const cfg = { tools, system: fullSystem, cwd, sig, legacyKey };

      const prior = prompt.slice(0, -1).filter((m) => m.role !== "system");
      // OpenCode sends a user message only after its loop for this session has
      // stopped, so calls still held here will never get results (e.g. the tool
      // step failed). Waiting for them would hold the session lease forever.
      if (s?.events && s.held.size) {
        this.host.log(`session ${key}: new user message with ${s.held.size} abandoned tool calls; cancelling the previous turn`);
        this.host.cancel(s);
      }
      const release = await this.host.acquire(key, options.abortSignal);
      try {
        options.abortSignal?.throwIfAborted();
        s = await this.host.ensureSession(key, cfg);
        const history = plan(prior, s.seen);
        if (history.kind === "restart") s = await this.host.ensureSession(key, cfg, true);
        const blocks = userBlocks(last);
        if (history.kind !== "continue" && history.missed.length) {
          blocks.unshift({ type: "text", text: checkpoint(history.missed) });
          this.host.log(`session ${key}: checkpoint with ${history.missed.length} missed messages`);
        }
        const variant = options.headers?.[VARIANT_HEADER];
        await this.host.setModel(s, this.model, variant && variant !== "default" ? variant : this.thought);
        options.abortSignal?.throwIfAborted();
        const seen = [...prior.filter(m => m.role === "user").map(hashUser), hashUser(last)];
        events = this.host.prompt(s, blocks, seen, release);
      } catch (error) {
        if (s) this.host.touch(s);
        release();
        throw error;
      }
    }

    const session = s;
    const cancel = () => { if (session.events === events) this.host.cancel(session); };
    this.host.watchAbort(session, events, options.abortSignal);
    return { stream: toStream(events, warnings, cancel, message => this.host.log(`session ${key}: ${message}`)) };
  }

  async doGenerate(options: LanguageModelV3CallOptions) {
    const { stream } = await this.doStream(options);
    const content: any[] = [];
    let finish: any, warnings: SharedV3Warning[] = [];
    const texts = new Map<string, any>();
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.type === "stream-start") warnings = value.warnings;
      else if (value.type === "text-start") { const t = { type: "text", text: "" }; texts.set(value.id, t); content.push(t); }
      else if (value.type === "reasoning-start") { const t = { type: "reasoning", text: "" }; texts.set(value.id, t); content.push(t); }
      else if (value.type === "text-delta" || value.type === "reasoning-delta") texts.get(value.id).text += value.delta;
      else if (value.type === "tool-call") content.push(value);
      else if (value.type === "finish") finish = value;
      else if (value.type === "error") throw value.error;
    }
    if (!finish) throw new Error("antigravity: stream ended without a finish event");
    return { content, finishReason: finish.finishReason, usage: finish.usage, warnings };
  }
}

/** OpenCode user message -> ACP content blocks (agy advertises image + embeddedContext). */
function userBlocks(m: LanguageModelV3CallOptions["prompt"][number] | undefined): unknown[] {
  if (!m || m.role !== "user") return [{ type: "text", text: "" }];
  return m.content.map((p) => {
    if (p.type === "text") return { type: "text", text: p.text };
    const name = p.filename ?? "attachment";
    if (p.data instanceof URL) {
      if (p.data.protocol !== "data:") return { type: "resource_link", uri: p.data.href, name, mimeType: p.mediaType };
    }
    const b64 = toBase64(p.data);
    if (p.mediaType.startsWith("image/")) return { type: "image", data: b64, mimeType: p.mediaType };
    const uri = `file:///${encodeURIComponent(name)}`;
    if (p.mediaType.startsWith("text/") || /json|xml|yaml|javascript|typescript/.test(p.mediaType))
      return { type: "resource", resource: { uri, mimeType: p.mediaType, text: Buffer.from(b64, "base64").toString("utf8") } };
    return { type: "resource", resource: { uri, mimeType: p.mediaType, blob: b64 } };
  });
}

function toBase64(d: Uint8Array | string | URL): string {
  if (d instanceof URL) { // data: URL, base64 or percent-encoded
    const comma = d.href.indexOf(",");
    const body = d.href.slice(comma + 1);
    if (/;base64$/i.test(d.href.slice(0, comma))) return body;
    let decoded = body;
    try { decoded = decodeURIComponent(body); } catch { /* keep as is */ }
    return Buffer.from(decoded, "utf8").toString("base64");
  }
  if (typeof d === "string") return d; // AI SDK: strings are base64
  return Buffer.from(d).toString("base64");
}

function toMcpResult(o: LanguageModelV3ToolResultOutput) {
  const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], isError });
  switch (o.type) {
    case "text": return text(o.value);
    case "json": return text(JSON.stringify(o.value));
    case "error-text": return text(o.value, true);
    case "error-json": return text(JSON.stringify(o.value), true);
    case "execution-denied": return text(`Tool execution denied${o.reason ? `: ${o.reason}` : ""}`, true);
    case "content":
      return { content: o.value.map((p: any) => (p.type === "text" ? { type: "text", text: p.text } : { type: "text", text: `[${p.type} omitted]` })), isError: false };
    default: return text(JSON.stringify(o));
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function toUsage(u: any): LanguageModelV3Usage {
  const input = tokenCount(u?.inputTokens);
  const output = tokenCount(u?.outputTokens);
  const total = tokenCount(u?.totalTokens);
  const cacheRead = tokenCount(u?.cachedReadTokens);
  const cacheWrite = tokenCount(u?.cachedWriteTokens);
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const reasoning = tokenCount(u?.thoughtTokens);

  // ACP includes cache in input. Some agy turns report it separately; only
  // add it back when the reported total confirms that accounting.
  let inclusive = input;
  if (input !== undefined && output !== undefined && total === input + cached + output) {
    inclusive = total - output;
  }
  const noCache = inclusive !== undefined && inclusive >= cached &&
    (cacheRead !== undefined || cacheWrite !== undefined) ? inclusive - cached : undefined;
  const text = output !== undefined && reasoning !== undefined && reasoning <= output ? output - reasoning : undefined;
  return {
    inputTokens: { total: inclusive, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text, reasoning },
    raw: u,
  };
}

function toStream(events: EventQueue, warnings: SharedV3Warning[], cancel: () => void, log: (message: string) => void) {
  let n = 0;
  return new ReadableStream<LanguageModelV3StreamPart>({
    cancel,
    async start(c) {
      c.enqueue({ type: "stream-start", warnings });
      let open: { kind: "text" | "reasoning"; id: string } | undefined;
      const close = () => {
        if (open) c.enqueue({ type: `${open.kind}-end`, id: open.id } as LanguageModelV3StreamPart);
        open = undefined;
      };
      const delta = (kind: "text" | "reasoning", d: string) => {
        if (open?.kind !== kind) { close(); open = { kind, id: `${kind}-${n++}` }; c.enqueue({ type: `${kind}-start`, id: open.id } as LanguageModelV3StreamPart); }
        c.enqueue({ type: `${kind}-delta`, id: open.id, delta: d } as LanguageModelV3StreamPart);
      };

      for (;;) {
        const e = await events.next();
        if (e.type === "text" || e.type === "reasoning") { delta(e.type, e.delta); continue; }
        if (e.type === "error") { close(); c.enqueue({ type: "error", error: e.error }); c.close(); return; }
        if (e.type === "end") {
          close();
          const unified = e.stopReason === "max_tokens" ? "length" : e.stopReason === "refusal" ? "content-filter" : e.stopReason === "cancelled" ? "other" : "stop";
          const usage = toUsage(e.usage);
          const { total, cacheRead, noCache } = usage.inputTokens;
          if (total && cacheRead !== undefined && noCache !== undefined) {
            log(`cache hit ${((cacheRead / total) * 100).toFixed(2)}% (${cacheRead}/${total} input tokens)`);
          }
          c.enqueue({ type: "finish", finishReason: { unified, raw: e.stopReason }, usage });
          c.close();
          return;
        }
        // tool-call: collect any parallel calls, then end this step.
        close();
        let tc: typeof e | undefined = e;
        while (tc?.type === "tool-call") {
          c.enqueue({ type: "tool-call", toolCallId: tc.id, toolName: tc.name, input: JSON.stringify(tc.input ?? {}) });
          const nxt = await events.nextWithin(TOOL_BATCH_MS);
          if (nxt && nxt.type !== "tool-call") events.unshift(nxt); // belongs to the next step
          tc = nxt?.type === "tool-call" ? nxt : undefined;
        }
        c.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: toUsage(undefined) });
        c.close();
        return;
      }
    },
  });
}
