// Feature checks against real agy (uses a little quota):
//  A. tools/system change mid-session -> resume keeps context, new tools + prompt apply
//  B. new provider instance (OpenCode restart) -> resume from state file
//  C. idle close -> resume on next turn
//  D. image attachment
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createAntigravity } from "../dist/index.js";
import { KIND_HEADER } from "../dist/context/instructions.js";

const model = process.argv[2] ?? "gemini-4-neon:low";
const stateFile = join(mkdtempSync(join(tmpdir(), "agy-feat-")), "sessions.json");
const logs = [];
const log = (m) => { logs.push(m); if (process.env.VERBOSE && !m.startsWith("[agy]")) console.error("  [log]", m); };
const key = `feat-${Date.now()}`;
const headers = { "x-opencode-session-id": key, [KIND_HEADER]: "primary" };

const fn = (name, description, properties) => ({ type: "function", name, description, inputSchema: { type: "object", properties, required: Object.keys(properties) } });
const READ = fn("read", "Read a file.", { filePath: { type: "string" } });
const WC = fn("word_count", "Count the words in a text.", { text: { type: "string" } });
const impl = { read: () => "", word_count: ({ text }) => String(text.trim().split(/\s+/).length) };

async function turn(lm, history, system, tools, content) {
  const prompt = [{ role: "system", content: system }, ...history, { role: "user", content }];
  const warnings = [], used = [];
  let text = "";
  for (let step = 0; step < 6; step++) {
    const { stream } = await lm.doStream({ prompt, tools, headers });
    const calls = [];
    let finish;
    for await (const p of stream) {
      if (p.type === "stream-start") warnings.push(...p.warnings);
      else if (p.type === "text-delta") text += p.delta;
      else if (p.type === "tool-call") calls.push(p);
      else if (p.type === "finish") finish = p;
      else if (p.type === "error") throw p.error;
    }
    if (finish.finishReason.unified !== "tool-calls") break;
    used.push(...calls.map((c) => c.toolName));
    prompt.push({ role: "assistant", content: calls.map((c) => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) })) });
    prompt.push({ role: "tool", content: calls.map((c) => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: impl[c.toolName](JSON.parse(c.input)) } })) });
  }
  history.push({ role: "user", content }, { role: "assistant", content: [{ type: "text", text }] });
  return { text, used, warnings };
}

const txt = (t) => [{ type: "text", text: t }];
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}`, ok ? "" : JSON.stringify(detail)); };

const history = [];
let lm = createAntigravity({ stateFile, log }).languageModel(model);

let r = await turn(lm, history, "You are terse. MARKER-ALPHA.", [READ], txt("Remember the codeword PINEAPPLE. Reply only OK."));
check("baseline turn", /ok/i.test(r.text), r);

r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC],
  txt("Call the word_count tool on the text 'one two three', then reply with: the count, the codeword I gave you, and the MARKER from your instructions, space separated."));
check("A: new tool used after config change", r.used.includes("word_count"), r);
check("A: context kept across resume", r.text.includes("PINEAPPLE"), r);
check("A: new system prompt applied", r.text.includes("BRAVO"), r);

// B: fresh provider instance = new agy process, same state file.
lm = createAntigravity({ stateFile, log, idleMs: 1500 }).languageModel(model);
r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC], txt("What codeword did I give you? Reply with the word only."));
check("B: resumed after restart", r.text.includes("PINEAPPLE") && r.warnings.length === 0, r);

// C: wait past idle timeout, session gets closed, next turn resumes.
await new Promise((res) => setTimeout(res, 2500));
r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC], txt("Repeat the codeword once more, word only."));
check("C: resumed after idle close", r.text.includes("PINEAPPLE"), r);

// D: 8x8 solid red PNG.
const png = makePng(8, 8, [255, 0, 0]);
r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC],
  [{ type: "text", text: "What single color fills this image? One word." }, { type: "file", mediaType: "image/png", data: png, filename: "x.png" }]);
check("D: image attachment", /red/i.test(r.text), r);

// E: a turn answered by another model -> sent to agy as a checkpoint.
history.push(
  { role: "user", content: txt("My favourite fruit is MANGO.") },
  { role: "assistant", content: [{ type: "text", text: "Noted, your favourite fruit is mango." }] },
);
r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC], txt("What is my favourite fruit? One word, uppercase."));
check("E: catch-up from another model's turn", r.text.includes("MANGO") && logs.some((l) => l.includes("checkpoint")), r);

// F: undo/edit -> history no longer extends what agy saw -> new session with full history.
history.length = 0;
history.push(
  { role: "user", content: txt("The codeword is KIWI. Reply OK.") },
  { role: "assistant", content: [{ type: "text", text: "OK" }] },
);
r = await turn(lm, history, "You are terse. MARKER-BRAVO.", [READ, WC], txt("What is the codeword? Word only, uppercase."));
check("F: edited history replaces agy's transcript", r.text.includes("KIWI") && !r.text.includes("PINEAPPLE") && logs.some((l) => l.includes("history diverged")), r);

// G: the bridge agent has no read_file, tools still worked (A/E/F).
const reads = logs.filter((l) => l.includes("tool_call read_file"));
check("G: agy never used its own read_file", reads.length === 0, reads);

console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAILED");
process.exit(results.every(Boolean) ? 0 : 1);

function makePng(w, h, [R, G, B]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([R, G, B], y * (w * 3 + 1) + 1 + x * 3);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}
