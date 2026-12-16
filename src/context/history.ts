// Keeps agy's transcript in line with OpenCode's history (OpenCode is the source of truth).
//
// agy cannot load history it did not write, and it cannot fork at a position
// (it announces no ACP cursors). So, like OpenCode's Claude provider:
//  - we remember which OpenCode user messages agy has received (`seen`), in
//    order, and a signature of agy's last reply (see fingerprint.ts);
//  - messages agy missed (another model answered) are sent once, wrapped in
//    <conversation-checkpoint>, before the new user message;
//  - if the history no longer extends what agy saw (undo, edit, compaction),
//    agy starts a new session and gets the whole history as a checkpoint.
import { createHash } from "node:crypto";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { replies } from "./fingerprint.js";

export type Msg = LanguageModelV3Prompt[number];

const RESULT_LIMIT = 4000;
const TRANSCRIPT_LIMIT = 24000;
// agy tail-truncates large prompts, which would drop the new user message. A live
// test (agy 1.5.31) kept 96 KB prompts whole and cut a 192 KB one at about 191 KB;
// 96 KB leaves room for the user's own message.
const CHECKPOINT_LIMIT = 96_000; // UTF-8 bytes

/** Starts the summary our compaction hook records, so the provider can recognise it. */
export const COMPACTION_MARKER = "[agy-bridge compaction checkpoint]";

function textOf(m: { content: unknown }): string {
  if (typeof m.content === "string") return m.content;
  return (m.content as any[]).filter((p) => p.type === "text").map((p) => p.text).join("\n");
}

/**
 * Bounded plain-text transcript for OpenCode's compaction record; oldest entries go first.
 * The compaction hook passes OpenCode's message shape (tool `name`, result in `result`),
 * not the AI SDK prompt (`toolName`, `output`); both are read.
 */
export function transcript(messages: { role: string; content: unknown }[]): string {
  const entries: string[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    for (const p of parts) {
      const name = p.toolName ?? p.name ?? "tool";
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) entries.push(`[${m.role}]\n${p.text.trim()}`);
      else if (p.type === "tool-call") entries.push(`[assistant called ${name}] ${clip(json(p.input ?? {}), 300)}`);
      else if (p.type === "tool-result") entries.push(`[result ${name}] ${clip(resultText(p.output ?? p.result), 600)}`);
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
 * `seen`: user-message hashes agy has received, in order.
 * `reply`: signature of agy's reply to the last of them, when known.
 */
export function plan(prior: Msg[], seen: string[], reply?: string): Plan {
  // First turn after our own compaction: OpenCode replaced older history with a
  // summary and kept a recent tail, but agy still holds the whole conversation.
  // The tail agy saw is the end of `seen`, in order, and its last group holds
  // agy's reply. Equal hashes alone are not enough: "continue" may be typed again
  // and answered by another model. Everything after the tail is missed.
  const c = findLastIndex(prior, isCompactionSummary);
  if (c >= 0 && seen.length > 0 && !seen.includes(hashUser(prior[c]))) {
    const after = prior.slice(c + 1);
    const starts = after.flatMap((m, i) => m.role === "user" ? [i] : []);
    const hashes = starts.map(i => hashUser(after[i]));
    const signatures = replies(after);
    let kept = Math.min(hashes.length, seen.length);
    for (; kept > 0; kept--) {
      const tail = seen.slice(-kept);
      if (hashes.slice(0, kept).every((h, i) => h === tail[i]) && (!reply || signatures[kept - 1] === reply)) break;
    }
    return kept === starts.length ? { kind: "continue" } : { kind: "catch-up", missed: after.slice(starts[kept]) };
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
      else if (p.type === "tool-call") out.push(`[assistant called tool ${p.toolName}] ${clip(json(p.input ?? {}))}`);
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

/** JSON text; never undefined (JSON.stringify(undefined) is). */
function json(value: unknown): string {
  return JSON.stringify(value) ?? "";
}

/** AI SDK tool output, or OpenCode's tool result ({ type: "json" | "text" | "error" | "content", value }). */
function resultText(o: any): string {
  if (o == null) return "";
  if (["text", "error-text", "error"].includes(o.type) && typeof o.value === "string") return o.value;
  if (o.type === "content" && Array.isArray(o.value)) return o.value.map((p: any) => (p?.type === "text" ? p.text : `[${p?.type}]`)).join("\n");
  if (o.type === "execution-denied") return `denied${o.reason ? `: ${o.reason}` : ""}`;
  return json(o.value ?? o);
}

function clip(s: string, limit = RESULT_LIMIT) {
  return s.length > limit ? `${s.slice(0, limit)}\n…[truncated ${s.length - limit} chars]` : s;
}

function findLastIndex<T>(a: T[], f: (x: T) => boolean): number {
  for (let i = a.length - 1; i >= 0; i--) if (f(a[i])) return i;
  return -1;
}
