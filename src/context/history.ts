// Keeps agy's transcript in line with OpenCode's history (OpenCode is the source of truth).
//
// agy cannot load history it did not write. agy 1.6.1 can fork a whole session
// (used for OpenCode "generate" requests) but announces no ACP cursors; its
// private per-turn fork (`_meta.jetbrains.air.fork`) is not used here. So, like
// OpenCode's Claude provider:
//  - we remember which OpenCode user messages agy has received (`seen`), in
//    order, and a signature of agy's last reply (see fingerprint.ts);
//  - messages agy missed (another model answered) are sent once, wrapped in
//    <conversation-checkpoint>, before the new user message;
//  - if the history no longer extends what agy saw (undo, edit, or an OpenCode
//    compaction, whose summary agy has not received), agy starts a new session
//    and gets the whole history as a checkpoint.
import { createHash } from "node:crypto";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { fingerprints, replies } from "./fingerprint.js";

export type Msg = LanguageModelV3Prompt[number];

const RESULT_LIMIT = 4000;
// agy tail-truncates large prompts, which would drop the new user message. A live
// test (agy 1.5.31) kept 96 KB prompts whole and cut a 192 KB one at about 191 KB;
// 96 KB leaves room for the user's own message.
const CHECKPOINT_LIMIT = 96_000; // UTF-8 bytes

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
 */
export function plan(prior: Msg[], seen: string[]): Plan {
  const users = prior.map((m, i) => ({ m, i })).filter((x) => x.m.role === "user");
  const hashes = users.map((x) => hashUser(x.m));
  const isPrefix = seen.length <= hashes.length && seen.every((h, i) => h === hashes[i]);

  if (!isPrefix) return prior.length ? { kind: "restart", missed: prior } : { kind: "restart", missed: [] };
  if (seen.length === hashes.length) return { kind: "continue" };
  // Start at the first user message agy has not received.
  return { kind: "catch-up", missed: prior.slice(users[seen.length].i) };
}

/** What agy saved with its session: user hashes, group fingerprints and its last reply. */
export interface Known {
  seen?: string[];
  fingerprints?: string[];
  reply?: string;
}

/**
 * `plan()` against what agy saw, also restarting when a saved group was edited
 * (e.g. an assistant reply or tool result) or another model replaced agy's last reply.
 */
export function decide(known: Known | undefined, prior: Msg[], groups = fingerprints(prior)): Plan {
  const changed = known?.fingerprints?.some((hash, i) => groups[i] !== hash);
  // agy's last reply is the group after those saved with it; another model may have replaced it.
  const last = known?.fingerprints && known.reply ? replies(prior)[known.fingerprints.length] : undefined;
  if (changed || (last !== undefined && last !== known?.reply)) return { kind: "restart", missed: prior };
  return plan(prior, known?.seen ?? []);
}

// Missed attachments are sent as real blocks, but only the newest few: many
// images or documents would make the prompt too large.
const CHECKPOINT_FILES = 4;

/** File parts of the missed user messages, the newest `limit`, oldest first. */
export function checkpointFiles(missed: Msg[], limit = CHECKPOINT_FILES) {
  const files = missed.flatMap(m => m.role === "user" ? m.content.filter(p => p.type === "file") : []);
  return limit > 0 ? files.slice(-limit) : [];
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
    "This part of the conversation happened without you (another model answered, or the history was edited or compacted). Use it as context; its tool calls have already run.",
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
