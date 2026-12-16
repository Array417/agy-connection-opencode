// OpenCode V2 plugin that keeps auxiliary requests away from agy. Every hook is
// scoped to the bridge's provider, so other models are unaffected.
//  - context:       retain the agent role and project instructions alongside agy's native prompt.
//  - title:         first line of the first user message; no agy call.
//  - compaction:    plain-text transcript recorded by OpenCode; no agy call.
//                   agy keeps its own full context (see COMPACTION_MARKER).
//  - retry:         off; a retry would re-send a turn after agy may have run tools.
//  - model.request: tags the request kind (the provider refuses anything that
//                   is not an agent turn) and the selected variant (= effort).
// It also fills the provider's model list from `agy models`.
import { Plugin } from "@opencode/plugin";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { search } from "./search.js";
import { createAntigravity, type AntigravitySettings } from "./provider.js";
import { join } from "node:path";
import { FALLBACK, group, isStale, readCache, runAgyModels, toModelInfo, writeCache, type AgyModel } from "./agy/catalog.js";
import { agySystem, KIND_HEADER, VARIANT_HEADER } from "./context/instructions.js";
import { COMPACTION_MARKER, transcript } from "./context/history.js";

export const DEFAULT_PROVIDER_ID = "antigravity";
const TITLE_MAX = 60;

export const PROVIDER_PACKAGE = "aisdk:opencode-antigravity-acp";

