// The provider against test/fixtures/fake-agy.mjs: no agy, no quota.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravity } from "../dist/index.js";
import { INSTRUCTIONS_OPTION, KIND_HEADER, VARIANT_HEADER } from "../dist/context/instructions.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs");
chmodSync(fake, 0o755);
const dir = mkdtempSync(join(tmpdir(), "agy-fake-test-"));
process.env.FAKE_AGY_STATE = join(dir, "fake-state");
process.env.FAKE_FORK_LOG = join(dir, "forks.jsonl");
const logs = [];
const base = { agyPath: fake, appDataDir: false, stateFile: join(dir, "sessions.json"), log: (m) => logs.push(m) };
// Each distinct settings object gets its own host (= its own agy process).
const providerWith = (extra) => createAntigravity({ ...base, ...extra });

const READ = { type: "function", name: "read", description: "Read a file.", inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } };
const txt = (t) => [{ type: "text", text: t }];
let results = 0;
const ok = (name) => { results++; console.log(`PASS ${name}`); };

/** One OpenCode turn: run tool calls locally until the model stops. */
async function turn(lm, { key, history, system = "SYS-A", text, content, variant, signal, tools = [READ], kind = "primary", providerOptions }) {
  const prompt = [{ role: "system", content: system }, ...history, { role: "user", content: content ?? txt(text) }];
  const headers = { "x-opencode-session-id": key, [KIND_HEADER]: kind, ...(variant ? { [VARIANT_HEADER]: variant } : {}) };
  let out = "", reasoning = "", calls = 0, finish, error;
  const usage = [];
  for (let step = 0; step < 5; step++) {
    const { stream } = await lm.doStream({ prompt, tools, headers, abortSignal: signal, providerOptions });
    const tcs = [];
    for await (const p of stream) {
      if (p.type === "text-delta") out += p.delta;
      else if (p.type === "reasoning-delta") reasoning += p.delta;
      else if (p.type === "tool-call") tcs.push(p);
      else if (p.type === "finish") {
        finish = p.finishReason.unified;
        usage.push(p.usage);
      }
      else if (p.type === "error") error = p.error;
    }
    if (finish !== "tool-calls") break;
    calls += tcs.length;
    prompt.push({ role: "assistant", content: tcs.map((c) => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) })) });
    prompt.push({ role: "tool", content: tcs.map((c) => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: `contents of ${JSON.parse(c.input).filePath}` } })) });
  }
  history.push({ role: "user", content: content ?? txt(text) }, { role: "assistant", content: [{ type: "text", text: out }] });
  return { out, reasoning, calls, finish, error, usage };
}

// 1. Tool round trip through the MCP shim, held call released with OpenCode's result.
const p1 = providerWith({});
const lm = p1.languageModel("gemini-4-neon");
const h1 = [];
let r = await turn(lm, { key: "s1", history: h1, text: 'CALL read {"filePath":"/x"}' });
assert.equal(r.calls, 1);
assert.match(r.out, /RESULT:contents of \/x/);
ok("tool round trip");
assert.equal(r.usage.length, 2);
const [intermediate, final] = r.usage;
assert.equal(intermediate.inputTokens.total, undefined);
assert.equal(intermediate.outputTokens.total, undefined);
// Several model calls: input is agy's context occupancy (usage_update.used), not the
// sum of every call's context; output and the log still cover the whole turn.
const context = 'CALL read {"filePath":"/x"}'.length;
const shown = final.inputTokens;
assert.equal(shown.total, context);
assert.equal(shown.noCache + shown.cacheRead + shown.cacheWrite, context, "OpenCode sums these");
assert.equal(shown.cacheRead, Math.floor(context * 2853 / 7344));
assert.deepEqual(final.outputTokens, { total: 143, text: 60, reasoning: 83 });
assert.equal(final.raw.inputTokens, 4491);
assert.equal(final.raw.totalTokens, 7487);
assert.equal(logs.filter(line => line.includes("cache hit 38.85% (2853/7344 input tokens)")).length, 1);
const single = await turn(lm, { key: "single-call", history: [], text: "hello" });
assert.deepEqual(single.usage[0].inputTokens, { total: 10, noCache: undefined, cacheRead: undefined, cacheWrite: undefined });
ok("report context occupancy, whole-turn output and cache hit rate once after tool continuation");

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
const systemBefore = r.out;
ok("system prompt + tool schemas appended");

