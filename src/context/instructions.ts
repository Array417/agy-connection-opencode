/** Set by the plugin's model.request hook: "primary" | "compaction" | "title" | "generate". */
export const KIND_HEADER = "x-agy-bridge-kind";
/** Set by the plugin's model.request hook: the OpenCode variant, used as agy's thought level. */
export const VARIANT_HEADER = "x-agy-bridge-variant";

type SystemPart = { type: "text"; text: string; metadata?: Record<string, unknown> };

/**
 * parts[0] is OpenCode's resolved agent role, or its default prompt when the
 * agent has none. It is always dropped and replaced by `role` (the resolved
 * agent's own system text), so no prompt text has to be recognised.
 */
export function agySystem(parts: SystemPart[], role?: string): SystemPart[] {
  const head: SystemPart[] = role ? [{ type: "text", text: role }] : [];
  return head.concat(parts.slice(1).flatMap(part => {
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
  }));
}
