import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";

const recordings = fileURLToPath(new URL("fixtures/recordings/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "replay-"));
const provider = createAntigravity({
  agyPath: fileURLToPath(new URL("fixtures/replay-agy.mjs", import.meta.url)),
  stateFile: join(dir, "state.json"), streamTimeoutMs: 3000,
});
try {
  const files = readdirSync(recordings).filter(f => f.endsWith(".jsonl"));
  assert.ok(files.includes("text.jsonl"), "missing offline text fixture");
  for (const file of files) {
    process.env.ACP_RECORDING = join(recordings, file);
    const raw = readFileSync(process.env.ACP_RECORDING, "utf8");
    assert.doesNotMatch(raw, /SYNTHETIC-MARKER|AGY_BRIDGE|agent_thought|socketToken/);
    const result = await provider.languageModel("gemini-4-neon").doGenerate({
      headers: { [KIND_HEADER]: "primary", "x-opencode-session-id": file },
      prompt: [{ role: "user", content: [{ type: "text", text: "replay" }] }],
      tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    });
    assert.equal(result.finishReason.unified, "stop");
    assert.equal(result.content.map(c => c.text).join(""), "sample".repeat(raw.match(/agent_message_chunk/g).length));
    await provider.shutdown();
    console.log(`PASS offline replay ${file}`);
  }
} finally {
  await provider.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
