import type { LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";

export function toMcpResult(o: LanguageModelV3ToolResultOutput, flags?: Record<string, unknown>): { content: unknown[]; isError: boolean } {
  const aborted = flags?.toolAborted === true;
  const failed = aborted || flags?.toolError === true;
  const text = (value: string, isError = failed) => ({
    content: [{ type: "text", text: aborted ? `Tool aborted: ${value}` : value }], isError,
  });
  switch (o.type) {
    case "text": return text(o.value);
    case "json": return text(JSON.stringify(o.value));
    case "error-text": return text(o.value, true);
    case "error-json": return text(JSON.stringify(o.value), true);
    case "execution-denied": return text(`Tool execution denied${o.reason ? `: ${o.reason}` : ""}`, true);
    case "content": {
      const content = o.value.map((p, i) => {
        if (p.type === "text") return { type: "text", text: p.text };
        if (p.type === "image-data" || p.type === "file-data") {
          const mimeType = p.mediaType;
          if (mimeType.startsWith("image/")) return { type: "image", mimeType, data: p.data };
          const name = p.type === "file-data" && p.filename || `attachment-${i}`;
          const uri = `attachment://tool/${i}/${encodeURIComponent(name)}`;
          return { type: "resource", resource: { uri, mimeType, blob: p.data } };
        }
        if (p.type === "image-url" || p.type === "file-url") {
          return { type: "resource_link", uri: p.url, name: `attachment-${i}` };
        }
        return { type: "text", text: `[Unsupported tool content: ${p.type}]` };
      });
      if (aborted) content.unshift({ type: "text", text: "Tool aborted" });
      return { content, isError: failed };
    }
  }
}
