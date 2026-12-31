// Exercise the tarball outside the checkout, using real OpenCode and fake agy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  assert.ok(!existsSync(agents));
  // Never fall back to a real agy if the fixture is missing or not executable.
  const cli = execFileSync("which", ["opencode"], { encoding: "utf8" }).trim();
  symlinkSync(process.execPath, join(cwd, "node"));
  symlinkSync(fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url)), join(cwd, "agy"));
  mkdirSync(join(cwd, ".config/opencode"), { recursive: true });
  writeFileSync(join(cwd, ".config/opencode/opencode.jsonc"), JSON.stringify({
    plugins: [plugin],
  }));
  const tool = `CALL read ${JSON.stringify({ path: join(agents, "opencode-bridge.md") })}`;
  const out = execFileSync(cli, ["run", "--standalone", "--auto", "-m", "antigravity/gemini-4-neon", tool], {
    cwd, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: cwd, HOME: cwd, TMPDIR: cwd, FAKE_AGY_STATE: join(cwd, "fake") },
  });
  assert.match(out, /RESULT:[\s\S]*name: opencode-bridge/);
  for (const file of ["opencode-bridge.md", "opencode-search.md"]) {
    assert.deepEqual(readFileSync(join(agents, file)), readFileSync(join(plugin, "agents", file)));
  }
  console.log(`PASS ${name}@${version}: clean install, agent files and OpenCode read via fake ACP`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