for (const kind of ["primary", "compaction", "generate"]) {
  const captured = kind === "primary" ? "" : `SAVED-${kind}`;
  const providerOptions = { antigravity: { [INSTRUCTIONS_OPTION]: captured } };
  const { out } = await turn(lm, { key: `snapshot-${kind}`, history: [], text: "SYSTEM", kind, providerOptions });
  assert.doesNotMatch(out, /SYS-A/);
  if (kind === "primary") assert.match(out, /### read/);
  else assert.ok(out.includes(captured));
}
ok("primary, compaction and one-off generate prefer the captured instructions, including an empty snapshot");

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
r = await turn(p2.languageModel("gemini-4-neon"), { key: "s1", history: h1, text: "SYSTEM" });
assert.equal(r.out, systemBefore);
ok("resumed system prompt is unchanged, so provider prompt caches stay valid");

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

{
  const other = { ...READ, name: "inspect" };
  const conversation = { key: "tool-order", history: [], text: "SYSTEM" };
  const original = await turn(lm, { ...conversation, tools: [READ, other] });
  const start = logs.length;
  const reordered = await turn(lm, { ...conversation, tools: [other, READ] });
  assert.equal(reordered.out, original.out);
  assert.ok(!logs.slice(start).some(line => /close acp|resumed acp|new acp/.test(line)));
  const removed = await turn(lm, conversation);
  assert.doesNotMatch(removed.out, /### inspect/);
  assert.ok(logs.slice(start).some(line => line.includes("config changed")));
  ok("tool reordering stays warm but removed tools trigger reconfiguration");
}

{
  const key = "offline-edit";
  const history = [];
  await turn(lm, { key, history, text: "OLD" });
  await p1.shutdown();
  const start = logs.length;
  history[0].content = txt("NEW");
  history.length = 1;
  const rebuilt = await turn(lm, { key, history, text: "RECALL" });
  assert.match(rebuilt.out, /NEW/);
  assert.doesNotMatch(rebuilt.out, /OLD/);
  assert.ok(!logs.slice(start).some(line => /resumed acp|resume failed/.test(line)));
  ok("edited history after shutdown skips obsolete ACP resume");

  await p1.shutdown();
  const state = JSON.parse(readFileSync(base.stateFile, "utf8"));
  state[keyFor(key, process.cwd())].acpId = "missing-session";
  writeFileSync(base.stateFile, JSON.stringify(state));
  const fallback = await turn(lm, { key, history, text: "RECALL" });
  assert.ok(logs.some(line => line.includes("resume failed")));
  assert.match(fallback.out, /conversation-checkpoint[\s\S]*NEW/);
  ok("failed resume restores history into the new session");
}

{
  // Another provider replaced agy's last reply: agy must not keep its own answer.
  const key = "replaced-reply";
  const history = [];
  await turn(lm, { key, history, text: "pick a database" });
  history[1].content = [{ type: "text", text: "ECHO:pick " }, { type: "text", text: "a database\n" }];
  const start = logs.length;
  await turn(lm, { key, history, text: "same reply, other chunks" });
  assert.ok(!logs.slice(start).some(line => line.includes("history diverged")), "chunking alone is not a new reply");
  history[3].content = txt("OTHER_REPLY: PostgreSQL");
  const rebuilt = await turn(lm, { key, history, text: "RECALL" });
  assert.match(rebuilt.out, /^<conversation-checkpoint>[\s\S]*OTHER_REPLY: PostgreSQL/);
  assert.ok(logs.slice(start).some(line => line.includes("history diverged")));
  ok("a replaced last reply rebuilds the session");
}

{
  // OpenCode's compaction request runs in agy's main session, without tools.
  const key = "compaction";
  const history = [];
  await turn(lm, { key, history, text: "pick a database" });
  const summarize = await turn(lm, { key, history: [...history], text: "SUMMARIZE the conversation", kind: "compaction", tools: [READ] });
  assert.equal(summarize.out, "ECHO:SUMMARIZE the conversation");
  assert.equal(summarize.calls, 0);
  ok("a compaction request is answered by agy without tools");

  // The next turn starts with OpenCode's summary, so agy gets a new session with it.
  const start = logs.length;
  const compacted = [{ role: "user", content: txt("SUMMARY-MARKER: chose PostgreSQL") }, ...history.slice(-2)];
  const after = await turn(lm, { key, history: compacted, text: "RECALL" });
  assert.ok(logs.slice(start).some(line => line.includes("history diverged")));
  assert.match(after.out, /^<conversation-checkpoint>[\s\S]*SUMMARY-MARKER: chose PostgreSQL/);
  ok("after compaction a new session is caught up with the summary");
}

{
  // A screenshot sent while another model answered still reaches agy when it takes over.
  const image = { type: "file", mediaType: "image/png", filename: "shot.png", data: "iVBORw0KGgo=" };
  const history = [
    { role: "user", content: [{ type: "text", text: "look at this" }, image] },
    { role: "assistant", content: txt("OTHER_REPLY: a button") },
  ];
  const r = await turn(lm, { key: "checkpoint-files", history, text: "what colour is it" });
  assert.equal(r.out, "ECHO:what colour is it [1 image]");
  ok("checkpoint keeps missed user attachments");
}

// OpenCode "generate" (e.g. /goal's reviewer, code mode's llm()): a fork of the idle
// main session, or else a one-off session with the history as a checkpoint.
const generate = (model, key, history, text) => turn(model, { key, history: [...history], text, kind: "generate" });
const logged = (start, text) => logs.slice(start).some(line => line.includes(text));
const forks = () => readFileSync(process.env.FAKE_FORK_LOG, "utf8").trim().split("\n").map(line => JSON.parse(line));
/** A generate request with only a system prompt and one user message (code mode's llm()). */
async function stateless(model, key) {
  const headers = { [KIND_HEADER]: "generate", ...(key ? { "x-opencode-session-id": key } : {}) };
  const { stream } = await model.doStream({ prompt: [{ role: "system", content: "SYS-G" }, { role: "user", content: txt("SYSTEM") }], headers });
  let text = "";
  for await (const p of stream) if (p.type === "text-delta") text += p.delta;
  return text;
}

{
  // (a) The idle main session is forked: agy's own context, no checkpoint, no tools,
  // the main session's system prompt, and the main session is left as it was.
  const key = "generate";
  const history = [];
  await turn(lm, { key, history, text: "Remember GOAL-MARKER" });
  const mainSystem = (await turn(lm, { key, history, text: "SYSTEM" })).out;
  const saved = readFileSync(base.stateFile, "utf8");
  const start = logs.length;
  const judged = await generate(lm, key, history, "RECALL");
  assert.equal(judged.out, "Remember GOAL-MARKER | SYSTEM");
  assert.equal(judged.calls, 0);
  assert.ok(logged(start, "generate: forked from") && logged(start, "close acp (fork finished)"));
  const request = forks().at(-1);
  assert.deepEqual(request.mcpServers, []);
  assert.equal(request._meta?.antigravity?.systemPrompt, undefined, "the fork keeps the main session's system prompt");
  assert.equal((await generate(lm, key, history, "SYSTEM")).out, mainSystem);
  assert.equal(readFileSync(base.stateFile, "utf8"), saved, "the fork is not saved");
  const after = await turn(lm, { key, history, text: "RECALL" });
  assert.equal(after.out, "Remember GOAL-MARKER | SYSTEM");
  assert.ok(!logs.slice(start).some(line => /history diverged|config changed|close acp \((idle|deleted)/.test(line)));
  ok("generate forks the idle main session: native context, its system prompt, no tools, main session unchanged");

  // (f) Turns another model answered reach the fork as a checkpoint before the request.
  const caughtUp = [...history, { role: "user", content: txt("OTHER-Q") }, { role: "assistant", content: txt("OTHER-A") }];
  const s2 = logs.length;
  const late = await generate(lm, key, caughtUp, "RECALL");
  assert.ok(logged(s2, "forked from") && logged(s2, "(catch-up)"));
  assert.match(late.out, /^Remember GOAL-MARKER \| SYSTEM \| RECALL \| <conversation-checkpoint>[\s\S]*OTHER-Q[\s\S]*OTHER-A[\s\S]*<\/conversation-checkpoint>$/);
  assert.doesNotMatch(late.out.slice(late.out.indexOf("<conversation-checkpoint>")), /GOAL-MARKER/);
  ok("a fork of a session another model continued gets the missed turns as a checkpoint");

  // (j) Code mode's llm() with a session ID: nothing of the conversation, so no fork.
  const s3 = logs.length;
  assert.equal(await stateless(lm, key), "SYS-G");
  assert.ok(logged(s3, "generate: one-shot (history diverged)"));
  // (d) Code mode's llm() may send no session ID.
  assert.equal(await stateless(lm), "SYS-G");
  assert.ok(logged(s3, "generate: one-shot (no session ID)"));
  ok("stateless generate requests run in a one-off session with their own system prompt");

  // (k) A deleted OpenCode session has nothing to fork.
  await p1.remove(key);
  const s4 = logs.length;
  const orphan = await generate(lm, key, history, "RECALL");
  assert.match(orphan.out, /^<conversation-checkpoint>[\s\S]*GOAL-MARKER/);
  assert.ok(logged(s4, "generate: one-shot (no main session)"));
  ok("generate for a deleted session runs in a one-off session");
}

{
  // (c) Diverged history: the fork would carry the wrong conversation.
  const key = "generate-diverged";
  const history = [];
  await turn(lm, { key, history, text: "first" });
  await turn(lm, { key, history, text: "second" });
  const edit = (i, text) => history.map((m, j) => j === i ? { ...m, content: txt(text) } : m);
  for (const [why, edited] of [
    ["user message edited", edit(0, "EDITED")],
    ["last reply replaced by another model", edit(3, "OTHER_REPLY")],
    ["earlier reply edited, user messages unchanged", edit(1, "EDITED_REPLY")],
  ]) {
    const start = logs.length;
    const r = await generate(lm, key, edited, "RECALL");
    assert.ok(logged(start, "generate: one-shot (history diverged)"), why);
    assert.match(r.out, /^<conversation-checkpoint>/, why);
  }
  const start = logs.length;
  await turn(lm, { key, history, text: "RECALL" });
  assert.ok(!logged(start, "history diverged"), "side requests leave the main session alone");
  ok("generate with diverged history runs in a one-off session");
}

{
  // (b) A turn waiting for OpenCode's tool result is busy: no fork, and no waiting
  // (code mode's llm() may come from that very tool).
  const key = "generate-busy";
  const history = [];
  await turn(lm, { key, history, text: "hello" });
  const prompt = [{ role: "system", content: "SYS-A" }, ...history, { role: "user", content: txt('CALL read {"filePath":"/busy"}') }];
  const headers = { "x-opencode-session-id": key, [KIND_HEADER]: "primary" };
  const calls = [];
  for await (const p of (await lm.doStream({ prompt, tools: [READ], headers })).stream) if (p.type === "tool-call") calls.push(p);
  const start = logs.length;
  const side = await generate(lm, key, history, "RECALL");
  assert.ok(logged(start, "generate: one-shot (main session busy)"));
  assert.match(side.out, /^<conversation-checkpoint>/);
  prompt.push({ role: "assistant", content: calls.map(c => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) })) });
  prompt.push({ role: "tool", content: calls.map(c => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: "busy-result" } })) });
  let out = "";
  for await (const p of (await lm.doStream({ prompt, tools: [READ], headers })).stream) if (p.type === "text-delta") out += p.delta;
  assert.equal(out, "RESULT:busy-result");
  history.push(...prompt.slice(-3), { role: "assistant", content: txt(out) });

  // (h) A turn still setting up (lease taken, no prompt yet) is busy too.
  const pending = turn(lm, { key, history: [...history], text: "slow setup", variant: "slow" });
  await new Promise(resolve => setTimeout(resolve, 100));
  const s2 = logs.length;
  await generate(lm, key, history, "RECALL");
  assert.ok(logged(s2, "generate: one-shot (main session busy)"));
  assert.equal((await pending).out, "ECHO:slow setup");
  ok("generate does not fork or wait for a busy main session");
}

