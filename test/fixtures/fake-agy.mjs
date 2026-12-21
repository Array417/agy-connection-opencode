#!/usr/bin/env node
// A stand-in for `agy`, so the bridge can be tested without quota.
//   fake-agy models            -> model list like `agy models`
//   fake-agy acp [flags…]      -> ACP stdio server
// Sessions persist in $FAKE_AGY_STATE/<id>.json, so session/resume works across
// processes. The last text block of a prompt picks the behaviour:
//   CALL <tool> <json>  ask permission, call the tool through the session's MCP
//                       server (the bridge's shim), reply "RESULT:<text>"
//   RECALL              reply with every earlier prompt text (and blocks sent before
//                       this one, e.g. a checkpoint), joined by " | "
//   SYSTEM              reply with the systemPrompt.append it was given
//   HANG                never answer, ignore cancel
//   /compact            reset the transcript, reply "compacted"
//   anything else       reply "ECHO:<text>"
// After each normal turn it reports usage_update.used = transcript chars * $FAKE_AGY_SCALE.
// session/fork copies a live or saved session's transcript and system prompt (a new
// systemPrompt.append replaces it). It appends its params to $FAKE_FORK_LOG, waits
// $FAKE_SLOW_FORK ms, and fails when $FAKE_NO_FORK is set. The config value "slow"
// takes 300 ms to set.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cmd = process.argv[2];
if (cmd === "models") {
  console.log("Fetching available models...");
  for (const l of ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-neon-low\tGemini 4 Neon (Low)", "fake-orchestrator\tFake Orchestrator"]) console.log(l);
  process.exit(0);
}
if (cmd !== "acp") { console.error(`fake-agy: unsupported command ${cmd}`); process.exit(2); }
// --agent opencode-search: the web search relay (one session, no worker per session).
const SEARCH = process.argv.includes("opencode-search");
if (!SEARCH && !process.argv.includes("--process-per-session")) process.exit(2);

const STATE = process.env.FAKE_AGY_STATE ?? "/tmp/fake-agy-state";
const SCALE = Number(process.env.FAKE_AGY_SCALE ?? 1);
mkdirSync(STATE, { recursive: true });
const live = new Map(); // id -> { transcript, system, mcp, config }
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let nextId = 1;
const pending = new Map();
const cancelled = new Set();

const file = (id) => join(STATE, `${id}.json`);
const save = (id, s) => writeFileSync(file(id), JSON.stringify({ transcript: s.transcript, system: s.system }));
const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

function ask(method, params) {
  const id = `fake-${nextId++}`;
  out({ jsonrpc: "2.0", id, method, params });
  return new Promise((r) => pending.set(id, r));
}

/** Minimal MCP client over the stdio server the bridge configured. */
function startMcp(server) {
  const env = { ...process.env };
  for (const { name, value } of server.env ?? []) env[name] = value;
  if (process.env.FAKE_BAD_TOKEN) env.AGY_BRIDGE_TOKEN = "incorrect";
  const p = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let n = 1;
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  const call = (method, params) => new Promise((r) => {
    const id = n++;
    waiting.set(id, r);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const ready = call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy" } });
  return { name: server.name, proc: p, call: async (m, prm) => { await ready; return call(m, prm); } };
}

function open(id, params, s) {
  const prev = live.get(id);
  prev?.mcp?.proc.kill();
  const server = (params.mcpServers ?? [])[0];
  s.mcp = server ? startMcp(server) : undefined;
  s.system = params._meta?.antigravity?.systemPrompt?.append ?? s.system ?? "";
  s.config ??= { model: "gemini-4-neon", thought_level: "high" };
  live.set(id, s);
  save(id, s);
}

async function prompt(params) {
  const id = params.sessionId;
  const s = live.get(id);
  if (!s) throw { code: -32602, message: `unknown session ${id}` };
  const texts = params.prompt.filter((b) => b.type === "text").map((b) => b.text);
  const images = params.prompt.filter((b) => b.type === "image").length;
  const last = texts[texts.length - 1] ?? "";
  cancelled.delete(id);

  if (last === "FAIL_PROMPT") throw new Error("prompt rejected");
  if (last === "RATE_LIMIT") throw { code: 429, message: "rate limited", data: { resetAt: "2030-01-01T00:00:00Z" } };
  if (last === "HANG") return new Promise(() => {});
  if (last === "SLOW") await new Promise((resolve) => setTimeout(resolve, 300));
  if (last === "/compact") {
    s.transcript = ["[compacted]"];
    save(id, s);
    say(id, "compacted");
    update(id, { sessionUpdate: "usage_update", used: 10, size: 1048576 });
    return { stopReason: "end_turn" };
  }

  if (SEARCH && last !== "HANG") {
    if (last !== "NO_SEARCH") {
      update(id, { sessionUpdate: "tool_call", toolCallId: "s1", name: "search_web", kind: "search", status: "in_progress", rawInput: { query: last } });
      update(id, { sessionUpdate: "tool_call_update", toolCallId: "s1", name: "search_web", kind: "search", status: "completed" });
    }
    say(id, `Results for ${last} via ${s.config.model}/${s.config.thought_level} [1][2].\n\nSources:\n`);
    say(id, `- [1] [example.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA)\n`);
    say(id, `- [2] [docs.example.org](https://docs.example.org/page)\n- [3] [again](https://docs.example.org/page)\n`);
    return { stopReason: "end_turn" };
  }

  let reply;
  if (last.startsWith("PERMISSION ")) {
    const { kind, server, tool, sessionId } = JSON.parse(last.slice(11));
    const perm = await ask("session/request_permission", {
      sessionId: sessionId ?? id,
      toolCall: { kind, rawInput: { ServerName: server ?? s.mcp.name, ToolName: tool } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    });
    reply = perm.outcome.optionId;
  } else if (last.startsWith("CALL ")) {
    const [, tool, ...rest] = last.split(" ");
    const args = JSON.parse(rest.join(" ") || "{}");
    const rawInput = { ServerName: s.mcp?.name, ToolName: tool, Arguments: args };
    update(id, { sessionUpdate: "tool_call", toolCallId: "t1", name: "call_mcp_tool", title: last, kind: "execute", status: "pending", rawInput });
    const perm = await ask("session/request_permission", {
      sessionId: id,
      toolCall: { toolCallId: "t1", name: "call_mcp_tool", kind: "execute", title: `MCP Tool ${tool}`, rawInput },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    });
    if (perm?.outcome?.optionId !== "allow") reply = "DENIED";
    else {
      const r = await s.mcp.call("tools/call", { name: tool, arguments: args });
      if (cancelled.has(id)) return { stopReason: "cancelled" };
      reply = tool === "inspect-result" ? JSON.stringify(r.result)
        : `RESULT:${r.result?.content?.map((c) => c.text).join("") ?? JSON.stringify(r.error)}`;
    }
  } else if (last.startsWith("Call lookup twice ")) {
    const call = async (name, args) => {
      const response = await s.mcp.call("tools/call", { name, arguments: args });
      return response.result.content[0].text;
    };
    // Like agy 1.5.30: MCP calls run one at a time, even when the model batches them.
    const markers = [await call("lookup", { key: "a" }), await call("lookup", { key: "b" })];
    reply = await call("confirm", { markers });
  } else if (last.includes("marker") && last.includes("Reply only")) {
    reply = (s.transcript[0] ?? last).match(/Remember the marker ([A-Z-]+)/)?.[1] ?? "unknown";
  } else if (last.startsWith("IMAGE ")) {
    // Like agy's generate_image: saved under the data dir's brain/<session>/, no path in ACP.
    const name = last.slice(6);
    const rawInput = { ImageName: name, Prompt: "test" };
    update(id, { sessionUpdate: "tool_call", toolCallId: "g1", name: "generate_image", status: "in_progress", rawInput });
    const dir = join(homedir(), ".gemini", "antigravity-cli", "brain", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}_${Date.now()}.jpg`), "fake image");
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "g1", name: "generate_image", status: "completed", rawInput });
    reply = "image done";
  } else if (last === "RECALL") reply = [...s.transcript, ...texts.slice(0, -1)].join(" | "); // incl. a checkpoint sent with this prompt
  else if (last === "SYSTEM") reply = s.system;
  else if (last === "RESOURCE") reply = params.prompt.filter((b) => b.type === "resource").map((b) => b.resource.text ?? b.resource.blob).join("|");
  else if (last === "CONFIG") reply = `${s.config.model}/${s.config.thought_level}`;
  else reply = `ECHO:${last}${images ? ` [${images} image]` : ""}`;

  s.transcript.push(...texts);
  save(id, s);
  update(id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  say(id, reply);
  update(id, { sessionUpdate: "usage_update", used: s.transcript.join("").length * SCALE, size: s.config.model === "small" ? 100 : 1048576 });
  // Recorded aggregate from a Gemini Neon turn that called an MCP tool.
  const usage = last.startsWith("CALL ")
    ? { inputTokens: 4491, outputTokens: 143, cachedReadTokens: 2853, cachedWriteTokens: 0, thoughtTokens: 83, totalTokens: 7487 }
    : { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  return { stopReason: "end_turn", usage };
}

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: {
    loadSession: true, promptCapabilities: { image: true, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, fork: {} },
    _meta: { antigravity: { systemPrompt: { append: !process.env.FAKE_NO_APPEND } } },
  }, agentInfo: { name: "fake-agy" } }),
  "session/new": (p) => {
    const id = `fake-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    open(id, p, { transcript: [] });
    return { sessionId: id };
  },
  "session/resume": (p) => {
    if (!existsSync(file(p.sessionId))) throw { code: -32602, message: "no such session" };
    open(p.sessionId, p, JSON.parse(readFileSync(file(p.sessionId), "utf8")));
    return {};
  },
  "session/fork": async (p) => {
    if (process.env.FAKE_FORK_LOG) appendFileSync(process.env.FAKE_FORK_LOG, JSON.stringify(p) + "\n");
    if (process.env.FAKE_SLOW_FORK) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_SLOW_FORK)));
    if (process.env.FAKE_NO_FORK) throw { code: -32603, message: "fork unavailable" };
    const source = live.get(p.sessionId) ?? (existsSync(file(p.sessionId)) ? JSON.parse(readFileSync(file(p.sessionId), "utf8")) : undefined);
    if (!source) throw { code: -32002, message: `Session not found: ${p.sessionId}` };
    const id = `fake-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    open(id, p, { transcript: [...source.transcript], system: source.system });
    return { sessionId: id };
  },
  "session/close": (p) => {
    if (process.env.FAKE_CLOSE_FILE && live.has(p.sessionId)) writeFileSync(process.env.FAKE_CLOSE_FILE, p.sessionId);
    live.get(p.sessionId)?.mcp?.proc.kill();
    live.delete(p.sessionId);
    return {};
  },
  "session/set_config_option": async (p) => {
    const s = live.get(p.sessionId);
    if (p.value === "slow") await new Promise((resolve) => setTimeout(resolve, 300));
    if (p.value === "fail-once" && !s.failedEffort) {
      s.failedEffort = true;
      throw new Error("effort unavailable");
    }
    if (p.configId === "thought_level" && s.config.model.includes("orchestrator")) throw { code: -32602, message: "no such option" };
    s.config[p.configId] = p.value;
    if (p.value === "broken") throw new Error("model switch failed");
    return { configOptions: Object.entries(s.config).map(([id, currentValue]) => ({ id, currentValue })) };
  },
  "session/prompt": prompt,
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { pending.get(m.id)?.(m.result); pending.delete(m.id); return; }
  if (m.method === "session/cancel") { cancelled.add(m.params.sessionId); return; }
  const h = handlers[m.method];
  if (process.env.FAKE_STALL === m.method) return;
  if (!h) { if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: m.method } }); return; }
  try { out({ jsonrpc: "2.0", id: m.id, result: (await h(m.params)) ?? null }); }
  catch (e) { out({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: e.message ?? String(e), data: e.data } }); }
});
process.stdin.on("close", () => process.exit(0));
