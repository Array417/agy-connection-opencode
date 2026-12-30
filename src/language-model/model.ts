// AI SDK LanguageModelV3 backed by a persistent agy ACP session.
//
// One OpenCode step = one doStream call. When agy calls one of OpenCode's tools
// (through the MCP shim) we end the step with finish("tool-calls") and keep the
// MCP call held. OpenCode runs the tool and calls doStream again with the
// result; we release the held call and agy's same turn continues.
import type { LanguageModelV3, LanguageModelV3CallOptions, SharedV3Warning } from "@ai-sdk/provider";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import type { AgyHost } from "../agy/host.js";
import { legacySessionKey, sessionKey, type EventQueue } from "../agy/session.js";
import { checkpoint, checkpointFiles, hashUser } from "../context/history.js";
import { INSTRUCTIONS_OPTION, KIND_HEADER, VARIANT_HEADER } from "../context/instructions.js";
import { toolSchemaSection } from "../tools/schema.js";
import { fileBlock, isToolMedia, userBlocks } from "./messages.js";
import { toMcpResult } from "../tools/result.js";
import { toStream } from "./stream.js";
import { AgyError } from "./agy-error.js";

const SESSION_HEADER = "x-opencode-session-id";
// agy's own tool (enabled in agents/opencode-bridge.md) replaces OpenCode's
// same-purpose tool, so the model sees one of each. Other providers keep it.
const AGY_OWNED_TOOLS = new Set(["generate_image"]);

