import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";
import { fingerprints } from "../dist/context/fingerprint.js";
import { rpcError } from "../dist/language-model/agy-error.js";
import { toMcpResult } from "../dist/tools/result.js";
import { toModelInfo } from "../dist/agy/catalog.js";

const dir = mkdtempSync(join(tmpdir(), "agy-roadmap-"));
process.env.FAKE_AGY_STATE = join(dir, "fake");
const logs = [];
const stateFile = join(dir, "state.json");
const metricsFile = join(dir, "metrics.jsonl");
const options = {
  stateFile, metricsFile, cwd: dir, log: line => logs.push(line),
  agyPath: fileURLToPath(new URL("fixtures/fake-agy.mjs", import.meta.url)),
};
const entries = () => Object.values(JSON.parse(readFileSync(stateFile, "utf8")));
const text = (role, value) => ({ role, content: [{ type: "text", text: value }] });
const user = value => text("user", value);
const tools = [{ type: "function", name: "inspect-result", inputSchema: { type: "object" } }];
const request = (provider, id, prompt) => provider.languageModel("gemini-4-neon").doGenerate({
  headers: { [KIND_HEADER]: "primary", "x-opencode-session-id": id }, tools, prompt,
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let provider = createAntigravity(options, dir);
try {
  const first = user("SECRET-MARKER");
  const history = [first, text("assistant", "ECHO:SECRET-MARKER")];
  let reloads = 0;
  const off = provider.onWindowChange(() => reloads++);
  await request(provider, "child", [first]);
  assert.equal(reloads, 1);
  const model = { id: "gemini-4-neon", name: "test", variants: [] };
  assert.equal(toModelInfo("agy", model, provider.contextWindow(model.id)).limit.context, 1048576);
  off();
  await provider.idle("child", true, true);
  await provider.shutdown();
  provider = createAntigravity(options, dir);
  await request(provider, "child", [...history, user("NEXT")]);
  assert.ok(!logs.some(l => l.includes("resumed acp") || l.includes("close acp")));
  await provider.idle("child", false, true);
  assert.ok(logs.some(l => l.includes("subagent finished")));
  assert.equal(entries().length, 1);
  await request(provider, "child", [...history, user("NEXT"), text("assistant", "ECHO:NEXT"), user("RECALL")]);
  assert.ok(logs.some(l => l.includes("resumed acp")));
  await provider.idle("child", false, false);
  assert.equal(logs.filter(l => l.includes("close acp")).length, 1);
  await provider.remove("child");
  assert.equal(entries().length, 0);
  await provider.shutdown();
  console.log("PASS reload handoff, context window, background, child retirement, resume and deletion");

  provider = createAntigravity({ ...options, streamTimeoutMs: 350, cancelGraceMs: 50 });
  await request(provider, "edit", [first]);
  await request(provider, "edit", [...history, user("second")]);
  const previous = entries()[0].acpId;
  await request(provider, "edit", [first, text("assistant", "edited"), user("second"), user("RECALL")]);
  assert.notEqual(entries()[0].acpId, previous);
  const tool = value => ({ role: "tool", content: [{ type: "tool-result", toolCallId: "t", toolName: "x", output: { type: "text", value } }] });
  assert.notDeepEqual(fingerprints([first, tool("one")]), fingerprints([first, tool("two")]));
  await provider.shutdown();
  await provider.remove("edit");
  assert.equal(entries().length, 0);
  console.log("PASS assistant and tool edits and deletion after shutdown");

  const active = request(provider, "delete-busy", [user("SLOW")]);
  const queued = request(provider, "delete-busy", [user("queued")]);
  const settled = Promise.allSettled([active, queued]);
  for (let i = 0; i < 100 && !entries().length; i++) await wait(10);
  assert.equal(entries().length, 1);
  await provider.remove("delete-busy");
  const [, queuedResult] = await settled;
  assert.equal(queuedResult.status, "rejected");
  assert.match(queuedResult.reason.message, /deleted/);
  assert.equal(entries().length, 0);
  console.log("PASS deleted session cannot be recreated by a queued turn");

  const call = user("CALL inspect-result {}");
  const step = await request(provider, "tool", [call]);
  const { toolCallId, toolName } = step.content.find(c => c.type === "tool-call");
  await wait(450); // longer than streamTimeoutMs; tool approval is still pending
  const output = { type: "content", value: [
    { type: "image-data", mediaType: "image/png", data: "AQ==" },
    { type: "file-data", mediaType: "application/pdf", data: "Ag==" },
  ] };
  const result = { type: "tool-result", toolName, toolCallId, output, providerOptions: { antigravity: { toolError: true } } };
  const media = user("Attached media from tool result:");
  media.content.push({ type: "file", mediaType: "image/jpeg", data: "Aw==" });
  const response = await request(provider, "tool", [call, { role: "tool", content: [result] }, media]);
  const mcp = JSON.parse(response.content.find(c => c.type === "text").text);
  assert.equal(mcp.isError, true);
  assert.equal(mcp.content[0].data, "AQ==");
  assert.equal(mcp.content[1].resource.blob, "Ag==");
  assert.equal(mcp.content[2].data, "Aw==");
  assert.match(toMcpResult({ type: "text", value: "x" }, { toolAborted: true }).content[0].text, /aborted/);
  assert.ok(toMcpResult({ type: "execution-denied" }).isError);
  console.log("PASS MCP media, error metadata and slow tool excluded from inactivity timeout");

  await assert.rejects(request(provider, "rate", [user("RATE_LIMIT")]), { code: "RATE_LIMITED", resetAt: "2030-01-01T00:00:00Z" });
  for (const [message, code] of [["quota exceeded", "QUOTA_EXCEEDED"], ["not logged in", "AUTH_REQUIRED"],
    ["service unavailable", "SERVICE_OVERLOADED"], ["unknown model", "MODEL_UNAVAILABLE"]]) {
    assert.equal(rpcError({ message }, "session/prompt").code, code);
  }
  await assert.rejects(request(provider, "timeout", [user("HANG")]), { code: "TIMEOUT" });
  await provider.shutdown();
  for (const method of ["initialize", "session/new"]) {
    process.env.FAKE_STALL = method;
    provider = createAntigravity({ ...options, startupTimeoutMs: 500, requestTimeoutMs: 200 });
    await assert.rejects(request(provider, "stall", [first]), { code: "TIMEOUT", message: new RegExp(method) });
    await provider.shutdown();
  }
  delete process.env.FAKE_STALL;
  provider = createAntigravity({ ...options, agyPath: join(dir, "missing") });
  await assert.rejects(request(provider, "missing", [first]), { code: "CLI_NOT_FOUND" });
  console.log("PASS authentication, rate limit, quota, startup, control and stream timeouts");

  // A generate side request (e.g. /goal's reviewer) is not an agent turn and stays out of the metrics.
  await provider.shutdown();
  provider = createAntigravity(options, dir);
  await request(provider, "judged", [user("hello")]);
  const rowsBefore = readFileSync(metricsFile, "utf8");
  const start = logs.length;
  const generate = (id, prompt) => provider.languageModel("gemini-4-neon").doGenerate({ headers: { [KIND_HEADER]: "generate", "x-opencode-session-id": id }, prompt });
  await generate("child", [user("judge")]); // deleted above: one-off session
  await generate("judged", [user("hello"), text("assistant", "ECHO:hello"), user("judge")]); // fork of the main session
  for (const path of ["generate: one-shot", "generate: forked from"]) assert.ok(logs.slice(start).some(line => line.includes(path)), path);
  assert.equal(readFileSync(metricsFile, "utf8"), rowsBefore, "generate requests write no metrics");

  const raw = readFileSync(metricsFile, "utf8");
  assert.doesNotMatch(raw, /SECRET|inspect-result|marker|AGY_BRIDGE|sessionId|AQ==/i);
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.slice(0, 3).map(row => row.mode), ["cold", "warm", "resume"]);
  assert.ok(rows[2].resumeMs > 0);
  assert.ok(rows.some(r => r.toolReturnMs[0] >= 350 && r.toolRoundTripMs[0] >= r.toolReturnMs[0]));
  assert.ok(rows.some(r => r.outcome === "error"));
  const report = execFileSync(process.execPath, ["dist/metrics/report.js", metricsFile], { encoding: "utf8" });
  assert.match(report, /p95Ms/);
  assert.match(report, /TTFT/);
  console.log("PASS private passive metrics and percentile report");
} finally {
  await provider.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
