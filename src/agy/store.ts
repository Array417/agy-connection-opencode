import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { sessionKey, type ResumeState, type Session } from "./session.js";

type Store = Record<string, ResumeState & { cwd: string; at: number }>;

function validEntry(entry: Store[string]) {
  return typeof entry?.acpId === "string" && entry.acpId.trim() !== "" &&
    typeof entry.cwd === "string" && entry.cwd.trim() !== "" &&
    Number.isFinite(entry.at) && entry.at >= 0 &&
    [entry.seen, entry.fingerprints].every(list => list === undefined ||
      (Array.isArray(list) && list.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)))) &&
    [entry.contextUsed, entry.contextSize].every(n => n === undefined || (Number.isFinite(n) && n >= 0)) &&
    (entry.contextModel === undefined || typeof entry.contextModel === "string") &&
    (entry.reply === undefined || (typeof entry.reply === "string" && /^[a-f0-9]{64}$/.test(entry.reply)));
}

export class SessionStore {
  constructor(private file: string | undefined, private log: (message: string) => void) {}

  lookup(key: string, legacyKey: string): ResumeState | undefined {
    const store = this.readStore();
    return store[key] ?? store[legacyKey];
  }

  remove(id: string) {
    const store = this.readStore();
    let changed = false;
    for (const [key, entry] of Object.entries(store)) {
      if (entry?.cwd && key === sessionKey(id, entry.cwd)) {
        delete store[key];
        changed = true;
      }
    }
    if (changed) this.writeStore(store);
  }

  /** Persist local history hashes for resume. */
  setSeen(s: Session, seen: string[], legacyKey?: string) {
    const store = this.readStore();
    // Once migrated, the old per-model key must not resurrect a deleted session.
    if (legacyKey && !store[s.key]) delete store[legacyKey];
    store[s.key] = { acpId: s.acpId, cwd: s.cwd, at: Date.now(), seen, fingerprints: s.fingerprints, reply: s.reply,
      contextUsed: s.contextUsed, contextSize: s.contextSize, contextModel: s.contextModel };
    this.writeStore(store);
    s.seen = seen;
  }

  private readStore(): Store {
    let raw: string;
    try { raw = readFileSync(this.stateFile, "utf8"); } catch (error: any) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
    try {
      const store: Store = JSON.parse(raw);
      if (store && typeof store === "object" && !Array.isArray(store)) {
        for (const [key, entry] of Object.entries(store)) {
          if (!validEntry(entry)) delete store[key];
        }
        return store;
      }
    } catch { /* set aside below */ }
    // A damaged file must not fail every turn. Its sessions start new.
    const aside = `${this.stateFile}.corrupt-${Date.now()}`;
    renameSync(this.stateFile, aside);
    this.log("invalid state file moved aside");
    return {};
  }

  private writeStore(store: Store) {
    // Keep the newest 500 mappings.
    const entries = Object.entries(store).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temp = `${this.stateFile}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(Object.fromEntries(entries), null, 1), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.stateFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private get stateFile() {
    return this.file ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "opencode-antigravity-acp", "sessions.json");
  }
}
