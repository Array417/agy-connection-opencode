// The provider against test/fixtures/fake-agy.mjs: no agy, no quota.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER, VARIANT_HEADER } from "../dist/history.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs");
chmodSync(fake, 0o755);
const dir = mkdtempSync(join(tmpdir(), "agy-fake-test-"));
process.env.FAKE_AGY_STATE = join(dir, "fake-state");
const logs = [];
const base = { agyPath: fake, appDataDir: false, stateFile: join(dir, "sessions.json"), log: (m) => logs.push(m) };
// Each distinct settings object gets its own host (= its own agy process).
const providerWith = (extra) => createAntigravity({ ...base, ...extra });

const READ = { type: "function", name: "read", description: "Read a file.", inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } };
const txt = (t) => [{ type: "text", text: t }];
let results = 0;
const ok = (name) => { results++; console.log(`PASS ${name}`); };

/** One OpenCode turn: run tool calls locally until the model stops. */
async function turn(lm, { key, history, system = "SYS-A", text, content, variant, signal }) {
  const prompt = [{ role: "system", content: system }, ...history, { role: "user", content: content ?? txt(text) }];
  const headers = { "x-opencode-session-id": key, [KIND_HEADER]: "primary", ...(variant ? { [VARIANT_HEADER]: variant } : {}) };
  let out = "", reasoning = "", calls = 0, finish, error;
  for (let step = 0; step < 5; step++) {
    const { stream } = await lm.doStream({ prompt, tools: [READ], headers, abortSignal: signal });
    const tcs = [];
    for await (const p of stream) {
      if (p.type === "text-delta") out += p.delta;
      else if (p.type === "reasoning-delta") reasoning += p.delta;
      else if (p.type === "tool-call") tcs.push(p);
      else if (p.type === "finish") finish = p.finishReason.unified;
      else if (p.type === "error") error = p.error;
    }
    if (finish !== "tool-calls") break;
    calls += tcs.length;
    prompt.push({ role: "assistant", content: tcs.map((c) => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) })) });
    prompt.push({ role: "tool", content: tcs.map((c) => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: `contents of ${JSON.parse(c.input).filePath}` } })) });
  }
  history.push({ role: "user", content: content ?? txt(text) }, { role: "assistant", content: [{ type: "text", text: out }] });
  return { out, reasoning, calls, finish, error };
}

// 1. Tool round trip through the MCP shim, held call released with OpenCode's result.
const p1 = providerWith({});
const lm = p1.languageModel("gemini-4-neon");
const h1 = [];
let r = await turn(lm, { key: "s1", history: h1, text: 'CALL read {"filePath":"/x"}' });
assert.equal(r.calls, 1);
assert.match(r.out, /RESULT:contents of \/x/);
ok("tool round trip");

const permissionHistory = [];
for (const request of [
  { server: "opencode_deadbeef", tool: "read" },
  { server: "opencode", tool: "read" },
  { tool: "undeclared" },
  { sessionId: "unknown", tool: "read" },
  ...["read", "search", "think"].map(kind => ({ kind, server: "other", tool: "read" })),
]) {
  const result = await turn(lm, { key: "permissions", history: permissionHistory, text: `PERMISSION ${JSON.stringify(request)}` });
  assert.equal(result.out, "deny", JSON.stringify(request));
}
ok("deny foreign servers, undeclared tools and unknown sessions");

// 2. System prompt and tool schemas reach agy via systemPrompt.append.
r = await turn(lm, { key: "s1", history: h1, text: "SYSTEM" });
assert.match(r.out, /SYS-A/);
assert.match(r.out, /Tools from the `opencode` MCP server/);
assert.match(r.out, /### read/);
ok("system prompt + tool schemas appended");

// 3. Effort from the variant header.
r = await turn(lm, { key: "s1", history: h1, text: "CONFIG", variant: "low" });
assert.equal(r.out, "gemini-4-neon/low");
ok("variant -> thought level");

// 4. Restart: a new host (new agy process) resumes the same agy session, nothing replayed.
const store = JSON.parse(readFileSync(base.stateFile, "utf8"));
const keyFor = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const sharedKey = keyFor("s1", process.cwd());
store[keyFor("s1", process.cwd(), "gemini-4-neon")] = store[sharedKey];
delete store[sharedKey];
writeFileSync(base.stateFile, JSON.stringify(store));
const p2 = providerWith({ idleMs: 299_000 });
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: h1, text: "RECALL" });
assert.match(r.out, /CALL read/);
assert.ok(!r.out.includes("conversation-checkpoint"));
assert.ok(logs.some((l) => l.includes("resumed acp")));
ok("resume a legacy per-model session after restart");

// 5. Only missed turns are replayed, without reasoning.
h1.push({ role: "user", content: txt("my fruit is MANGO") }, { role: "assistant", content: [{ type: "text", text: "noted" }] });
h1.push({ role: "assistant", content: [{ type: "reasoning", text: "hidden-thought" }, { type: "tool-call", toolName: "read", input: { filePath: "/fruit" } }] });
h1.push({ role: "tool", content: [{ type: "tool-result", toolName: "read", output: { type: "text", value: "fruit-result" } }] });
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: h1, text: "RECALL" });
assert.match(r.out, /conversation-checkpoint[\s\S]*MANGO[\s\S]*noted[\s\S]*\/fruit[\s\S]*fruit-result/);
assert.doesNotMatch(r.out, /hidden-thought/);
assert.equal(r.out.match(/CALL read/g)?.length, 1);
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: h1, text: "RECALL" });
assert.equal(r.out.match(/MANGO/g)?.length, 1);
ok("incremental checkpoint includes tools, skips reasoning and avoids duplicates");

