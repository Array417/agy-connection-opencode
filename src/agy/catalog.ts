// Model catalog from `agy models`: IDs like `gemini-4-neon-high` become a base
// model (`gemini-4-neon`) with effort variants (`low`, `medium`, `high`, …).
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AgyModel { id: string; name: string }
export interface CatalogModel { id: string; name: string; variants: string[] }

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_AGE_MS = 24 * 60 * 60_000;
const OUTPUT_LIMIT = 65_536;

/** agy 1.5.23's list, used until `agy models` has answered once. */
export const FALLBACK: AgyModel[] = [
  "gemini-4-neon-high|Gemini 4 Neon (High)", "gemini-4-neon-xhigh|Gemini 4 Neon (XHigh)",
  "gemini-4-neon-medium|Gemini 4 Neon (Medium)", "gemini-4-neon-low|Gemini 4 Neon (Low)",
  "gemini-4-carbon-medium|Gemini 4 Carbon (Medium)", "gemini-4-carbon-high|Gemini 4 Carbon (High)",
  "gemini-4-carbon-low|Gemini 4 Carbon (Low)", "gemini-4-hydrogen-high|Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh|Gemini 4 Hydrogen (XHigh)", "gemini-4-hydrogen-medium|Gemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low|Gemini 4 Hydrogen (Low)", "gemini-pro-orchestrator-neon|Orchestrator (Neon)",
  "gemini-pro-orchestrator|Orchestrator (Carbon)", "gemini-pro-orchestrator-argon|Orchestrator (Argon)",
  "claude-opus-5-5-low|Claude Opus 5.5 (Low)", "claude-opus-5-5-medium|Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-high|Claude Opus 5.5 (High)", "claude-sonnet-5-5-low|Claude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium|Claude Sonnet 5.5 (Medium)", "claude-sonnet-5-5-high|Claude Sonnet 5.5 (High)",
].map((s) => { const [id, name] = s.split("|"); return { id, name }; });

/** `gemini-4-neon-high` -> { base: "gemini-4-neon", effort: "high" }. */
export function splitId(id: string): { base: string; effort?: string } {
  const i = id.lastIndexOf("-");
  const suffix = i > 0 ? id.slice(i + 1) : "";
  return EFFORTS.includes(suffix) ? { base: id.slice(0, i), effort: suffix } : { base: id };
}

export function group(models: AgyModel[]): CatalogModel[] {
  const byBase = new Map<string, CatalogModel>();
  for (const m of models) {
    const { base, effort } = splitId(m.id);
    let entry = byBase.get(base);
    if (!entry) {
      entry = { id: base, name: effort ? m.name.replace(/\s*\([^)]*\)\s*$/, "") : m.name, variants: [] };
      byBase.set(base, entry);
    }
    if (effort && !entry.variants.includes(effort)) entry.variants.push(effort);
  }
  // Effort order low -> max, so OpenCode's variant cycling goes up.
  for (const e of byBase.values()) e.variants.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  return [...byBase.values()];
}

export function parseAgyModels(stdout: string): AgyModel[] {
  const out: AgyModel[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^([a-z0-9][a-z0-9._-]*)\t+(.+)$/i.exec(line.trim());
    if (m) out.push({ id: m[1], name: m[2].trim() });
  }
  return out;
}

export function runAgyModels(agyPath = "agy", timeoutMs = 30_000): Promise<AgyModel[]> {
  return new Promise((resolve, reject) => {
    execFile(agyPath, ["models"], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return reject(err);
      const models = parseAgyModels(stdout);
      models.length ? resolve(models) : reject(new Error("agy models listed no models"));
    });
  });
}

export function readCache(file: string): { savedAt: number; models: AgyModel[] } | undefined {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    return typeof c.savedAt === "number" && Array.isArray(c.models) && c.models.length ? c : undefined;
  } catch { return undefined; }
}

export function writeCache(file: string, models: AgyModel[]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ savedAt: Date.now(), models }, null, 1));
}

export const isStale = (savedAt: number) => Date.now() - savedAt > MAX_AGE_MS;

/** OpenCode Model.Info for one base model. */
// Until agy reports a window (usage_update.size), assume 1M like OpenCode's Claude
// Agent provider. OpenCode treats 0 as no window and never compacts automatically.
const UNKNOWN_WINDOW = 1_000_000;

export function toModelInfo(providerID: string, m: CatalogModel, context = UNKNOWN_WINDOW) {
  return {
    id: m.id,
    modelID: m.id,
    providerID,
    name: m.name,
    family: m.id.split("-").slice(0, 2).join("-"),
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: m.variants.map((id) => ({ id })),
    time: { released: 0 },
    cost: [], // subscription quota, no per-token price
    status: "active",
    enabled: true,
    // Only usage_update.size reports the window; turn usage sums internal calls.
    limit: { context, output: OUTPUT_LIMIT },
  };
}
