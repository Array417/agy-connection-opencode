// Real OpenCode, synthetic project, fake ACP server. Never launch the real agy binary.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = mkdtempSync(join(tmpdir(), "agy-prompt-"));
const state = join(cwd, "fake");
const role = "ROLE-MARKER: Review changes for correctness before style.";
const rules = "PROJECT-MARKER: 用繁體中文回覆。Do not edit generated files.";
const fake = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));

function capture(filtered, custom) {
  const plugin = new URL(filtered ? "../" : "./fixtures/unfiltered/", import.meta.url);
  writeFileSync(join(cwd, ".config/opencode/opencode.json"), JSON.stringify({
    plugins: [{ package: plugin.href, options: { agyPath: fake } }],
    ...(custom && { default_agent: "reviewer", agents: { reviewer: { mode: "primary", system: role } } }),
  }));
  execFileSync("opencode", ["run", "--standalone", "-m", "antigravity/gemini-4-neon", "SYSTEM"], {
    cwd, timeout: 60000, stdio: ["ignore", "ignore", "inherit"],
    env: { PATH: process.env.PATH, HOME: cwd, FAKE_AGY_STATE: state, TMPDIR: cwd },
  });
  const files = readdirSync(state);
  assert.equal(files.length, 1, "expected a single fake ACP session");
  const { system } = JSON.parse(readFileSync(join(state, files[0]), "utf8"));
  rmSync(state, { recursive: true });
  // Keep random registration IDs and temp paths from changing the token counts.
  return system.replace(/opencode_[a-f0-9]{20}/g, "opencode_0123456789abcdef0123")
    .replaceAll(cwd, "/tmp/agy-prompt-abcdef");
}

function report(label, before, after) {
  console.log(`${label}: ${before} -> ${after}, saved ${before - after} (${((1 - after / before) * 100).toFixed(2)}%)`);
}

try {
  mkdirSync(join(cwd, ".config/opencode"), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), rules);
  const cases = [];
  for (const custom of [false, true]) {
    const before = capture(false, custom);
    const after = capture(true, custom);
    const tools = "# Tools from the `opencode` MCP server";
    for (const text of [before, after]) {
      assert.ok(text.includes(rules) && text.includes(tools));
      if (custom) assert.ok(text.includes(role));
    }
    assert.equal(before.slice(before.indexOf(tools)), after.slice(after.indexOf(tools)));
    assert.ok(before.length > after.length);
    assert.match(before, /Today's date:/);
    assert.match(before, /Here is some useful information about the environment/);
    if (!custom) assert.match(before, /You are an AI agent running in OpenCode/);
    assert.doesNotMatch(after, /You are an AI agent running in OpenCode|Today's date:|Here is some useful information about the environment/);
    cases.push([before, after]);
  }
  // Count both cases in one process so each tokenizer is loaded just once.
  const python = process.env.TOKENIZER_PYTHON;
  const counts = python ? JSON.parse(execFileSync(python, [
    fileURLToPath(new URL("./prompt-tokens.py", import.meta.url)),
  ], { input: JSON.stringify(cases), encoding: "utf8" })) : {};
  for (const [i, [before, after]] of cases.entries()) {
    console.log(i === 0 ? "Default agent" : "Custom agent");
    report("UTF-8 bytes", Buffer.byteLength(before), Buffer.byteLength(after));
    for (const [model, pairs] of Object.entries(counts)) {
      const [original, filtered] = pairs[i];
      assert.ok(original > filtered && filtered > 0, `unexpected token counts for ${model}`);
      report(`${model} local tokens (proxy)`, original, filtered);
    }
  }

  // Replies as OpenCode stores them must match what agy streamed, or each turn rebuilds the session.
  writeFileSync(join(cwd, ".config/opencode/opencode.json"), JSON.stringify({ plugins: [{ package: new URL("../", import.meta.url).href, options: { agyPath: fake } }] }));
  let out = "";
  for (const text of ["first  message\n\nwith  spaces", `CALL read {"path":"${join(cwd, "AGENTS.md")}"}`, "RECALL"]) {
    out = execFileSync("opencode", ["run", "--standalone", "--auto", "-m", "antigravity/gemini-4-neon", "--session", "ses_agypromptsim0001", text], {
      cwd, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      env: { PATH: process.env.PATH, HOME: cwd, FAKE_AGY_STATE: state, TMPDIR: cwd },
    });
  }
  assert.equal(readdirSync(state).length, 1, "later turns resume the same ACP session");
  assert.match(out, /first {2}message[\s\S]* \| CALL read/);
  assert.doesNotMatch(out, /conversation-checkpoint/);
  console.log("Multi-turn session: 1 ACP session, no checkpoint");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