// 6. Undo/edit: rebuild from the edited history.
const edited = [{ role: "user", content: txt("codeword KIWI") }, { role: "assistant", content: [{ type: "text", text: "ok" }] }];
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: edited, text: "RECALL" });
assert.match(r.out, /KIWI/);
assert.ok(!r.out.includes("CALL read"));
assert.ok(logs.some((l) => l.includes("history diverged")));
ok("divergence restarts with edited history");

// 7. Config change (agent switch) resumes the same session with the new prompt.
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: edited, system: "SYS-B", text: "SYSTEM" });
assert.match(r.out, /SYS-B/);
assert.ok(logs.some((l) => l.includes("config changed")));
ok("agent switch resumes with new system prompt");

// 8. Proactive compaction: over compactAt, agy's /compact runs before the turn.
const p3 = providerWith({ compactAt: 60 });
const h3 = [];
await turn(p3.languageModel("gemini-4-neon"), { key: "s3", history: h3, text: "x".repeat(80) });
r = await turn(p3.languageModel("gemini-4-neon"), { key: "s3", history: h3, text: "RECALL" });
assert.match(r.reasoning, /Compacting agy's context/);
assert.match(r.reasoning, /done in/);
assert.match(r.out, /\[compacted\]/);
assert.ok(!r.reasoning.includes("compacted"), "compaction's own output is not shown");
r = await turn(p3.languageModel("gemini-4-neon"), { key: "s3", history: h3, text: "ECHO" });
assert.ok(!r.reasoning.includes("Compacting"), "occupancy is unknown right after a compaction");
ok("proactive compaction");

// 9. Cancel: agy ignores it -> process stopped after the grace period; next turn resumes.
const p4 = providerWith({ cancelGraceMs: 300 });
const h4 = [];
await turn(p4.languageModel("gemini-4-neon"), { key: "s4", history: h4, text: "hello" });
const ac = new AbortController();
setTimeout(() => ac.abort(), 200);
const started = Date.now();
r = await turn(p4.languageModel("gemini-4-neon"), { key: "s4", history: h4, text: "HANG", signal: ac.signal });
assert.ok(r.error, "stuck turn ends with an error once agy is stopped");
assert.ok(Date.now() - started < 5000);
assert.ok(logs.some((l) => l.includes("did not stop")));
r = await turn(p4.languageModel("gemini-4-neon"), { key: "s4", history: h4, text: "RECALL" });
assert.match(r.out, /hello/);
ok("forced stop after cancel, then resume");

// 10. Shutdown stops the process; the host starts again on demand.
await p4.shutdown();
r = await turn(p4.languageModel("gemini-4-neon"), { key: "s4", history: h4.slice(0, 2), text: "ping" });
assert.equal(r.out, "ECHO:ping");
ok("shutdown and restart");

let cwd = dir;
const isolated = providerWith({ idleMs: 290_000, resolveCwd: async () => cwd });
const main = isolated.languageModel("gemini-4-neon");
const history = [];
await turn(main, { key: "shared", history, text: "private" });
for (const [key, model, path] of [
  ["other", main, dir],
  ["shared", main, dirname(dir)],
]) {
  cwd = path;
  const result = await turn(model, { key, history: [], text: "RECALL" });
  assert.equal(result.out, "");
}
cwd = dir;
assert.equal((await turn(main, { key: "shared", history, text: "RECALL" })).out, "private");
const other = isolated.languageModel("fake-orchestrator");
const shared = { key: "shared", history };
assert.match((await turn(other, { ...shared, text: "CONFIG" })).out, /^fake-orchestrator\//);
assert.equal((await turn(other, { ...shared, text: "RECALL" })).out, "private | RECALL | CONFIG");
assert.match((await turn(main, { ...shared, text: "CONFIG", variant: "high" })).out, /^gemini-4-neon\/high$/);
assert.equal((await turn(main, { ...shared, text: "RECALL" })).out, "private | RECALL | CONFIG | RECALL | CONFIG");
ok("isolated workspaces and sessions; native model round trip without checkpoints");

process.env.FAKE_BAD_TOKEN = "1";
const bad = providerWith({ idleMs: 280_000 });
r = await turn(bad.languageModel("gemini-4-neon"), { key: "bad", history: [], text: "CALL read {}" });
delete process.env.FAKE_BAD_TOKEN;
assert.equal(r.calls, 0);
assert.match(r.out, /unauthorized MCP bridge call/);
ok("incorrect socket token denied before tool execution");

process.env.FAKE_NO_APPEND = "1";
const unsupported = providerWith({ idleMs: 270_000 });
await assert.rejects(turn(unsupported.languageModel("gemini-4-neon"), { key: "unsupported", history: [], text: "test" }), /systemPrompt.append/);
delete process.env.FAKE_NO_APPEND;
ok("unsupported system prompt extension refused");

for (const p of [p1, p2, p3, p4, isolated, bad, unsupported]) await p.shutdown();
console.log(`fake: ${results} PASS`);
