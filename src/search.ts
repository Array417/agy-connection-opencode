// OpenCode web search provider backed by agy's Google `search_web`.
// Like OpenCode's Claude Agent search: a throwaway agy session whose agent has
// only `search_web`, outside any project. agy's ACP stream does not include the
// raw results, so the model's digest is returned as the first result's content
// and its cited links as the results.
import { tmpdir } from "node:os";
import { DEFAULT_APP_DATA_DIR, killGroup, spawnAgy } from "./agy/process.js";
import { JsonRpcPeer } from "./agy/jsonrpc.js";
import { spawnError } from "./language-model/agy-error.js";

export const SEARCH_AGENT = "opencode-search";
const REDIRECT = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//;

export interface SearchResult {
  url: string;
  title?: string;
  content?: string;
  time: { published?: number };
}

export interface SearchOptions {
  agyPath?: string;
  appDataDir?: string | false;
  /** agy model, optionally with effort: "gemini-4-neon:low" (default). */
  model?: string;
  timeoutMs?: number;
  log?: (m: string) => void;
  /** Turns Google's grounding redirect into the target URL. Default: one HTTP request without following. */
  resolve?: (url: string) => Promise<string>;
}

export async function search(query: string, opts: SearchOptions = {}, signal?: AbortSignal): Promise<SearchResult[]> {
  const log = opts.log ?? (() => {});
  const [model, effort = "low"] = (opts.model ?? "gemini-4-neon:low").split(":");
  const args = ["acp", "--agent", SEARCH_AGENT, "--disable-telemetry"];
  const dataDir = opts.appDataDir ?? DEFAULT_APP_DATA_DIR;
  if (dataDir) args.push("--app-data-dir", dataDir);
  const proc = spawnAgy(opts.agyPath, args);
  proc.stderr!.resume();
  const stop = () => { if (proc.pid) killGroup(proc.pid, "SIGKILL"); };
  const acp = new JsonRpcPeer(proc.stdout!, proc.stdin!, log);
  proc.once("error", e => acp.close(spawnError(e)));
  let text = "";
  let searched = false;
  acp.onNotification("session/update", (p) => {
    const u = p?.update;
    if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
    if (u?.sessionUpdate === "tool_call" && u.name === "search_web") searched = true;
  });
  // search_web needs no permission; refuse anything that would.
  acp.onRequest("session/request_permission", (p) => {
    log(`search: refused permission for ${p?.toolCall?.title ?? p?.toolCall?.name}`);
    const opt = p?.options?.find((o: any) => o.kind === "reject_once");
    return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
  });

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const limit = opts.timeoutMs ?? 90_000;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`agy did not finish the web search within ${limit / 1000} s`)), limit);
    onAbort = () => reject(signal?.reason ?? new Error("web search aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  stopped.catch(() => {}); // only the race below reports it
  try {
    signal?.throwIfAborted();
    const turn = (async () => {
      await acp.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      // The search reads no files, so it runs outside the project.
      const { sessionId } = await acp.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      await acp.request("session/set_config_option", { sessionId, configId: "model", value: model });
      await acp.request("session/set_config_option", { sessionId, configId: "thought_level", value: effort });
      return acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: query }] });
    })();
    turn.catch(() => {}); // after a timeout or abort, the stopped process rejects it
    const result = await Promise.race([turn, stopped]);
    if (result?.stopReason !== "end_turn") throw new Error(`agy web search ended with ${result?.stopReason}`);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    stop();
  }
  if (!searched) throw new Error("agy finished without searching the web");
  const results = parse(text);
  if (!results.length) throw new Error("agy's web search returned no sources");
  const resolve = opts.resolve ?? resolveRedirect;
  const targets = new Map<string, string>();
  await Promise.all(results.map(async (r) => {
    if (!REDIRECT.test(r.url)) return;
    const target = await resolve(r.url).catch(() => r.url);
    targets.set(r.url, target);
    r.url = target;
  }));
  // The digest cites the same links; long redirect tokens would only cost context.
  if (results[0].content) results[0].content = results[0].content.replace(/https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[^\s)]+/g, (u) => targets.get(u) ?? u);
  log(`search: ${results.length} sources for ${JSON.stringify(query)}`);
  return results;
}

/** Cited markdown links become results; the whole digest rides on the first, which says so. */
export function parse(text: string): SearchResult[] {
  const seen = new Set<string>();
  const found: SearchResult[] = [];
  for (const [, title, url] of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    if (seen.has(url)) continue;
    seen.add(url);
    found.push({ url, title: title.trim(), time: {} });
  }
  const digest = text.trim();
  if (found.length && digest) {
    found[0] = { ...found[0], title: `Summary of all results below, written by agy (top source: ${found[0].title})`, content: digest };
  }
  return found;
}

async function resolveRedirect(url: string): Promise<string> {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
  const target = response.headers.get("location");
  return target && /^https?:\/\//.test(target) ? target : url;
}
