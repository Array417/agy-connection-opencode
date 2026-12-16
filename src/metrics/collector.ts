import { appendFileSync } from "node:fs";
import { toUsage } from "../language-model/stream.js";

// Only numeric observations and fixed labels may reach the file.
export class TurnMetrics {
  private started = performance.now();
  private ttftMs?: number;
  private readyMs?: number;
  private pending: number[] = [];
  private rounds: number[] = [];
  private returns: number[] = [];
  private done = false;
  mode: "cold" | "warm" | "resume" | "new" | "setup" = "setup";
  resumeMs?: number;

  constructor(private file: string) {}
  ready() { this.readyMs = performance.now() - this.started; }
  output(text = false) {
    const now = performance.now();
    if (text) this.ttftMs ??= now - this.started;
    for (const start of this.pending) this.rounds.push(now - start);
    this.pending.length = 0;
  }
  tool() {
    this.output();
    const start = performance.now();
    return () => {
      this.returns.push(performance.now() - start);
      this.pending.push(start);
    };
  }
  finish(outcome: "ok" | "cancelled" | "error", usage?: unknown) {
    if (this.done) return;
    this.done = true;
    const { inputTokens, outputTokens } = toUsage(usage);
    const row = {
      at: Date.now(), mode: this.mode, outcome, readyMs: this.readyMs, resumeMs: this.resumeMs,
      ttftMs: this.ttftMs, totalMs: performance.now() - this.started,
      toolReturnMs: this.returns, toolRoundTripMs: this.rounds,
      input: inputTokens.total, output: outputTokens.total, cacheRead: inputTokens.cacheRead,
    };
    try { appendFileSync(this.file, JSON.stringify(row) + "\n", { mode: 0o600 }); }
    catch { console.warn("antigravity: cannot append metrics; check metricsFile"); }
  }
}