{
  // (g) After a failed and after a cancelled turn the main session can be forked again;
  // after a cancel agy was stopped, so the fork comes from the saved session.
  const key = "generate-after";
  const history = [];
  await turn(lm, { key, history, text: "hello" });
  const failed = await turn(lm, { key, history, text: "FAIL_PROMPT" });
  assert.ok(failed.error);
  let start = logs.length;
  await generate(lm, key, history, "RECALL");
  assert.ok(logged(start, "generate: forked from"), "after an error");

  const pc = providerWith({ cancelGraceMs: 300 });
  const cancelled = [];
  await turn(pc.languageModel("gemini-4-neon"), { key: "generate-cancel", history: cancelled, text: "hello" });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  assert.ok((await turn(pc.languageModel("gemini-4-neon"), { key: "generate-cancel", history: cancelled, text: "HANG", signal: ac.signal })).error);
  start = logs.length;
  const r = await generate(pc.languageModel("gemini-4-neon"), "generate-cancel", cancelled, "RECALL");
  assert.ok(logged(start, "generate: forked from"), "after a cancel");
  assert.match(r.out, /^hello \| /);
  await pc.shutdown();
  ok("generate forks again after a failed or cancelled main turn, also from a closed session");
}

{
  // (e) When session/fork fails, the request still succeeds in a one-off session.
  process.env.FAKE_NO_FORK = "1";
  const pf = providerWith({ idleMs: 298_000 });
  const history = [];
  await turn(pf.languageModel("gemini-4-neon"), { key: "no-fork", history, text: "Remember NOFORK-MARKER" });
  delete process.env.FAKE_NO_FORK;
  const start = logs.length;
  const r = await generate(pf.languageModel("gemini-4-neon"), "no-fork", history, "RECALL");
  assert.ok(logged(start, "generate: one-shot (fork failed"));
  assert.match(r.out, /^<conversation-checkpoint>[\s\S]*NOFORK-MARKER/);
  await pf.shutdown();
  ok("a failed fork falls back to a one-off session");
}

