import { spawn, type ChildProcess } from "node:child_process";

/** Relative to ~/.gemini; agy rejects absolute paths here. */
export const DEFAULT_APP_DATA_DIR = "antigravity-opencode-bridge";

/** Processes to stop when this (OpenCode's) process exits. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;
export function killGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/** Starts agy in its own process group, stopped with OpenCode if still running. */
export function spawnAgy(agyPath: string | undefined, args: string[]): ChildProcess {
  const proc = spawn(agyPath ?? "agy", args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
  if (proc.pid) liveGroups.add(proc.pid);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => { for (const pid of liveGroups) killGroup(pid, "SIGKILL"); });
  }
  proc.on("exit", () => { if (proc.pid) liveGroups.delete(proc.pid); });
  return proc;
}