export default Plugin.define({
  id: "opencode-antigravity-acp",
  setup: async (ctx) => {
    const options = (ctx.options ?? {}) as AntigravitySettings & {
      providerID?: string;
      name?: string;
      /** agy model for web searches ("gemini-4-neon:low" by default); false removes the search provider. */
      searchModel?: string | false;
    };
    const providerID = String(options.providerID ?? DEFAULT_PROVIDER_ID);
    const scope = { providerID };

    // The provider is registered here (an `aisdk:` package served by the hooks
    // below), so it shares this module and can resolve each session's directory.
    const provider = createAntigravity({
      ...options,
      resolveCwd: async (sessionID) => {
        const info = (await ctx.session.get({ sessionID }).catch(() => undefined)) as any;
        const dir = info?.location?.directory;
        return dir ? (info.subpath ? join(dir, info.subpath) : dir) : undefined;
      },
    }, ctx.location.directory);

    // Model list: cached `agy models` output (or a built-in copy) right away,
    // refreshed in the background when missing or older than a day.
    const cacheFile = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "opencode-antigravity-acp", "models.json");
    const cached = readCache(cacheFile);
    let models: AgyModel[] = cached?.models ?? FALLBACK;
    const catalog = await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: providerID, name: options.name ?? "Antigravity (agy)", activation: "enabled", package: PROVIDER_PACKAGE } as any,
        models: group(models).map((m) => toModelInfo(providerID, m, provider.contextWindow(m.id))) as any,
      });
    });
    // Show agy in /connect. "external" stores no secret: agy keeps its own
    // sign-in in the system keyring and the bridge never reads it; connecting
    // only records that this provider uses agy's login.
    const integration = await ctx.integration.transform((editor) => {
      editor.method.update({
        integrationID: providerID,
        method: { id: "agy", type: "external", label: "Antigravity CLI login (agy login)" },
      });
      editor.update(providerID, (i) => { i.name = options.name ?? "Antigravity (agy)"; });
    });

    // Google search through agy's own search_web, for any model. Never the
    // default: select it with `"websearch": { "provider": "antigravity" }`.
    const websearch = await ctx.websearch.transform((editor) => {
      if (options.searchModel === false) return;
      editor.add({
        id: providerID,
        name: options.name ?? "Antigravity (agy)",
        execute: (input, { signal }) => search(input.query, {
          agyPath: options.agyPath,
          appDataDir: options.appDataDir,
          model: options.searchModel || undefined,
          log: options.log ?? (options.logFile ? (m) => appendFileSync(options.logFile!, `${new Date().toISOString()} ${m}\n`) : undefined),
        }, signal),
      });
    });

    const sdk = await ctx.aisdk.hook("sdk", (input) => {
      input.sdk = provider;
    }, scope);
    const language = await ctx.aisdk.hook("language", (input) => {
      input.language = provider.languageModel(input.model.id);
    }, scope);
    if (!cached || isStale(cached.savedAt)) {
      void runAgyModels(options.agyPath).then(async (fresh) => {
        writeCache(cacheFile, fresh);
        if (JSON.stringify(fresh) === JSON.stringify(models)) return;
        models = fresh;
        await ctx.provider.reload();
      }).catch((e) => console.warn("[opencode-antigravity-acp] agy models failed; using the saved or built-in list:", e?.message ?? e));
    }

    const registrations = [
      catalog,
      integration,
      websearch,
      sdk,
      language,
      await ctx.session.hook("experimental.idle", async event => {
        const background = event.background.length > 0;
        const info = background ? undefined : await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
        await provider.idle(event.sessionID, background, !!info?.parentID);
      }),
      await ctx.session.hook("context", async (event) => {
        const agent = await ctx.agent.get({ agentID: event.agent }).catch(() => undefined);
        if (agent) event.system = agySystem(event.system, agent.data.system);
        // The SDK conversion may flatten an error result to an ordinary text block.
        event.messages = event.messages.map(message => {
          if (message.role !== "tool" && message.role !== "assistant") return message;
          const content = message.content.map(part => {
            if (part.type !== "tool-result" || part.result.type !== "error") return part;
            const toolAborted = (part.result.value as any)?.error?.type === "aborted";
            const meta = part.native ?? part.providerMetadata ?? {};
            const flags = { ...meta.antigravity, toolError: true, toolAborted };
            return { ...part, native: { ...meta, antigravity: flags } };
          });
          return { ...message, content } as typeof message;
        });
      }, scope),

      await ctx.session.hook("title", async (event) => {
        // event.messages is OpenCode's title prompt, not the conversation.
        const context = (await ctx.session.context({ sessionID: event.sessionID }).catch(() => [])) as any[];
        const first = context.find((m) => m.type === "user" && typeof m.text === "string" && m.text.trim());
        event.result = titleFrom(first?.text ?? fromTitlePrompt(event.messages as any[]));
      }, scope),

      await ctx.session.hook("compaction", (event) => {
        event.result = {
          summary: [
            COMPACTION_MARKER,
            "agy still holds this conversation in its own session; nothing was sent to agy for this compaction.",
            "Plain-text transcript up to this point (reasoning omitted, tool output clipped):",
            "",
            transcript(event.messages as any[]),
          ].join("\n"),
        };
      }, scope),

      await ctx.session.hook("retry", (event) => {
        event.decision = { retry: false };
      }, scope),

      await ctx.session.hook("model.request", (event) => {
        event.headers[KIND_HEADER] = event.kind;
        if (event.model.variant) event.headers[VARIANT_HEADER] = event.model.variant;
      }, scope),
    ];

    const off = provider.onWindowChange(() => void ctx.provider.reload().catch(console.warn));
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal })) {
        await provider.remove(event.data.sessionID).catch(console.warn);
      }
    })().catch(error => { if (!signal.aborted) console.warn("antigravity: session events unavailable", error); });
    return async () => {
      controller.abort();
      off();
      await Promise.all(registrations.map((r) => r.dispose().catch(() => undefined)));
      await provider.shutdown().catch(() => undefined);
    };
  },
});

function titleFrom(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "agy session";
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/** Fallback: the first message is quoted in OpenCode's title prompt as <message>…</message>. */
function fromTitlePrompt(messages: any[]): string {
  const text = messages.filter((m) => m.role === "user").map(textOf).join("\n");
  return /<message>\s*([\s\S]*?)\s*<\/message>/.exec(text)?.[1] ?? "";
}

function textOf(m: any): string {
  if (typeof m.content === "string") return m.content;
  return (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
}
