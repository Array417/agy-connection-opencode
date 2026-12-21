// No agy, no quota: history planning and request refusal.
import assert from "node:assert/strict";
import { agySystem, KIND_HEADER } from "../dist/context/instructions.js";
import { COMPACTION_MARKER, checkpoint, hashUser, plan, transcript } from "../dist/context/history.js";
import { createAntigravity } from "../dist/index.js";
import { EventQueue } from "../dist/agy/session.js";
import { toStream, toUsage } from "../dist/language-model/stream.js";

// A late call belongs to the next step; never batch across intervening text.
{
  const queue = new EventQueue();
  const call = id => queue.push({ type: "tool-call", id, name: "lookup", input: {} });
  async function step() {
    const parts = [];
    for await (const part of toStream(queue, [], () => {}, () => {})) {
      if (part.type === "tool-call") parts.push(part.toolCallId);
      if (part.type === "text-delta") parts.push(part.delta);
      if (part.type === "finish") parts.push(part.finishReason.unified);
    }
    return parts;
  }
  const first = step();
  call("a");
  call("b");
  await new Promise(resolve => setImmediate(resolve));
  call("c");
  queue.push({ type: "text", delta: "between" });
  call("d");
  assert.deepEqual(await first, ["a", "b", "tool-calls"]);
  assert.deepEqual(await step(), ["c", "tool-calls"]);
  assert.deepEqual(await step(), ["between", "d", "tool-calls"]);
}

// Standard ACP includes cache reads and writes in input; agy can report both separately.
const counters = { inputTokens: 100, cachedReadTokens: 30, cachedWriteTokens: 10, outputTokens: 20, thoughtTokens: 5 };
for (const totalTokens of [120, undefined]) {
  const usage = toUsage({ ...counters, totalTokens });
  assert.deepEqual(usage.inputTokens, { total: 100, noCache: 60, cacheRead: 30, cacheWrite: 10 });
  assert.deepEqual(usage.outputTokens, { total: 20, text: 15, reasoning: 5 });
}
assert.deepEqual(toUsage({ ...counters, totalTokens: 160 }).inputTokens,
  { total: 140, noCache: 100, cacheRead: 30, cacheWrite: 10 });
assert.equal(toUsage({ inputTokens: 8 }).inputTokens.noCache, undefined);
assert.equal(toUsage({ outputTokens: 8 }).outputTokens.text, undefined);
assert.equal(toUsage({ inputTokens: 8, cachedReadTokens: 10 }).inputTokens.noCache, undefined);
assert.equal(toUsage({ outputTokens: 8, thoughtTokens: 10 }).outputTokens.text, undefined);
assert.equal(toUsage({ inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 }).inputTokens.noCache, 0);
assert.equal(toUsage({ outputTokens: 8, thoughtTokens: 0 }).outputTokens.text, 8);
// Like OpenCode's Claude Agent: after several model calls the input is the context,
// not the sum of repeated contexts; output still covers the whole turn.
const { turnUsage } = await import("../dist/language-model/stream.js");
// Recorded from a real 42-tool turn OpenCode showed as 2.2M (206%); agy's context was 129,764.
const wholeTurn = { inputTokens: 140958, cachedReadTokens: 1997955, cachedWriteTokens: 0, outputTokens: 11650, thoughtTokens: 7371, totalTokens: 2150563 };
const multi = turnUsage(wholeTurn, 129764, true);
const { noCache, cacheRead, cacheWrite } = multi.inputTokens;
// OpenCode adds these three, so they must sum to the context, split by the turn's cache ratio.
assert.equal(multi.inputTokens.total, 129764);
assert.equal(noCache + cacheRead + cacheWrite, 129764);
assert.equal(cacheWrite, 0);
assert.ok(Math.abs(cacheRead / 129764 - 1997955 / 2138913) < 1e-4);
assert.deepEqual(multi.outputTokens, toUsage(wholeTurn).outputTokens);
assert.equal(multi.raw, wholeTurn);
assert.deepEqual(turnUsage(wholeTurn, undefined, true).inputTokens, { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined });
assert.deepEqual(turnUsage({ inputTokens: 50, outputTokens: 5 }, 30, true).inputTokens, { total: 30, noCache: 30, cacheRead: undefined, cacheWrite: undefined });
assert.deepEqual(turnUsage(wholeTurn, 129764, false), toUsage(wholeTurn));

