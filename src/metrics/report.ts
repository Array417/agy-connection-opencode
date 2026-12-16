import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[2];
if (!file) throw new Error("Usage: npm run metrics -- /path/to/metrics.jsonl");
const samples = new Map<string, number[]>();
let turns = 0, errors = 0, input = 0, output = 0, cached = 0, measured = 0;
function add(name: string, value: number) {
  if (!Number.isFinite(value)) return;
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name)!.push(value);
}
for await (const line of createInterface({ input: createReadStream(file) })) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  turns++;
  if (r.outcome === "error") errors++;
  add(`${r.mode} ready`, r.readyMs);
  add("resume RPC", r.resumeMs);
  add("TTFT", r.ttftMs);
  add("total", r.totalMs);
  for (const ms of r.toolReturnMs) add("tool return", ms);
  for (const ms of r.toolRoundTripMs) add("tool round trip", ms);
  input += r.input ?? 0;
  output += r.output ?? 0;
  if (r.cacheRead != null && r.input) { measured += r.input; cached += r.cacheRead; }
}
const rate = (n: number, d: number) => d ? `${(100 * n / d).toFixed(2)}%` : "n/a";
console.log({ turns, input, output, warm: rate(samples.get("warm ready")?.length ?? 0, turns),
  errors: rate(errors, turns), cacheHit: rate(cached, measured) });
console.table([...samples].map(([metric, values]) => {
  values.sort((a, b) => a - b);
  const n = values.length;
  const percentile = (p: number) => values[Math.ceil(p * n) - 1].toFixed(2);
  return { metric, n, meanMs: (values.reduce((a, b) => a + b) / n).toFixed(2), p50Ms: percentile(.5), p95Ms: percentile(.95) };
}));
