// Real agy: does /compact run through ACP and keep what agy remembers? (a little quota)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";

const logs = [];
const lm = createAntigravity({ stateFile: join(mkdtempSync(join(tmpdir(), "agy-live-compact-")), "s.json"), compactAt: 1000, log: (m) => logs.push(m) })
  .languageModel("gemini-4-neon:low");
const READ = { type: "function", name: "read", description: "Read a file.", inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } };
const headers = { "x-opencode-session-id": `live-compact-${Date.now()}`, [KIND_HEADER]: "primary" };
const history = [];

async function turn(text) {
  const prompt = [{ role: "system", content: "Be terse." }, ...history, { role: "user", content: [{ type: "text", text }] }];
  let out = "", reasoning = "";
  const { stream } = await lm.doStream({ prompt, tools: [READ], headers });
  for await (const p of stream) {
    if (p.type === "text-delta") out += p.delta;
    if (p.type === "reasoning-delta") reasoning += p.delta;
    if (p.type === "error") throw p.error;
  }
  history.push({ role: "user", content: [{ type: "text", text }] }, { role: "assistant", content: [{ type: "text", text: out }] });
  return { out, reasoning };
}

await turn("Remember the codeword DURIAN-5. Reply only OK.");
const r = await turn("What is the codeword? Codeword only.");
const compacted = r.reasoning.includes("Compacting agy's context") && r.reasoning.includes("done in");
console.log(logs.filter((l) => l.includes("compaction")).join("\n"));
console.log(compacted && r.out.includes("DURIAN-5") ? "PASS live compaction" : "FAIL live compaction", JSON.stringify({ out: r.out, reasoning: r.reasoning.slice(0, 200) }));
process.exit(compacted && r.out.includes("DURIAN-5") ? 0 : 1);
