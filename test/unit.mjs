// No agy, no quota: history planning and request refusal.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, prepareAgent } from "../dist/agy/agents.js";
import { agySystem, KIND_HEADER } from "../dist/context/instructions.js";
import { checkpoint, checkpointFiles, decide, hashUser, plan } from "../dist/context/history.js";
import { fingerprints, replySignature } from "../dist/context/fingerprint.js";
import { createAntigravity } from "../dist/index.js";
import { EventQueue } from "../dist/agy/session.js";
import { toStream, toUsage } from "../dist/language-model/stream.js";

// A fresh home needs no setup. Reloads preserve custom agents and repair missing files.
{
  const home = mkdtempSync(join(tmpdir(), "agy-agents-"));
  const dir = join(home, ".gemini/config/agents");
  const bridge = join(dir, "opencode-bridge.md");
  const search = join(dir, "opencode-search.md");
  const install = () => AGENTS.forEach(name => prepareAgent(name, "install", home));
  try {
    assert.match(prepareAgent("opencode-bridge", "check", home), /bundled/);
    assert.ok(!existsSync(dir));
    install();
    for (const name of AGENTS) {
      assert.deepEqual(readFileSync(join(dir, `${name}.md`)), readFileSync(`agents/${name}.md`));
    }
    const custom = readFileSync(bridge, "utf8") + "\nCustom instructions\n";
    writeFileSync(bridge, custom);
    rmSync(search);
    install();
    assert.equal(readFileSync(bridge, "utf8"), custom);
    assert.ok(existsSync(search));
    rmSync(bridge);
    mkdirSync(join(dir, "opencode-bridge"));
    writeFileSync(join(dir, "opencode-bridge/agent.md"), custom);
    install();
    assert.ok(!existsSync(bridge));
    writeFileSync(search, "unrelated file");
    assert.throws(install, /Left unchanged/);
    assert.equal(readFileSync(search, "utf8"), "unrelated file");
    rmSync(search);
    symlinkSync(join(home, "outside"), search);
    assert.throws(install, /Left unchanged/);
    assert.ok(!existsSync(join(home, "outside")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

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
assert.equal(agySystem([head, extra, instructions, extra]), kept);
assert.equal(agySystem([head, instructions, extra], "ROLE"), `ROLE\n\n${kept}`);
assert.equal(agySystem([head, { ...instructions, text: sources[0].text,
  metadata: { experimental: { instructions: [sources[0]] } } }, extra]), "");
// Metadata that no longer matches the text keeps the whole part.
const edited = { ...instructions, text: "An earlier hook replaced this text." };
assert.equal(agySystem([head, edited, extra], "ROLE"), `ROLE\n\n${edited.text}`);
assert.equal(agySystem([head, extra]), extra.text);
assert.equal(agySystem([head, { ...extra, metadata: { experimental: { instructions: [null] } } }]), extra.text);

// Normal flow.
assert.deepEqual(plan([u("1"), a("x")], h(u("1"))), { kind: "continue" });
// Another model answered turn 2.
assert.equal(plan([u("1"), a("x"), u("2"), a("y")], h(u("1"))).kind, "catch-up");
// Undo/edit: history no longer extends what agy saw.
assert.equal(plan([u("1b"), a("x")], h(u("1"), u("2"))).kind, "restart");
// OpenCode compaction: history now starts with a summary agy never received.
const compacted = plan([u("summary"), u("2"), a("y")], h(u("1"), u("2"), u("compact")));
assert.equal(compacted.kind, "restart");
assert.equal(compacted.missed.length, 3);

// decide(): plan() plus edited groups and replaced replies, as agy saved them after turn 2.
{
  const prior = [u("1"), a("x"), u("2"), a("y")];
  const known = { seen: h(u("1"), u("2")), fingerprints: fingerprints(prior.slice(0, 2)), reply: replySignature("y") };
  assert.deepEqual(decide(known, prior), { kind: "continue" });
  assert.deepEqual(decide(undefined, prior), plan(prior, []));
  assert.equal(decide(known, [...prior, u("3"), a("z")]).kind, "catch-up");
  // A user message edited: plan() restarts.
  assert.equal(decide(known, [u("1b"), a("x"), u("2"), a("y")]).kind, "restart");
  // agy's last reply replaced by another model; user messages unchanged.
  assert.equal(plan([u("1"), a("x"), u("2"), a("OTHER")], known.seen).kind, "continue");
  assert.equal(decide(known, [u("1"), a("x"), u("2"), a("OTHER")]).kind, "restart");
  // An earlier reply edited; user messages unchanged.
  assert.equal(plan([u("1"), a("EDITED"), u("2"), a("y")], known.seen).kind, "continue");
  assert.deepEqual(decide(known, [u("1"), a("EDITED"), u("2"), a("y")]), { kind: "restart", missed: [u("1"), a("EDITED"), u("2"), a("y")] });
}

// Missed attachments: user messages only, the newest 4, oldest first.
const file = (n) => ({ type: "file", mediaType: "image/png", filename: `${n}.png`, data: "AA==" });
const withFiles = (...ns) => ({ role: "user", content: [{ type: "text", text: "see" }, ...ns.map(file)] });
const fromTool = { role: "tool", content: [{ type: "tool-result", toolName: "read", output: { type: "content", value: [file("tool")] } }] };
const fromAssistant = { role: "assistant", content: [file("assistant")] };
assert.deepEqual(checkpointFiles([withFiles(1, 2), fromAssistant, fromTool, withFiles(3), u("x"), withFiles(4, 5)]).map(p => p.filename),
  ["2.png", "3.png", "4.png", "5.png"]);
assert.deepEqual(checkpointFiles([u("x"), a("y")]), []);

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
for (const kind of [undefined, "", "title", "unknown"]) {
  const headers = kind === undefined ? session : { ...session, [KIND_HEADER]: kind };
  await assert.rejects(lm.doStream({ prompt: [u("x")], headers, tools: [tool] }), /expected a primary, compaction or generate request/);
}
await assert.rejects(lm.doGenerate({ prompt: [u("x")], headers: session, tools: [tool] }), /expected a primary, compaction or generate request/);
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
