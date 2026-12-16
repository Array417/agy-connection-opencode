// The plugin serves this provider through `aisdk` hooks and tags primary requests.
import { appendFileSync } from "node:fs";
import { AgyHost, type AgyOptions } from "./agy/host.js";
import { AgyLanguageModel } from "./language-model/model.js";

export interface AntigravitySettings extends AgyOptions {
  /** Append debug logs to this file. Also settable with AGY_BRIDGE_LOG. */
  logFile?: string;
  /** The plugin must resolve the session directory. Only standalone callers use cwd. */
  resolveCwd?: (sessionID: string) => Promise<string | undefined>;
}

// Several provider instances in one process must share one agy process and
// one view of each session.
const hosts = new Map<string, AgyHost>();

export function createAntigravity(settings: AntigravitySettings = {}) {
  const logFile = settings.logFile ?? process.env.AGY_BRIDGE_LOG;
  const log = settings.log ?? (logFile ? (m: string) => appendFileSync(logFile, `${new Date().toISOString()} ${m}\n`) : undefined);
  const { log: _l, resolveCwd, ...rest } = settings;
  const hostKey = JSON.stringify(rest);
  let host = hosts.get(hostKey);
  if (!host) hosts.set(hostKey, (host = new AgyHost({ agent: "opencode-bridge", ...rest, log })));
  const cwd = async (sessionID: string) => {
    const dir = resolveCwd ? await resolveCwd(sessionID) : settings.cwd ?? process.cwd();
    if (!dir?.trim()) throw new Error("antigravity: cannot resolve session directory");
    return dir;
  };

  const languageModel = (modelId: string) => new AgyLanguageModel(modelId, host, cwd);
  return Object.assign((modelId: string) => languageModel(modelId), {
    specificationVersion: "v3" as const,
    languageModel,
    chat: languageModel,
    textEmbeddingModel: () => { throw new Error("antigravity: embeddings not supported"); },
    embeddingModel: () => { throw new Error("antigravity: embeddings not supported"); },
    imageModel: () => { throw new Error("antigravity: images not supported"); },
    /** Stops the agy process (plugin unload). It starts again on the next turn. */
    shutdown: () => host.shutdown(),
  });
}
