import type { LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3Warning } from "@ai-sdk/provider";
import type { EventQueue } from "../agy/session.js";

// Wait this long after a tool call for agy to issue parallel calls before
// handing the batch to OpenCode. agy 1.5.30 runs MCP calls one at a time: it
// starts the next only after the previous result, so a longer wait only adds latency.
const TOOL_BATCH_MS = 150;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function toUsage(u: any): LanguageModelV3Usage {
  const input = tokenCount(u?.inputTokens);
  const output = tokenCount(u?.outputTokens);
  const total = tokenCount(u?.totalTokens);
  const cacheRead = tokenCount(u?.cachedReadTokens);
  const cacheWrite = tokenCount(u?.cachedWriteTokens);
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const reasoning = tokenCount(u?.thoughtTokens);

  // ACP includes cache in input. Some agy turns report it separately; only
  // add it back when the reported total confirms that accounting.
  let inclusive = input;
  if (input !== undefined && output !== undefined && total === input + cached + output) {
    inclusive = total - output;
  }
  const noCache = inclusive !== undefined && inclusive >= cached &&
    (cacheRead !== undefined || cacheWrite !== undefined) ? inclusive - cached : undefined;
  const text = output !== undefined && reasoning !== undefined && reasoning <= output ? output - reasoning : undefined;
  return {
    inputTokens: { total: inclusive, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text, reasoning },
    raw: u,
  };
}

export function toStream(events: EventQueue, warnings: SharedV3Warning[], cancel: () => void, log: (message: string) => void) {
  let n = 0;
  return new ReadableStream<LanguageModelV3StreamPart>({
    cancel,
    async start(c) {
      c.enqueue({ type: "stream-start", warnings });
      let open: { kind: "text" | "reasoning"; id: string } | undefined;
      const close = () => {
        if (open) c.enqueue({ type: `${open.kind}-end`, id: open.id } as LanguageModelV3StreamPart);
        open = undefined;
      };
      const delta = (kind: "text" | "reasoning", d: string) => {
        if (open?.kind !== kind) { close(); open = { kind, id: `${kind}-${n++}` }; c.enqueue({ type: `${kind}-start`, id: open.id } as LanguageModelV3StreamPart); }
        c.enqueue({ type: `${kind}-delta`, id: open.id, delta: d } as LanguageModelV3StreamPart);
      };

      for (;;) {
        const e = await events.next();
        if (e.type === "text" || e.type === "reasoning") { delta(e.type, e.delta); continue; }
        if (e.type === "error") { close(); c.enqueue({ type: "error", error: e.error }); c.close(); return; }
        if (e.type === "end") {
          close();
          const unified = e.stopReason === "max_tokens" ? "length" : e.stopReason === "refusal" ? "content-filter" : e.stopReason === "cancelled" ? "other" : "stop";
          const usage = toUsage(e.usage);
          const { total, cacheRead, noCache } = usage.inputTokens;
          if (total && cacheRead !== undefined && noCache !== undefined) {
            log(`cache hit ${((cacheRead / total) * 100).toFixed(2)}% (${cacheRead}/${total} input tokens)`);
          }
          c.enqueue({ type: "finish", finishReason: { unified, raw: e.stopReason }, usage });
          c.close();
          return;
        }
        // tool-call: collect any parallel calls, then end this step.
        close();
        let tc: typeof e | undefined = e;
        while (tc?.type === "tool-call") {
          c.enqueue({ type: "tool-call", toolCallId: tc.id, toolName: tc.name, input: JSON.stringify(tc.input ?? {}) });
          const nxt = await events.nextWithin(TOOL_BATCH_MS);
          if (nxt && nxt.type !== "tool-call") events.unshift(nxt); // belongs to the next step
          tc = nxt?.type === "tool-call" ? nxt : undefined;
        }
        c.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: toUsage(undefined) });
        c.close();
        return;
      }
    },
  });
}
