/** Set by the plugin's model.request hook: "primary" | "compaction" | "title" | "generate". */
export const KIND_HEADER = "x-agy-bridge-kind";
/** Set by the plugin's model.request hook: the OpenCode variant, used as agy's thought level. */
export const VARIANT_HEADER = "x-agy-bridge-variant";
export const INSTRUCTIONS_OPTION = "agyInstructions";

type SystemPart = { type: "text"; text: string; metadata?: Record<string, unknown> };

// Unlike a built-in provider, we may run after plugins have already added
// system parts. OpenCode marks its original instructions with their sources.
export function agySystem(parts: SystemPart[], role?: string): string {
  const tail = parts.slice(1);
  const instructions: string[] = [];
  let sourced = false;
  for (const part of tail) {
    const meta = part.metadata?.experimental;
    if (!meta || typeof meta !== "object" || !("instructions" in meta)) continue;
    const sources = meta.instructions;
    if (!Array.isArray(sources) || !sources.every(s => typeof s?.key === "string" && typeof s.text === "string")) {
      instructions.push(part.text);
      continue;
    }
    sourced = true;
    // Never restore stale text if an earlier hook edited the instructions in place.
    if (sources.map(s => s.text).join("\n\n") !== part.text) {
      instructions.push(part.text);
      continue;
    }
    for (const source of sources) {
      if (source.key !== "core/date" && source.key !== "core/environment") instructions.push(source.text);
    }
  }
  const texts = sourced ? instructions : tail.map(part => part.text);
  return [role, ...texts].filter(Boolean).join("\n\n");
}
