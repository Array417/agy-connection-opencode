// OpenCode 7f8f9cba: claude-agent fixtures/recordings/{text,text-resume,tools}.jsonl
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";
import { toUsage } from "../dist/language-model/stream.js";

const marker = "COPPER-OTTER";
const values = { a: "LILAC-HERON", b: "LEMON-IBIS" };
const scenarios = { remember: "Cold Start", recall: "Warm Start", resume: "Session Resume", tools: "Tools (new session)" };
const ms = duration => Number(duration.toFixed(2));
const tools = [
  { type: "function", name: "lookup", description: "Look up a fixture marker by key.",
    inputSchema: { type: "object", properties: { key: { type: "string", enum: ["a", "b"] } },
      required: ["key"], additionalProperties: false } },
  { type: "function", name: "confirm", description: "Confirm the two looked-up markers and get the final marker.",
    inputSchema: { type: "object", properties: { markers: { type: "array", items: { type: "string" } } },
      required: ["markers"], additionalProperties: false } },
];

// Official result.usage per turn, not the sum of stream events plus result.
function row(task, fresh, write, read, output, input = fresh + write + read) {
  const hit = input && read != null ? `${(100 * read / input).toFixed(2)}%` : "-";
  return { task, fresh, write, read, input, output, total: input + output, hit };
}
console.log("OpenCode Claude Haiku 5.5 (recorded)");
console.table([
  row("remember", 2, 2069, 658, 11),
  row("recall", 4, 339, 2413, 11),
  row("resume", 4, 31, 2752, 11),
  row("tools", 6, 2728, 8273, 195),
]);

