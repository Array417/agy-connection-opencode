// Controlled ACP round trip. Only reconstruct allowlisted fields, never serialize raw frames.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_APP_DATA_DIR, spawnAgy, killGroup } from "../dist/agy/process.js";
import { JsonRpcPeer } from "../dist/agy/jsonrpc.js";

const live = process.argv[2] === "--live";
assert.ok(live || process.argv.length === 2, "Usage: npm run record [-- --live]");
const dir = mkdtempSync(join(tmpdir(), "acp-record-"));
process.env.FAKE_AGY_STATE = dir;
const fake = fileURLToPath(new URL("fixtures/fake-agy.mjs", import.meta.url));
const proc = spawnAgy(live ? "agy" : fake, ["acp", "--process-per-session", "--agent", "opencode-bridge",
  "--app-data-dir", DEFAULT_APP_DATA_DIR, "--disable-telemetry"]);
proc.stderr.resume();
const peer = new JsonRpcPeer(proc.stdout, proc.stdin, () => {}, 30_000);
proc.once("error", e => peer.close(e));
const frames = [];
const sessionId = "fixture-session";
peer.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }));
peer.onNotification("session/update", ({ update }) => {
  if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && update.content.text) {
    frames.push({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sample" } } });
  }
  if (update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.size) && Number.isSafeInteger(update.used)) {
    frames.push({ update: { sessionUpdate: "usage_update", size: update.size, used: update.used } });
  }
});
try {
  const init = await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append, true);
  frames.push({ method: "initialize", result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  const session = await peer.request("session/new", { cwd: dir, mcpServers: [] });
  frames.push({ method: "session/new", result: { sessionId } });
  const config = await peer.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: "gemini-4-neon" });
  assert.equal(config.configOptions?.find(c => c.id === "model")?.currentValue, "gemini-4-neon");
  frames.push({ method: "session/set_config_option", result: { configOptions: [{ id: "model", currentValue: "gemini-4-neon" }] } });
  const reply = await peer.request("session/prompt", {
    sessionId: session.sessionId, prompt: [{ type: "text", text: "Reply only with SYNTHETIC-MARKER." }],
  }, 90_000);
  assert.equal(reply.stopReason, "end_turn");
  assert.ok(frames.some(f => f.update?.sessionUpdate === "agent_message_chunk"));
  frames.push({ method: "session/prompt", result: { stopReason: "end_turn" } });
  const name = live ? "live-text" : "text";
  const file = new URL(`fixtures/recordings/${name}.jsonl`, import.meta.url);
  writeFileSync(file, frames.map(f => JSON.stringify(f)).join("\n") + "\n", { mode: 0o600 });
  console.log(`Recorded ${frames.length} sanitized frames: ${name}.jsonl`);
} finally {
  if (proc.pid) killGroup(proc.pid, "SIGKILL");
  rmSync(dir, { force: true, recursive: true });
}
