// The plugin serves this provider through `aisdk` hooks and tags primary requests.
import { appendFileSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { AgyHost, type AgyOptions } from "./agy/host.js";
import { AgyLanguageModel } from "./language-model/model.js";
import { attach } from "./agy/lifecycle.js";

export interface AntigravitySettings extends AgyOptions {
  providerID?: string;
  /** Append debug logs to this file. Also settable with AGY_BRIDGE_LOG. */
  logFile?: string;
  /** The plugin must resolve the session directory. Only standalone callers use cwd. */
  resolveCwd?: (sessionID: string) => Promise<string | undefined>;
}

// Several provider instances in one process must share one agy process and
// one view of each session.
const hosts = new Map<string, AgyHost>();

function appendLog(file: string, message: string) {
  const fd = openSync(file, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.geteuid?.()) throw new Error("unsafe log file");
    appendFileSync(fd, `${new Date().toISOString()} ${message}\n`);
  } finally {
    closeSync(fd);
  }
}

export function createAntigravity(settings: AntigravitySettings = {}, pluginDirectory?: string) {
  const logFile = settings.logFile ?? process.env.AGY_BRIDGE_LOG;
  const log = settings.log ?? (logFile ? (message: string) => appendLog(logFile, message) : undefined);
  const { log: _l, resolveCwd, ...rest } = settings;
  const config = { agent: "opencode-bridge", ...rest, logFile, log };
  const lease = pluginDirectory == null ? undefined : attach(pluginDirectory, config);
  const hostKey = JSON.stringify(config);
  const host = lease?.host ?? hosts.get(hostKey) ?? new AgyHost(config);
  if (!lease) hosts.set(hostKey, host);
  const cwd = async (sessionID: string) => {
    const dir = resolveCwd ? await resolveCwd(sessionID) : settings.cwd ?? process.cwd();
    if (!dir?.trim()) throw new Error("antigravity: cannot resolve session directory");
    return dir;
  };

  const languageModel = (modelId: string) => new AgyLanguageModel(modelId, host, cwd, settings.providerID);
  return Object.assign((modelId: string) => languageModel(modelId), {
    specificationVersion: "v3" as const,
    log: host.log,
    languageModel,
    chat: languageModel,
    textEmbeddingModel: () => { throw new Error("antigravity: embeddings not supported"); },
    embeddingModel: () => { throw new Error("antigravity: embeddings not supported"); },
    imageModel: () => { throw new Error("antigravity: images not supported"); },
    idle: (id: string, background: boolean, child: boolean) => host.idle(id, background, child),
    remove: (id: string) => host.remove(id),
    contextWindow: (model: string) => host.windows.get(model),
    onWindowChange(callback: () => void) {
      host.windowListeners.add(callback);
      return () => host.windowListeners.delete(callback);
    },
    shutdown: lease?.release ?? (() => host.shutdown()),
  });
}
