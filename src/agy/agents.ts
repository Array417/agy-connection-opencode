import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AGENTS = ["opencode-bridge", "opencode-search"] as const;

export function prepareAgent(name: typeof AGENTS[number], mode: "install" | "check", home = homedir()) {
  let dir = home;
  for (const part of [".gemini", "config", "agents"]) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Expected an agy directory, not a link or file: ${dir}`);
  }
  const target = join(dir, `${name}.md`);
  const nested = join(dir, name);
  if (lstatSync(nested, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to follow agy agent directory link: ${nested}`);
  }
  const existing = () => {
    for (const file of [target, join(nested, "agent.md")]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || !readFileSync(file, "utf8").split(/\r?\n/).includes(`name: ${name}`)) {
        throw new Error(`Check agy agent ${file}: expected a regular file with name: ${name}. Left unchanged.`);
      }
      return true;
    }
    return false;
  };
  if (existing()) return "installed";
  const content = readFileSync(new URL(`../../agents/${name}.md`, import.meta.url));
  if (mode === "check") return "bundled; will install when OpenCode loads the plugin";

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Publish the complete file without replacing a concurrent install or a user's edit.
  const temp = `${target}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    linkSync(temp, target);
  } catch (error: any) {
    if (error.code !== "EEXIST" || !existing()) throw error;
  } finally {
    rmSync(temp, { force: true });
  }
  return "installed";
}
