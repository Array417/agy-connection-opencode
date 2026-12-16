import { createHash } from "node:crypto";
import type { Msg } from "./history.js";

function stable(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// Compare completed groups as OpenCode persisted them, not transient streaming chunks.
export function fingerprints(messages: Msg[]) {
  const groups: unknown[][] = [];
  for (const message of messages) {
    if (message.role === "user") groups.push([]);
    const group = groups.at(-1);
    if (!group || message.role === "system") continue;
    for (const p of message.content) {
      if (p.type === "text") group.push([message.role, p.text]);
      if (p.type === "file") group.push(["file", p.mediaType, p.data]);
      if (p.type === "tool-call") group.push(["call", p.toolCallId, p.toolName, p.input]);
      if (p.type === "tool-result") {
        const output = p.output;
        group.push(["result", p.toolCallId, p.toolName, output.type,
          output.type === "execution-denied" ? output.reason : output.value]);
      }
    }
  }
  return groups.map(group => createHash("sha256").update(JSON.stringify(group, stable)).digest("hex"));
}