const u = (t) => ({ role: "user", content: [{ type: "text", text: t }] });
const a = (t) => ({ role: "assistant", content: [{ type: "text", text: t }] });
const h = (...ms) => ms.map(hashUser);

// parts[0] is dropped whatever its text says; the role comes from the resolved agent.
const head = { type: "text", text: "Some future default prompt wording that matches nothing." };
const sources = ["core/date", "project/AGENTS.md", "core/environment", "skills", "mcp", "custom/date"].map(key => ({ key, text: `from ${key}` }));
const instructions = { type: "text", text: sources.map(s => s.text).join("\n\n"), metadata: { experimental: { instructions: sources } } };
const extra = { type: "text", text: "Extra plugin instructions" };
const kept = "from project/AGENTS.md\n\nfrom skills\n\nfrom mcp\n\nfrom custom/date";
for (const role of [undefined, ""]) {
  const filtered = agySystem([head, instructions, extra], role);
  assert.deepEqual(filtered.map(p => p.text), [kept, extra.text]);
  assert.deepEqual(filtered[0].metadata.experimental.instructions, [sources[1], ...sources.slice(3)]);
}
assert.deepEqual(agySystem([head, instructions, extra], "ROLE").map(p => p.text), ["ROLE", kept, extra.text]);
// Metadata that no longer matches the text keeps the whole part.
const edited = { ...instructions, text: "An earlier hook replaced this text." };
assert.deepEqual(agySystem([head, edited], "ROLE"), [{ type: "text", text: "ROLE" }, edited]);
assert.deepEqual(agySystem([head, extra]), [extra]);

// Normal flow.
assert.deepEqual(plan([u("1"), a("x")], h(u("1"))), { kind: "continue" });
// Another model answered turn 2.
assert.equal(plan([u("1"), a("x"), u("2"), a("y")], h(u("1"))).kind, "catch-up");
// Undo/edit: history no longer extends what agy saw.
assert.equal(plan([u("1b"), a("x")], h(u("1"), u("2"))).kind, "restart");

// After the bridge's own compaction: agy still has everything -> continue, not restart.
const summary = u(`<conversation-checkpoint>\n${COMPACTION_MARKER}\n...\n</conversation-checkpoint>`);
assert.deepEqual(plan([summary], h(u("1"), u("2"))), { kind: "continue" });
// ...and a turn after the compaction that agy missed is caught up.
const p = plan([summary, u("3"), a("z")], h(u("1"), u("2")));
assert.equal(p.kind, "catch-up");
assert.equal(p.missed.length, 2);
// A fresh agy session after compaction gets the summary as history.
assert.equal(plan([summary], []).kind, "catch-up");
// OpenCode's real replay puts its own preface before our marker.
const replay = u(`<conversation-checkpoint>\nThe following is a summary and serialized record of the conversation so far.\n${COMPACTION_MARKER}\n...\n</conversation-checkpoint>`);
assert.deepEqual(plan([replay], h(u("1"), u("2"))), { kind: "continue" });
// Merely mentioning the marker (e.g. in a tool result while working on this bridge) is not a compaction.
const mention = [u("1"), a(`see ${COMPACTION_MARKER} in history.ts`), u(`grep ${COMPACTION_MARKER}`), a("ok")];
assert.equal(plan(mention, h(u("1"))).kind, "catch-up");
assert.equal(plan(mention, h(u("1"))).missed.length, 2);
// After compaction, a repeated message is agy's only when its group holds agy's reply.
const { replies } = await import("../dist/context/fingerprint.js");
const agyReply = replies([u("2"), a("x")])[0];
assert.deepEqual(plan([summary, u("2"), a(" x\n")], h(u("1"), u("2")), agyReply), { kind: "continue" });
assert.equal(plan([summary, u("2"), a("other")], h(u("1"), u("2")), agyReply).missed.length, 2);
const repeated = plan([summary, u("2"), a("x"), u("2"), a("other")], h(u("2"), u("2")), agyReply);
assert.deepEqual(repeated.missed.map(m => m.content[0].text), ["2", "other"]);