async function benchmark(model, live) {
  const cwd = mkdtempSync(join(tmpdir(), "agy-benchmark-"));
  const stateFile = join(cwd, "sessions.json");
  const logs = [];
  if (!live) process.env.FAKE_AGY_STATE = join(cwd, "fake");
  const provider = createAntigravity({
    cwd, stateFile, log: message => logs.push(message),
    ...(!live && { agyPath: fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url)), appDataDir: false }),
  });
  const lm = provider.languageModel(model);
  const history = () => [{ role: "system", content: "You are a concise test assistant." }];
  const results = [];
  const timings = [];
  const toolTimings = [];
  async function turn(task, prompt, text) {
    const useTools = task === "tools";
    const headers = { "x-opencode-session-id": useTools ? "tools" : "memory", [KIND_HEADER]: "primary" };
    prompt.push({ role: "user", content: [{ type: "text", text }] });
    const start = performance.now();
    let ready, ttft, pending;
    const seen = new Set();
    let answer = "", confirmed = false, paired = false;
    for (;;) {
      const { stream } = await lm.doStream({ prompt, headers, tools });
      const opened = performance.now();
      ready ??= opened - start;
      if (pending) pending.returnMs = ms(opened - pending.start);
      const calls = [];
      let finish, firstCall;
      for await (const part of stream) {
        if (part.type === "error") throw part.error;
        const now = performance.now();
        const text = part.type === "text-delta" && part.delta;
        if (text) ttft ??= now - start;
        if (pending && (text || (part.type === "reasoning-delta" && part.delta) || part.type === "tool-call")) {
          toolTimings.push({ tools: pending.names, returnMs: pending.returnMs, roundTripMs: ms(now - pending.start) });
          pending = undefined;
        }
        if (part.type === "text-delta") answer += part.delta;
        if (part.type === "tool-call") {
          firstCall ??= now;
          calls.push({ ...part, input: JSON.parse(part.input) });
        }
        if (part.type === "finish") finish = part;
      }
      if (!calls.length) {
        const total = performance.now() - start;
        assert.equal(finish.finishReason.unified, "stop");
        assert.ok(ttft >= ready && ttft <= total, `${task}: missing or invalid first text timing`);
        assert.ok(!pending, "missing output after tool result");
        const timing = { scenario: scenarios[task], readyMs: ms(ready), ttftMs: ms(ttft), totalMs: ms(total) };
        if (task === "resume") {
          const resumed = logs.find(line => line.includes("resumed acp in "));
          const rpc = resumed?.match(/ in ([\d.]+)ms$/);
          assert.ok(rpc, "missing session/resume RPC timing");
          timing.resumeRpcMs = Number(rpc[1]);
        }
        timings.push(timing);
        // Tokens agy processed in the whole turn, not the context OpenCode is shown.
        const { outputTokens: o, raw } = finish.usage;
        const i = toUsage(raw).inputTokens;
        assert.ok(Number.isFinite(i.total) && Number.isFinite(o.total), "missing turn usage");
        const stats = row(task, i.noCache, i.cacheWrite, i.cacheRead, o.total, i.total);
        if (raw?.totalTokens != null) assert.equal(stats.total, raw.totalTokens);
        // agy 1.5.30 runs MCP calls one at a time, so `paired` is reported, not required.
        const pass = answer.trim() === marker && (!useTools || confirmed);
        const state = Object.values(JSON.parse(readFileSync(stateFile, "utf8")));
        assert.equal(state.length, useTools ? 2 : 1);
        const session = useTools ? state.find(s => s.acpId !== memoryID) : state[0];
        results.push({ ...stats, thinking: o.reasoning, context: session.contextUsed,
          ms: timing.totalMs, paired: useTools ? paired : "-", pass });
        prompt.push({ role: "assistant", content: [{ type: "text", text: answer }] });
        return session.acpId;
      }
      assert.ok(useTools && !confirmed, "unexpected tool call");
      assert.equal(finish.finishReason.unified, "tool-calls");
      assert.equal(finish.usage.inputTokens.total, undefined);
      const outputs = calls.map(({ toolCallId, toolName, input }) => {
        let value;
        if (toolName === "lookup") {
          assert.ok(["a", "b"].includes(input.key) && !seen.has(input.key));
          seen.add(input.key);
          paired = calls.length === 2;
          value = values[input.key];
        } else {
          assert.equal(toolName, "confirm");
          assert.equal(calls.length, 1);
          assert.equal(seen.size, 2);
          assert.deepEqual(input.markers.toSorted(), Object.values(values).sort());
          confirmed = true;
          value = marker;
        }
        return { type: "tool-result", toolName, toolCallId, output: { type: "text", value } };
      });
      pending = { start: firstCall, names: calls.map(call => call.toolName).join("+") };
      prompt.push({ role: "assistant", content: calls }, { role: "tool", content: outputs });
    }
  }

  let memoryID;
  try {
    const prompt = history();
    memoryID = await turn("remember", prompt, "Remember the marker COPPER-OTTER. Reply only with that marker.");
    assert.equal(await turn("recall", prompt, "What was the marker? Reply only with it."), memoryID);
    await provider.shutdown();
    assert.equal(await turn("resume", prompt, "What marker did I give you earlier? Reply only with it."), memoryID);
    assert.ok(!logs.some(line => line.includes("checkpoint with")));
    await turn("tools", history(), "Call lookup twice in a single response, once with key a and once with key b. After both results, call confirm with those two markers. Then reply only with the final marker returned by confirm.");
    assert.ok(toolTimings.every(t => t.returnMs >= 0 && t.roundTripMs >= t.returnMs));
    assert.deepEqual(toolTimings.flatMap(t => t.tools.split("+")), ["lookup", "lookup", "confirm"]);
    assert.equal(logs.filter(line => line.includes("-> new acp")).length, 2);
    if (results.some(r => !r.pass)) process.exitCode = 1;
  } finally {
    await provider.shutdown();
    rmSync(cwd, { recursive: true, force: true });
    console.log(`Performance (ms) — ${live ? model : "Fake ACP, local only"}`);
    console.table(timings);
    console.log("Tool Round Trip (ms) — one row per batch");
    console.table(toolTimings);
    if (live) console.table(results);
    else console.log(`Fake ACP: ${results.filter(r => r.pass).length}/4 passed (synthetic usage omitted)`);
  }
}

const [flag, ...models] = process.argv.slice(2);
assert.ok(!flag || flag === "--live", "Usage: npm run benchmark -- --live [model ...]");
if (!flag) await benchmark("gemini-4-neon:low", false);
else for (const model of models.length ? models : ["gemini-4-neon:low", "claude-sonnet-5-5:low"]) {
  console.log(`Live agy: ${model}`);
  await benchmark(model, true);
}
