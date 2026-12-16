import type { LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3Warning } from "@ai-sdk/provider";
import type { EventQueue } from "../agy/session.js";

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

/**
 * Usage reported to OpenCode for a finished turn, like OpenCode's Claude Agent provider:
 * input is the context of the last model call, not the sum of every call's context;
 * output covers the whole turn. agy reports only the turn's sum plus its context
 * occupancy (usage_update.used), so the sum is used as is only for a single model
 * call (no tools). Without the last call's breakdown, the occupancy is split by the
 * turn's cache ratio: OpenCode counts noCache + cacheRead + cacheWrite, not `total`.
 * The sum stays in `raw` and in the bridge log.
 */
export function turnUsage(raw: unknown, context: number | undefined, tools: boolean): LanguageModelV3Usage {
  const turn = toUsage(raw);
  if (!tools) return turn;
  const total = tokenCount(context);
  const { total: sum, cacheRead, cacheWrite } = turn.inputTokens;
  const known = total !== undefined && sum && (cacheRead !== undefined || cacheWrite !== undefined);
  const share = (n = 0) => known ? Math.floor(total * n / sum) : undefined;
  const read = share(cacheRead), write = share(cacheWrite);
  return {
    inputTokens: { total, noCache: total === undefined ? undefined : total - (read ?? 0) - (write ?? 0), cacheRead: read, cacheWrite: write },
    outputTokens: turn.outputTokens,
    raw: turn.raw,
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
          const { total, cacheRead, noCache } = toUsage(e.usage).inputTokens;
          if (total && cacheRead !== undefined && noCache !== undefined) {
            log(`cache hit ${((cacheRead / total) * 100).toFixed(2)}% (${cacheRead}/${total} input tokens)`);
          }
          c.enqueue({ type: "finish", finishReason: { unified, raw: e.stopReason }, usage: turnUsage(e.usage, e.context, !!e.tools) });
          c.close();
          return;
        }
        // Batch only queued calls: agy may wait for this result before issuing the next call.
        close();
        for (let tc: typeof e | undefined = e; tc; tc = events.takeToolCall()) {
          c.enqueue({ type: "tool-call", toolCallId: tc.id, toolName: tc.name, input: JSON.stringify(tc.input ?? {}) });
        }
        c.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: toUsage(undefined) });
        c.close();
        return;
      }
    },
  });
}
