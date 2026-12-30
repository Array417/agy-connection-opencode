// Exercise the tarball outside the checkout, using real OpenCode and fake agy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
const cwd = mkdtempSync(join(tmpdir(), "agy-pack-"));
try {
  execFileSync("npm", ["install", "--prefix", cwd, "--ignore-scripts", "--no-audit", "--no-fund",
    resolve(`${name}-${version}.tgz`)], { cwd, stdio: "inherit" });
  const plugin = join(cwd, "node_modules", name);
  assert.ok(!existsSync(join(cwd, "node_modules/@opencode/plugin")), "the SDK should only be needed for types");
  const agents = join(cwd, ".gemini/config/agents");
  mkdirSync(agents, { recursive: true });
  for (const agent of ["opencode-bridge", "opencode-search"]) {
    const target = join(agents, `${agent}.md`);
    copyFileSync(join(plugin, "agents", `${agent}.md`), target);
    assert.ok(readFileSync(target, "utf8").split(/\r?\n/).includes(`name: ${agent}`));
  }
  const agyPath = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
  mkdirSync(join(cwd, ".config/opencode"), { recursive: true });
  writeFileSync(join(cwd, ".config/opencode/opencode.jsonc"), JSON.stringify({
    plugins: [{ package: plugin, options: { agyPath } }],
  }));
  const tool = `CALL read ${JSON.stringify({ path: join(agents, "opencode-bridge.md") })}`;
  const out = execFileSync("opencode", ["run", "--standalone", "--auto", "-m", "antigravity/gemini-4-neon", tool], {
    cwd, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, FAKE_AGY_STATE: join(cwd, "fake") },
  });
  assert.match(out, /RESULT:[\s\S]*name: opencode-bridge/);
  console.log(`PASS ${name}@${version}: clean install, agent files and OpenCode read via fake ACP`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