// Transcript keeps text, names tool calls, drops reasoning.
const t = transcript([u("hi"), { role: "assistant", content: [{ type: "reasoning", text: "secret" }, { type: "tool-call", toolName: "read", input: { filePath: "/a" } }] }]);
assert.ok(t.includes("[user]\nhi") && t.includes("called read") && !t.includes("secret"));
// OpenCode's compaction hook passes its own message shape (@opencode/ai ToolCallPart / ToolResultPart).
const opencodeTranscript = transcript([
  { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "grep", input: { pattern: "spec" } }] },
  { role: "tool", content: [
    { type: "tool-result", id: "c1", name: "grep", result: { type: "text", value: "found-spec" } },
    { type: "tool-result", id: "c2", name: "read", result: { type: "json", value: { lines: 3 } } },
    { type: "tool-result", id: "c3", name: "shell", result: { type: "error", value: { error: { message: "exit 1" } } } },
    { type: "tool-result", id: "c4", name: "read", result: { type: "content", value: [{ type: "text", text: "page" }, { type: "file", uri: "file:///a.png", mime: "image/png" }] } },
    { type: "tool-result", id: "c5", name: "lost" },
  ] },
]);
for (const text of ["called grep", '"pattern":"spec"', "[result grep] found-spec", '[result read] {"lines":3}', "exit 1", "page", "[result lost]"]) {
  assert.ok(opencodeTranscript.includes(text), text);
}
assert.ok(!opencodeTranscript.includes("undefined"));

// Checkpoint clips long text and caps total UTF-8 bytes, keeping the newest entries.
const bigHistory = [
  u("OLDEST-MARKER " + "中".repeat(5000)),
  ...Array.from({ length: 40 }, (_, i) => a(`TURN-${i} ` + "字".repeat(1200))),
  u("NEWEST-MARKER"),
];
const cp = checkpoint(bigHistory);
// agy kept 96 KB prompts whole and cut a 192 KB one at its tail (live test, agy 1.5.31).
const cpBytes = Buffer.byteLength(cp, "utf8");
assert.ok(cpBytes > 90_000 && cpBytes < 97_000, `checkpoint size: ${cpBytes} bytes`);
assert.ok(cp.includes("[older messages omitted]"));
assert.ok(cp.includes("NEWEST-MARKER") && !cp.includes("OLDEST-MARKER"));
assert.ok(cp.includes("</conversation-checkpoint>"));

// Non-agent requests are refused before agy is started.
const lm = createAntigravity({}).languageModel("gemini-4-neon:high");
const tool = { type: "function", name: "read", description: "", inputSchema: { type: "object" } };
const session = { "x-opencode-session-id": "a" };
const primary = { ...session, [KIND_HEADER]: "primary" };
for (const kind of [undefined, "", "title", "compaction", "generate", "unknown"]) {
  const headers = kind === undefined ? session : { ...session, [KIND_HEADER]: kind };
  await assert.rejects(lm.doStream({ prompt: [u("x")], headers, tools: [tool] }), /expected a primary request/);
}
await assert.rejects(lm.doGenerate({ prompt: [u("x")], headers: session, tools: [tool] }), /expected a primary request/);
await assert.rejects(lm.doStream({ prompt: [u("x")], headers: primary }), /at least one function tool/);
await assert.rejects(lm.doStream({ prompt: [u("x")], headers: { [KIND_HEADER]: "primary" }, tools: [tool] }), /missing OpenCode session ID/);
const unresolved = createAntigravity({ resolveCwd: async () => undefined }).languageModel("gemini-4-neon");
await assert.rejects(unresolved.doStream({ prompt: [u("x")], headers: primary, tools: [tool] }), /cannot resolve session directory/);

// Catalog: agy IDs grouped into base models with effort variants (low -> high order).
const { group, parseAgyModels, toModelInfo } = await import("../dist/agy/catalog.js");
// Before agy reports a window (e.g. right after a plugin reload), assume 1M like Claude Agent;
// 0 would turn off OpenCode's automatic compaction for that step.
const unknownWindow = { id: "gemini-4-neon", name: "Gemini 4 Neon", variants: [] };
assert.equal(toModelInfo("agy", unknownWindow).limit.context, 1_000_000);
assert.equal(toModelInfo("agy", unknownWindow, 200_000).limit.context, 200_000);
const g = group(parseAgyModels("Fetching...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n"));
assert.deepEqual(g, [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", variants: ["low", "high"] },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", variants: [] },
]);

console.log("unit: PASS");
