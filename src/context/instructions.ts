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
