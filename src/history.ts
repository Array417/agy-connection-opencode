// Keeps agy's transcript in line with OpenCode's history (OpenCode is the source of truth).
//
// agy cannot load history it did not write, and it cannot fork at a position
// (it announces no ACP cursors). So, like OpenCode's Claude provider:
//  - we remember which OpenCode user messages agy has received (`seen`);
//  - messages agy missed (another model answered) are sent once, wrapped in
//    <conversation-checkpoint>, before the new user message;
//  - if the history no longer extends what agy saw (undo, edit, compaction),
//    agy starts a new session and gets the whole history as a checkpoint.
import { createHash } from "node:crypto";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";

type Msg = LanguageModelV3Prompt[number];

const RESULT_LIMIT = 4000;
const TRANSCRIPT_LIMIT = 24000;
// agy tail-truncates large prompts, which would drop the new user message.
const CHECKPOINT_LIMIT = 24000; // UTF-8 bytes

/** Starts the summary our compaction hook records, so the provider can recognise it. */
export const COMPACTION_MARKER = "[agy-bridge compaction checkpoint]";
/** Set by the plugin's model.request hook: "primary" | "compaction" | "title" | "generate". */
export const KIND_HEADER = "x-agy-bridge-kind";
/** Set by the plugin's model.request hook: the OpenCode variant, used as agy's thought level. */
export const VARIANT_HEADER = "x-agy-bridge-variant";

type SystemPart = { type: "text"; text: string; metadata?: Record<string, unknown> };

/** OpenCode 2.5 puts the resolved role (or its default prompt) before keyed instructions. */
export function agySystem(parts: SystemPart[], role?: string): SystemPart[] {
  return parts.flatMap((part, index) => {
    if (index === 0 && !role && !part.metadata &&
        part.text.startsWith("You are an AI agent running in OpenCode, a coding agent harness.")) return [];
    const meta = part.metadata?.experimental;
    if (!meta || typeof meta !== "object" || !("instructions" in meta)) return [part];
    const sources = meta.instructions;
    // An earlier hook can change text without updating the experimental metadata.
    if (!Array.isArray(sources) ||
        !sources.every(s => typeof s?.key === "string" && typeof s.text === "string") ||
        sources.map(s => s.text).join("\n\n") !== part.text) return [part];
    const kept = sources.filter(s => s.key !== "core/date" && s.key !== "core/environment");
    if (kept.length === sources.length) return [part];
    if (!kept.length) return [];
    return [{
      ...part,
      text: kept.map(s => s.text).join("\n\n"),
      metadata: { ...part.metadata, experimental: { ...meta, instructions: kept } },
    }];
  });
}

function textOf(m: { content: unknown }): string {
  if (typeof m.content === "string") return m.content;
  return (m.content as any[]).filter((p) => p.type === "text").map((p) => p.text).join("\n");
}

/** Bounded plain-text transcript for OpenCode's compaction record; oldest entries go first. */
export function transcript(messages: { role: string; content: unknown }[]): string {
  const entries: string[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as any[]);
    for (const p of parts) {
      if (p.type === "text" && p.text?.trim()) entries.push(`[${m.role}]\n${p.text.trim()}`);
      else if (p.type === "tool-call") entries.push(`[assistant called ${p.toolName}] ${clip(JSON.stringify(p.input ?? {}), 300)}`);
      else if (p.type === "tool-result") entries.push(`[result ${p.toolName}] ${clip(resultText(p.output), 600)}`);
    }
  }
  const out: string[] = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (size + entries[i].length > TRANSCRIPT_LIMIT) { out.unshift("[older messages omitted]"); break; }
    out.unshift(entries[i]);
    size += entries[i].length;
  }
  return out.join("\n\n");
}

/**
 * Our compaction summary as OpenCode replays it: a user message starting with
 * <conversation-checkpoint>, then OpenCode's own short preface ("The following
 * is a summary and serialized record…"), then our marker. A conversation that
 * merely mentions the marker (e.g. while working on this bridge) doesn't count.
 */
export function isCompactionSummary(m: Msg): boolean {
  if (m.role !== "user") return false;
  const text = textOf(m).trimStart();
  if (text.startsWith(COMPACTION_MARKER)) return true;
  return text.startsWith("<conversation-checkpoint>") && text.slice(0, 600).includes(COMPACTION_MARKER);
}

