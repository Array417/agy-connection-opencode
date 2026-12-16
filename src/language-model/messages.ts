import type { LanguageModelV3CallOptions, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";

/** OpenCode user message -> ACP content blocks (agy advertises image + embeddedContext). */
export function userBlocks(m: LanguageModelV3CallOptions["prompt"][number] | undefined): unknown[] {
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

export function toMcpResult(o: LanguageModelV3ToolResultOutput) {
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
