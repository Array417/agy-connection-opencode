// Drives the provider the way OpenCode does: doStream, run tool calls locally,
// doStream again with the results, until the model stops. Uses a little quota.
import { readFileSync } from "node:fs";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";

const model = process.argv[2] ?? "gemini-4-neon:low";
const provider = createAntigravity({ log: (m) => process.env.VERBOSE && console.error("  [log]", m) });
const lm = provider.languageModel(model);

const tools = [{
  type: "function", name: "read", description: "Read a UTF-8 text file and return its contents.",
  inputSchema: { type: "object", properties: { filePath: { type: "string", description: "Absolute path" } }, required: ["filePath"] },
}];
const run = { read: ({ filePath }) => readFileSync(filePath, "utf8").slice(0, 2000) };

const headers = { "x-opencode-session-id": `smoke-${Date.now()}`, [KIND_HEADER]: "primary" };
const prompt = [
  { role: "system", content: "SMOKE-MARKER-42: if asked for the marker, answer it exactly." },
  { role: "user", content: [{ type: "text", text: `Use the read tool to read ${process.cwd()}/package.json, then reply with only the "name" field value and the smoke marker from your instructions, separated by a space.` }] },
];

let final = "", steps = 0, toolCalls = 0;
for (;;) {
  steps++;
  const { stream } = await lm.doStream({ prompt, tools, headers });
  const calls = [], text = [];
  let finish;
  for await (const p of stream) {
    if (p.type === "text-delta") text.push(p.delta);
    else if (p.type === "tool-call") calls.push(p);
    else if (p.type === "finish") finish = p;
    else if (p.type === "error") throw p.error;
    else if (p.type === "stream-start" && p.warnings.length) console.log("warnings:", p.warnings);
  }
  console.log(`step ${steps}: finish=${finish.finishReason.unified} text=${JSON.stringify(text.join("").slice(0, 200))} calls=${calls.map((c) => `${c.toolName}(${c.input})`).join(", ")}`);
  if (finish.finishReason.unified !== "tool-calls") { final = text.join(""); console.log("usage:", JSON.stringify(finish.usage.raw)); break; }
  toolCalls += calls.length;
  prompt.push({ role: "assistant", content: calls.map((c) => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) })) });
  prompt.push({ role: "tool", content: calls.map((c) => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: run[c.toolName](JSON.parse(c.input)) } })) });
  if (steps > 6) throw new Error("too many steps");
}

const ok = toolCalls > 0 && final.includes("opencode-antigravity-acp-bridge") && final.includes("SMOKE-MARKER-42");
console.log(ok ? "PASS" : "FAIL", { toolCalls, final });
process.exit(ok ? 0 : 1);
