import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";

export function isToolMedia(prompt: LanguageModelV3CallOptions["prompt"], i: number) {
  const m = prompt[i];
  return m?.role === "user" && prompt[i - 1]?.role === "tool" && m.content[0]?.type === "text" &&
    m.content[0].text === "Attached media from tool result:" && m.content.length > 1 &&
    m.content.slice(1).every(p => p.type === "file");
}

/** OpenCode user message -> ACP content blocks (agy advertises image + embeddedContext). */
export function userBlocks(m: LanguageModelV3CallOptions["prompt"][number] | undefined): unknown[] {
  if (!m || m.role !== "user") return [{ type: "text", text: "" }];
  return m.content.map((p) => p.type === "text" ? { type: "text", text: p.text } : fileBlock(p));
}

type FilePart = Extract<Extract<LanguageModelV3CallOptions["prompt"][number], { role: "user" }>["content"][number], { type: "file" }>;

/** One user file part -> an ACP image, resource or resource_link block. */
export function fileBlock(p: FilePart): unknown {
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
