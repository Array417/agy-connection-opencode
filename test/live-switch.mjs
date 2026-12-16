// Real ACP model round trip, with synthetic data and no file access.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";

const cwd = mkdtempSync(join(tmpdir(), "agy-switch-"));
const logs = [];
const provider = createAntigravity({ cwd, stateFile: join(cwd, "sessions.json"), log: m => logs.push(m) });
const headers = { "x-opencode-session-id": "live-switch", [KIND_HEADER]: "primary" };
const tools = [{ type: "function", name: "ping", description: "Test only.", inputSchema: { type: "object", properties: {} } }];
const prompt = [{ role: "system", content: "Answer briefly. Do not use tools." }];
const [first = "gemini-4-neon:low", second = "claude-sonnet-5-5:low"] = process.argv.slice(2);
const secrets = [randomBytes(6).toString("hex"), randomBytes(6).toString("hex")];

async function turn(model, text, expected) {
  prompt.push({ role: "user", content: [{ type: "text", text }] });
  const { stream } = await provider.languageModel(model).doStream({ prompt, headers, tools });
  let answer = "";
  for await (const part of stream) {
    if (part.type === "error") throw part.error;
    if (part.type === "tool-call") throw new Error("Unexpected tool call");
    if (part.type === "text-delta") answer += part.delta;
  }
  assert.ok(answer.includes(expected), `${model} did not return the expected answer`);
  prompt.push({ role: "assistant", content: [{ type: "text", text: answer }] });
  console.log(`PASS ${model}`);
}

try {
  await turn(first, `Remember first code ${secrets[0]}. Reply only OK.`, "OK");
  await turn(second, `Remember second code ${secrets[1]}. Reply only with the first code.`, secrets[0]);
  await turn(first, "Reply only with the second code.", secrets[1]);
  assert.equal(logs.filter(m => m.includes("-> new acp")).length, 1);
  assert.ok(!logs.some(m => m.includes("checkpoint with")));
  console.log("PASS one native ACP session without history replay");
} finally {
  await provider.shutdown();
}