export function hashUser(m: Msg): string {
  return createHash("sha256").update(JSON.stringify(m.content)).digest("hex");
}

export type Plan =
  | { kind: "continue" } // agy saw everything before the new message
  | { kind: "catch-up"; missed: Msg[] } // agy saw a prefix; send the rest
  | { kind: "restart"; missed: Msg[] }; // history diverged; new session + full history

/**
 * `prior`: OpenCode messages before the new user message (no system messages).
 * `seen`: user-message hashes agy has received.
 */
export function plan(prior: Msg[], seen: string[]): Plan {
  // First turn after our own compaction: OpenCode replaced the history with a
  // summary, but agy still holds the whole conversation. Treat everything up to
  // the summary as seen; only user messages agy never received count as missed.
  const c = findLastIndex(prior, isCompactionSummary);
  if (c >= 0 && seen.length > 0 && !seen.includes(hashUser(prior[c]))) {
    const after = prior.slice(c + 1);
    const first = after.findIndex((m) => m.role === "user" && !seen.includes(hashUser(m)));
    return first < 0 ? { kind: "continue" } : { kind: "catch-up", missed: after.slice(first) };
  }

  const users = prior.map((m, i) => ({ m, i })).filter((x) => x.m.role === "user");
  const hashes = users.map((x) => hashUser(x.m));
  const isPrefix = seen.length <= hashes.length && seen.every((h, i) => h === hashes[i]);

  if (!isPrefix) return prior.length ? { kind: "restart", missed: prior } : { kind: "restart", missed: [] };
  if (seen.length === hashes.length) return { kind: "continue" };
  // Start at the first user message agy has not received.
  return { kind: "catch-up", missed: prior.slice(users[seen.length].i) };
}

export function checkpoint(missed: Msg[]): string {
  const out: string[] = [];
  for (const m of missed) {
    if (m.role === "system") continue;
    for (const p of m.content as any[]) {
      if (p.type === "text" && p.text.trim()) out.push(`[${m.role}]\n${clip(p.text)}`);
      else if (p.type === "file") out.push(`[${m.role} attached file: ${p.filename ?? p.mediaType}]`);
      else if (p.type === "tool-call") out.push(`[assistant called tool ${p.toolName}] ${clip(JSON.stringify(p.input))}`);
      else if (p.type === "tool-result") out.push(`[tool result ${p.toolName}]\n${clip(resultText(p.output))}`);
      // reasoning is dropped, as in the Claude provider
    }
  }
  const kept: string[] = [];
  let bytes = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(out[i], "utf8") + (kept.length ? 2 : 0);
    if (bytes + size > CHECKPOINT_LIMIT) {
      kept.unshift("[older messages omitted]");
      break;
    }
    kept.unshift(out[i]);
    bytes += size;
  }
  return [
    "<conversation-checkpoint>",
    "This part of the conversation happened without you (another model answered, or the history was edited). Use it as context; its tool calls have already run.",
    "",
    kept.join("\n\n"),
    "</conversation-checkpoint>",
  ].join("\n");
}

function resultText(o: any): string {
  if (o?.type === "text" || o?.type === "error-text") return o.value;
  if (o?.type === "content") return o.value.map((p: any) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n");
  if (o?.type === "execution-denied") return `denied${o.reason ? `: ${o.reason}` : ""}`;
  return JSON.stringify(o?.value ?? o);
}

function clip(s: string, limit = RESULT_LIMIT) {
  return s.length > limit ? `${s.slice(0, limit)}\n…[truncated ${s.length - limit} chars]` : s;
}

function findLastIndex<T>(a: T[], f: (x: T) => boolean): number {
  for (let i = a.length - 1; i >= 0; i--) if (f(a[i])) return i;
  return -1;
}

/**
 * agy only lists MCP tool names in its prompt and normally reads each schema
 * with its own read_file. The bridge agent has no read_file, so the schemas
 * are put in the system prompt instead.
 */
export function toolSchemaSection(tools: { name: string; description: string; inputSchema: unknown }[]): string {
  if (!tools.length) return "";
  const lines = tools.map((t) => `### ${t.name}\n${t.description.trim()}\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema)}`);
  return [
    "# Tools from the `opencode` MCP server",
    "Call these with call_mcp_tool using the exact OpenCode MCP server name below. Their full argument schemas are below; you do not need to read them from disk.",
    "",
    lines.join("\n\n"),
  ].join("\n");
}