export class AgyLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly supportedUrls = {};
  private readonly model: string;
  private readonly thought?: string;

  constructor(
    readonly modelId: string,
    private host: AgyHost,
    private cwd: (sessionID: string) => Promise<string>,
    readonly provider = "antigravity",
  ) {
    [this.model, this.thought] = modelId.split(":") as [string, string | undefined];
  }

  async doStream(options: LanguageModelV3CallOptions) {
    // Only requests tagged by the plugin should reach agy; titles never do.
    const kind = options.headers?.[KIND_HEADER];
    if (kind !== "primary" && kind !== "compaction" && kind !== "generate") {
      throw new Error(`antigravity: expected a primary, compaction or generate request, got ${kind || "no request kind"}. Load the opencode-antigravity-acp-bridge plugin.`);
    }
    const warnings: SharedV3Warning[] = [];
    for (const k of ["temperature", "topP", "topK", "seed", "stopSequences", "presencePenalty", "frequencyPenalty"] as const)
      if (options[k] !== undefined) warnings.push({ type: "unsupported", feature: k });
    const captured = options.providerOptions?.[this.provider]?.[INSTRUCTIONS_OPTION];
    // Standalone SDK callers have no OpenCode hook. An empty snapshot is intentional.
    const system = typeof captured === "string" ? captured
      : options.prompt.filter(m => m.role === "system").map(m => m.content).join("\n\n");
    if (kind === "generate") return this.generate(options, warnings, system);

    const sessionID = options.headers?.[SESSION_HEADER];
    const { prompt } = options;
    const media = isToolMedia(prompt, prompt.length - 1);
    const last = prompt.at(media ? -2 : -1);
    const metrics = last?.role === "user" ? this.host.metrics() : undefined;
    // A compaction only writes text; OpenCode would never run a tool agy called then.
    const offered = (options.tools ?? [])
      .filter((t) => t.type === "function" && !AGY_OWNED_TOOLS.has(t.name))
      .map((t: any) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
    const tools = kind === "compaction" || options.toolChoice?.type === "none" ? [] : offered;

    if (kind === "primary" && !offered.length) throw new Error("antigravity: primary requests require at least one function tool");
    if (!sessionID?.trim()) throw new Error("antigravity: missing OpenCode session ID");
    const cwd = await this.cwd(sessionID);
    const key = sessionKey(sessionID, cwd);
    let s = this.host.sessions.get(key);

    let events: EventQueue;
    if (last?.role === "tool") {
      if (!s?.events || !s.held.size) throw new AgyError("TOOL_FAILED", "antigravity: no pending tool calls");
      // Continuation: hand OpenCode's tool results back to the held MCP calls.
      const results = new Map<string, ReturnType<typeof toMcpResult>>();
      for (const part of last.content) {
        if (part.type !== "tool-result") continue;
        const h = s.held.get(part.toolCallId);
        if (!h || h.name !== part.toolName || results.has(part.toolCallId)) {
          throw new AgyError("TOOL_FAILED", "antigravity: unexpected tool result");
        }
        const result = toMcpResult(part.output, part.providerOptions?.antigravity);
        results.set(part.toolCallId, result);
      }
      if (!results.size) throw new AgyError("TOOL_FAILED", "antigravity: missing tool result");
      if (media) {
        const result = [...results.values()].at(-1)!;
        result.content.push(...userBlocks(prompt.at(-1)).slice(1));
      }
      for (const [id, result] of results) {
        s.held.get(id)!.resolve(result);
        s.held.delete(id);
      }
      s.activity?.();
      events = s.events;
    } else {
      if (last?.role !== "user") throw new Error("antigravity: expected a user message or pending tool result");
      // Discovery order can vary without changing the tools available to agy.
      tools.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const fullSystem = [system, toolSchemaSection(tools)].filter(Boolean).join("\n\n");
      const sig = createHash("sha1").update(JSON.stringify([fullSystem, tools])).digest("hex").slice(0, 12);
      const legacyKey = legacySessionKey(sessionID, cwd, this.model);
      const cfg = { tools, system: fullSystem, cwd, sig, legacyKey };

      const prior = prompt.slice(0, -1).filter((m, i) => m.role !== "system" && !isToolMedia(prompt, i));
      // OpenCode sends a user message only after its loop for this session has
      // stopped, so calls still held here will never get results (e.g. the tool
      // step failed). Waiting for them would hold the session lease forever.
      if (s?.events && s.held.size) {
        this.host.log(`session ${key}: new user message with ${s.held.size} abandoned tool calls; cancelling the previous turn`);
        this.host.cancel(s);
      }
      const release = await this.host.acquire(key, cwd, options.abortSignal);
      try {
        options.abortSignal?.throwIfAborted();
        const { session, history, groups } = await this.host.ensureSession(key, cfg, prior, metrics);
        s = session;
        const blocks = userBlocks(last);
        if (history.kind !== "continue" && history.missed.length) {
          blocks.unshift({ type: "text", text: checkpoint(history.missed) }, ...checkpointFiles(history.missed).map(fileBlock));
          this.host.log(`session ${key}: checkpoint with ${history.missed.length} missed messages`);
        }
        const variant = options.headers?.[VARIANT_HEADER];
        await this.host.setModel(s, this.model, variant && variant !== "default" ? variant : this.thought);
        options.abortSignal?.throwIfAborted();
        const seen = [...prior.filter(m => m.role === "user").map(hashUser), hashUser(last)];
        events = this.host.prompt(s, blocks, seen, groups, release, metrics);
      } catch (error) {
        metrics?.finish(options.abortSignal?.aborted ? "cancelled" : "error");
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

  /**
   * OpenCode "generate" (e.g. /goal's reviewer, code mode's llm()): a side
   * request whose answer is not part of the conversation. Answered in a fork of
   * the main agy session when possible (full native context, see host.fork());
   * otherwise in a one-off agy session with the history as a checkpoint. Neither
   * changes the main session. Code mode may send no session ID.
   */
  private async generate(options: LanguageModelV3CallOptions, warnings: SharedV3Warning[], system: string) {
    options.abortSignal?.throwIfAborted();
    const { prompt } = options;
    const last = prompt.at(-1);
    if (last?.role !== "user") throw new Error("antigravity: generate requests must end with a user message");
    const sessionID = options.headers?.[SESSION_HEADER]?.trim();
    const cwd = sessionID ? await this.cwd(sessionID) : tmpdir();
    const prior = prompt.slice(0, -1).filter((m, i) => m.role !== "system" && !isToolMedia(prompt, i));
    const variant = options.headers?.[VARIANT_HEADER];
    const thought = variant && variant !== "default" ? variant : this.thought;
    let side;
    if (sessionID) {
      side = await this.host.fork(sessionKey(sessionID, cwd), legacySessionKey(sessionID, cwd, this.model), cwd, prior, last, this.model, thought);
    } else this.host.log("generate: one-shot (no session ID)");
    if (!side) {
      const blocks = userBlocks(last);
      if (prior.length) blocks.unshift({ type: "text", text: checkpoint(prior) }, ...checkpointFiles(prior).map(fileBlock));
      side = await this.host.oneShot(cwd, system, this.model, thought, blocks);
    }
    const { session, events } = side;
    this.host.watchAbort(session, events, options.abortSignal);
    const cancel = () => { if (session.events === events) this.host.cancel(session); };
    return { stream: toStream(events, warnings, cancel, message => this.host.log(`session ${session.key}: ${message}`)) };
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