{
  // (i) The main session is held only while agy copies it, not while the fork answers.
  process.env.FAKE_SLOW_FORK = "300";
  const ps = providerWith({ idleMs: 297_000 });
  const model = ps.languageModel("gemini-4-neon");
  const history = [];
  await turn(model, { key: "slow-fork", history, text: "hello" });
  delete process.env.FAKE_SLOW_FORK;
  const t0 = Date.now();
  const side = generate(model, "slow-fork", history, "SLOW").then(() => Date.now() - t0);
  await new Promise(resolve => setTimeout(resolve, 50));
  const main = turn(model, { key: "slow-fork", history, text: "next" }).then(() => Date.now() - t0);
  const [sideMs, mainMs] = await Promise.all([side, main]);
  assert.ok(mainMs >= 250, `the main turn waited for session/fork (${mainMs} ms)`);
  assert.ok(mainMs < sideMs, `the main turn did not wait for the fork's answer (${mainMs} vs ${sideMs} ms)`);
  await ps.shutdown();
  ok("the main session is held during session/fork only");
}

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
const bridgeDirs = () => readdirSync(tmpdir()).filter(f => f.startsWith("agy-opencode-")).length;
const dirsBefore = bridgeDirs();
await p4.shutdown();
assert.equal(bridgeDirs(), dirsBefore - 1, "shutdown removes the socket/tools directory");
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

