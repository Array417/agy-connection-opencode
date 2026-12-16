import { createHash } from "node:crypto";
import type { Msg } from "./history.js";

function stable(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value, stable)).digest("hex");

/** Messages split into groups, each starting at a user message; earlier messages belong to none. */
function grouped(messages: Msg[]) {
  const groups: Exclude<Msg, { role: "system" }>[][] = [];
  for (const message of messages) {
    if (message.role === "user") groups.push([]);
    if (message.role !== "system") groups.at(-1)?.push(message);
  }
  return groups;
}

/**
 * What a reply says: its text without whitespace. Stream chunking, tool output
 * shortened by compaction and tool names OpenCode may rewrite don't change it.
 */
export function replySignature(text: string) {
  return sha(text.replace(/\s+/g, ""));
}

/** Reply signature of each group, as OpenCode persisted it. */
export function replies(messages: Msg[]) {
  return grouped(messages).map(group => replySignature(group
    .flatMap(m => m.role === "assistant" ? m.content : [])
    .map(p => p.type === "text" ? p.text : "").join("")));
}

// Compare completed groups as OpenCode persisted them, not transient streaming chunks.
export function fingerprints(messages: Msg[]) {
  return grouped(messages).map(group => sha(group.flatMap(message => {
    const parts: unknown[] = [];
    for (const p of message.content) {
      if (p.type === "text") parts.push([message.role, p.text]);
      if (p.type === "file") parts.push(["file", p.mediaType, p.data]);
      if (p.type === "tool-call") parts.push(["call", p.toolCallId, p.toolName, p.input]);
      if (p.type === "tool-result") {
        const output = p.output;
        parts.push(["result", p.toolCallId, p.toolName, output.type,
          output.type === "execution-denied" ? output.reason : output.value]);
      }
    }
    return parts;
  })));
}
