import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyHost } from "./host.js";
import { runAgyModels } from "./catalog.js";

const agyPath = process.argv[2] ?? "agy";
const command = (args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(agyPath, args, { timeout: 15_000 }, (err, stdout, stderr) => {
    if (err) return reject(new Error(err.code === "ENOENT" ? "Check agyPath or PATH" : `agy ${args.join(" ")} failed`));
    resolve(`${stdout}\n${stderr}`.trim());
  });
});

async function check(label: string, probe: () => Promise<string> | string) {
  try { console.log(`PASS ${label}: ${await probe()}`); }
  catch (error: any) {
    console.error(`FAIL ${label}: ${error.message}`);
    process.exitCode = 1;
  }
}
await check("Node", () => process.version);
await check("agy", async () => {
  const version = (await command(["--version"])).match(/\d+\.\d+\.\d+/)?.[0];
  if (!version) throw new Error("No version reported");
  return version;
});
await check("Login", async () => {
  if (!/\b(signed|logged) in as\b/i.test(await command(["login", "--status"]))) throw new Error("Check agy login --status");
  return "signed in";
});
for (const agent of ["opencode-bridge", "opencode-search"]) {
  await check(agent, () => {
    const file = join(homedir(), ".gemini/config/agents", agent + ".md");
    if (!readFileSync(file, "utf8").split(/\r?\n/).includes(`name: ${agent}`)) throw new Error(`Check name in ${file}`);
    return "installed";
  });
}
await check("Models", async () => String((await runAgyModels(agyPath)).length));
await check("ACP", async () => {
  const host = new AgyHost({ agyPath, agent: "opencode-bridge" });
  try {
    await host.start();
    return "initialize + systemPrompt.append";
  } finally { await host.shutdown(); }
});