// A running turn holds the session: later turns queue, an aborted waiter leaves, other sessions run.
const slow = turn(main, { key: "lease", history: [], text: "SLOW" });
await new Promise(resolve => setTimeout(resolve, 50));
const waiting = new AbortController();
const abandoned = turn(other, { key: "lease", history: [], text: "skip", signal: waiting.signal });
await new Promise(resolve => setImmediate(resolve));
waiting.abort();
await assert.rejects(abandoned, { name: "AbortError" });
let finished = false;
const queued = turn(other, { key: "lease", history: [], text: "CONFIG" }).then(result => {
  finished = true;
  return result;
});
assert.equal((await turn(main, { key: "parallel", history: [], text: "ping" })).out, "ECHO:ping");
assert.equal(finished, false);
assert.equal((await slow).out, "ECHO:SLOW");
assert.match((await queued).out, /^fake-orchestrator\//);
ok("session lease queues turns, lets aborted waiters leave and runs other sessions");

// Tool results continue the held turn; a new user message cancels calls OpenCode abandoned.
const headers = { "x-opencode-session-id": "held", [KIND_HEADER]: "primary" };
const input = { role: "user", content: txt("CALL read {}") };
const pendingStep = async () => {
  const { stream } = await main.doStream({ headers, prompt: [input], tools: [READ] });
  let call;
  for await (const part of stream) if (part.type === "tool-call") call = part;
  assert.ok(call);
  return call;
};
const resume = part => main.doStream({ headers, tools: [READ], prompt: [input, { role: "tool", content: [part] }] });
let call = await pendingStep();
const result = { type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "done" } };
await assert.rejects(resume({ ...result, toolCallId: "wrong" }), /unexpected tool result/);
let answer = "";
for await (const part of (await resume(result)).stream) if (part.type === "text-delta") answer += part.delta;
assert.equal(answer, "RESULT:done");
call = await pendingStep();
const next = await Promise.race([
  turn(other, { key: "held", history: [input], text: "CONFIG" }),
  new Promise((_, reject) => setTimeout(() => reject(new Error("blocked by abandoned tool call")), 3000)),
]);
assert.match(next.out, /^fake-orchestrator\//);
await assert.rejects(resume({ ...result, toolCallId: call.toolCallId }), /no pending tool calls/);
assert.ok(logs.some(line => line.includes("abandoned tool calls; cancelling")));
ok("tool continuation; a new user message cancels abandoned tool calls instead of waiting forever");

// Abort listeners from every step of a turn are removed when the turn ends.
const steps = new AbortController();
let added = 0, removed = 0;
const add = steps.signal.addEventListener.bind(steps.signal), remove = steps.signal.removeEventListener.bind(steps.signal);
steps.signal.addEventListener = (...args) => { if (args[0] === "abort") added++; return add(...args); };
steps.signal.removeEventListener = (...args) => { if (args[0] === "abort") removed++; return remove(...args); };
await turn(main, { key: "listeners", history: [], text: 'CALL read {"filePath":"/y"}', signal: steps.signal });
assert.equal(added, 1, "one listener per turn and signal");
assert.equal(removed, 1);
ok("abort listeners are removed when the turn ends");

const recovery = { key: "recovery", history: [] };
await turn(main, { ...recovery, text: "remember" });
await assert.rejects(turn(isolated.languageModel("broken"), { ...recovery, text: "bad" }), /model switch failed/);
assert.match((await turn(main, { ...recovery, text: "CONFIG" })).out, /^gemini-4-neon\//);
await assert.rejects(turn(main, { ...recovery, text: "CONFIG", variant: "fail-once" }), /effort unavailable/);
assert.match((await turn(main, { ...recovery, text: "CONFIG", variant: "fail-once" })).out, /\/fail-once$/);
ok("failed model switches reselect the prior model; failed effort can be retried");

const before = statSync(base.stateFile);
const committed = readFileSync(base.stateFile, "utf8");
const failed = await turn(main, { ...recovery, history: [...recovery.history], text: "FAIL_PROMPT" });
assert.match(failed.error.message, /prompt rejected/);
assert.equal(readFileSync(base.stateFile, "utf8"), committed);
assert.equal((await turn(main, { ...recovery, text: "RECALL" })).out, "remember | CONFIG | CONFIG");
assert.notEqual(statSync(base.stateFile).ino, before.ino);
assert.equal(statSync(base.stateFile).mode & 0o777, 0o600);
ok("failed prompt leaves history intact; successful turn replaces private state atomically");

const small = isolated.languageModel("small");
const limited = { key: "small-window", history: [] };
await turn(small, { ...limited, text: "s".repeat(80) });
assert.match((await turn(small, { ...limited, text: "RECALL" })).out, /\[compacted\]/);
const changing = { key: "switch-window", history: [] };
await turn(main, { ...changing, text: "s".repeat(80) });
assert.match((await turn(small, { ...changing, text: "RECALL" })).out, /\[compacted\]/);
ok("compact at 80% of a smaller reported context window");

const files = { key: "files", history: [] };
const dataText = { type: "file", mediaType: "text/plain", data: new URL("data:text/plain,hello%20world") };
const dataB64 = { type: "file", mediaType: "text/plain", data: new URL(`data:text/plain;base64,${Buffer.from("plain b64").toString("base64")}`) };
r = await turn(main, { ...files, content: [dataText, dataB64, { type: "text", text: "RESOURCE" }] });
assert.equal(r.out, "hello world|plain b64");
ok("percent-encoded and base64 data: URLs");

const corruptState = join(dir, "corrupt.json");
writeFileSync(corruptState, "{not json");
const corrupt = providerWith({ stateFile: corruptState });
assert.equal((await turn(corrupt.languageModel("gemini-4-neon"), { key: "corrupt", history: [], text: "hi" })).out, "ECHO:hi");
assert.ok(readdirSync(dir).some(f => f.startsWith("corrupt.json.corrupt-")));
assert.ok(JSON.parse(readFileSync(corruptState, "utf8")));
await corrupt.shutdown();
const valid = JSON.parse(readFileSync(corruptState, "utf8"));
writeFileSync(corruptState, JSON.stringify({ ...valid, broken: null, bad: { ...Object.values(valid)[0], fingerprints: "bad" } }));
assert.equal((await turn(corrupt("gemini-4-neon"), { key: "other", history: [], text: "ok" })).out, "ECHO:ok");
const repaired = JSON.parse(readFileSync(corruptState, "utf8"));
assert.deepEqual(repaired[Object.keys(valid)[0]], Object.values(valid)[0]);
assert.equal(Object.keys(repaired).length, 2);
await corrupt.shutdown();
ok("invalid entries do not break unrelated sessions");

// Only the temporary filename exceeds NAME_MAX, so failure follows session/new.
process.env.FAKE_CLOSE_FILE = join(dir, "closed");
const failedCommit = providerWith({ stateFile: join(dir, "s".repeat(240)) });
await assert.rejects(turn(failedCommit("gemini-4-neon"), { key: "failed", history: [], text: "no" }), /ENAMETOOLONG/);
assert.match(readFileSync(process.env.FAKE_CLOSE_FILE, "utf8"), /^fake-/);
await failedCommit.shutdown();
delete process.env.FAKE_CLOSE_FILE;
ok("failed state commit closes the new ACP session");

const logFile = join(dir, "bridge.log");
const publicLog = join(dir, "public.log");
writeFileSync(publicLog, "original");
chmodSync(publicLog, 0o644);
for (const file of [logFile, dir, publicLog]) {
  const debug = providerWith({ log: undefined, logFile: file, cwd: dir });
  const reply = await turn(debug("gemini-4-neon"), { key: "debug", history: [], text: 'CALL read {"filePath":"private-input"}' });
  assert.equal(reply.out, "RESULT:contents of private-input");
  await debug.shutdown();
}
assert.equal(readFileSync(publicLog, "utf8"), "original");
assert.equal(statSync(logFile).mode & 0o777, 0o600);
const debugText = readFileSync(logFile, "utf8");
assert.match(debugText, /cache hit/);
assert.ok(!debugText.includes(dir) && !debugText.includes("private-input"));
ok("private debug log and nonfatal write errors");
ok("damaged state file is set aside instead of failing every turn");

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

// generate_image: agy's own tool; the bridge shows where agy saved the image.
const realHome = process.env.HOME;
process.env.HOME = join(dir, "home"); // fake agy and the bridge both resolve ~/.gemini from HOME
const imaging = providerWith({ idleMs: 260_000 });
const opencodeImage = { type: "function", name: "generate_image", description: "OpenCode image tool", inputSchema: { type: "object", properties: {} } };
const { stream: imageStream } = await imaging.languageModel("gemini-4-neon").doStream({
  prompt: [{ role: "user", content: txt("SYSTEM") }], tools: [READ, opencodeImage],
  headers: { "x-opencode-session-id": "image-tools", [KIND_HEADER]: "primary" },
});
let imageSystem = "";
for await (const p of imageStream) if (p.type === "text-delta") imageSystem += p.delta;
assert.match(imageSystem, /### read/);
assert.doesNotMatch(imageSystem, /### generate_image|OpenCode image tool/, "OpenCode's generate_image is hidden from agy");
r = await turn(imaging.languageModel("gemini-4-neon"), { key: "image", history: [], text: "IMAGE blue_square" });
process.env.HOME = realHome;
assert.equal(r.calls, 0, "agy runs generate_image itself, not through OpenCode");
assert.match(r.reasoning, new RegExp(`agy generated an image: ${join(dir, "home", ".gemini", "antigravity-cli", "brain")}/fake-[^/]+/blue_square_\\d+\\.jpg`));
assert.equal(r.out, "image done");
await imaging.shutdown();
ok("generate_image runs in agy and its saved path is shown");

// Web search provider: a throwaway search_web session, cited links as results.
const { search } = await import("../dist/search.js");
const searchOpts = { agyPath: fake, appDataDir: false, resolve: async (url) => url.replace(/^https:\/\/vertexaisearch.*\/AAA$/, "https://example.com/real") };
const found = await search("bun release", { ...searchOpts, log: base.log });
assert.ok(!logs.some(line => line.includes("bun release")));
assert.deepEqual(found.map((x) => x.url), ["https://example.com/real", "https://docs.example.org/page"]);
assert.match(found[0].title, /^Summary of all results below, written by agy \(top source: example\.com\)/);
assert.match(found[0].content, /Results for bun release via gemini-4-neon\/low/);
assert.match(found[0].content, /\[example\.com\]\(https:\/\/example\.com\/real\)/);
assert.doesNotMatch(found[0].content, /vertexaisearch/);
assert.deepEqual(found[1], { url: "https://docs.example.org/page", title: "docs.example.org", time: {} });
assert.match((await search("q", { ...searchOpts, model: "claude-sonnet-5-5:medium" }))[0].content, /claude-sonnet-5-5\/medium/);
await assert.rejects(search("NO_SEARCH", searchOpts), /without searching the web/);
await assert.rejects(search("HANG", { ...searchOpts, timeoutMs: 300 }), /within 0.3 s/);
const abort = new AbortController();
setTimeout(() => abort.abort(new Error("user stopped")), 200);
await assert.rejects(search("HANG", searchOpts, abort.signal), /user stopped/);
ok("web search: cited sources, resolved redirects, model choice, no-search, timeout and abort");

for (const p of [p1, p2, p3, p4, isolated, bad, unsupported]) await p.shutdown();
console.log(`fake: ${results} PASS`);
