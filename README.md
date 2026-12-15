# opencode-antigravity-acp

OpenCode provider that runs the official Antigravity CLI (`agy acp`) the same way
OpenCode's Claude Agent provider runs `claude`:

- agy's own login; the bridge never reads tokens.
- One persistent ACP session per OpenCode session and working directory.
  `agy acp --process-per-session` runs each session in its own worker.
- The `opencode-bridge` custom agent turns off agy's built-in tools except
  `generate_image`. agy always injects `call_mcp_tool`, `list_resources`,
  `read_resource` and `manage_task`. agy's own system prompt is kept.
- `generate_image` runs inside agy and needs no permission. agy saves the image in its
  data folder (`~/.gemini/<appDataDir>/brain/<session>/`), not in the project, and
  ACP reports no path; the bridge shows the saved path as reasoning. To put the image
  in the project, the model copies it with OpenCode's shell tool, so the write goes
  through OpenCode's permissions. OpenCode's own `generate_image` is not offered to
  agy models, so they see one image tool; other providers keep it.
  agy's file tools stay off: in agy 1.5.31 `read_file` read a file outside the
  workspace without a permission request.
- OpenCode's tools reach agy through a stdio MCP shim. A tool call is held, returned to
  OpenCode as a normal tool call (OpenCode runs it, with its permissions), and the result
  is released back to agy.
- The bridge approves ACP permission requests only for the active turn's exact
  `opencode_<session hash>` server and registered tools. The name stays the same
  across resume because it is in the system prompt; a new name would invalidate
  the provider's prompt cache. Other requests, including
  read/search requests from other servers, are rejected or cancelled.
  Each registration gets a fresh random socket token passed to the shim via
  its environment. The bridge checks it on every call and never saves it in the session map on disk.
- The plugin keeps agy's native prompt and filters OpenCode's default prompt,
  `core/date` and `core/environment` in its provider-scoped `context` hook.
  Custom roles, AGENTS.md, skills, MCP instructions and other sources stay in
  order. If source metadata is missing or out of sync, instruction text is kept.
- The remaining instructions, plus the MCP tool schemas (agy would otherwise read them from
  disk with `read_file`), is added with ACP `_meta.antigravity.systemPrompt.append`.
  Startup requires `agentCapabilities._meta.antigravity.systemPrompt.append: true`
  from ACP `initialize` (verified with agy 1.5.30).

## Setup

```sh
npm install && npm run build
mkdir -p ~/.gemini/config/agents && cp agents/opencode-bridge.md agents/opencode-search.md ~/.gemini/config/agents/
```

`~/.config/opencode/opencode.jsonc` — the plugin registers the `antigravity` provider
itself; no `provider` entry is needed:

```jsonc
"plugins": [
  {
    "package": "file:///ABSOLUTE/PATH",   // loads ./server -> dist/plugin.js
    "options": { "logFile": "/ABSOLUTE/PATH/bridge.log" }   // all optional
  }
]
```

Options: `providerID` (default `antigravity`), `name`, `agyPath`, `appDataDir`, `idleMs`,
`stateFile`, `nodePath`, `logFile`, `compactAt` (default 400000, 0 = off),
`cancelGraceMs` (default 10000), `searchModel` (default `gemini-4-neon:low`, `false` = no
search provider).

### Web search

The plugin also adds an OpenCode web search provider that runs agy's Google
`search_web`, the way OpenCode's Claude Agent offers Claude Code's WebSearch. Any
model can use it. It is never picked automatically:

```jsonc
"websearch": { "provider": "antigravity" }
```

Each search starts a throwaway `agy acp --agent opencode-search` outside the project.
That agent has only `search_web` (the bridge's main agent has only `generate_image`),
and any permission request in the search session is refused. agy's ACP stream does
not include the raw results, so the search model writes a digest of them with cited
links. The first result carries that digest; the rest are the cited links. Google's
grounding redirects are resolved with one HTTP request each (no redirect followed);
on failure the redirect URL is kept.

A search is one agy turn on `searchModel` and uses quota: in tests about 7K tokens
and 20–25 s. It stops after 90 s or when OpenCode cancels the tool call.
The digest is the search model's wording, so check important facts against the sources.

### Sign-in and `/connect`

Sign in once with `agy login` in a terminal (`agy login --status` checks it). The plugin
also lists **Antigravity (agy)** in `/connect` with one `external` method, "Antigravity CLI
login (agy login)", the same way OpenCode's Claude Agent integration works: connecting
stores no secret, only a reference that this provider uses agy's own login. agy keeps its
credentials in the system keyring; the bridge never reads them. The provider is enabled
whether or not you connect.

### Models and effort

The model list comes from `agy models` (cached in
`~/.local/state/opencode-antigravity-acp/models.json`, refreshed in the background at most
once a day; a built-in copy is used until the first run). agy's IDs are grouped into base
models with the effort as OpenCode variants:

| OpenCode | agy |
| --- | --- |
| `antigravity/gemini-4-neon#high` | model `gemini-4-neon`, thought level `high` |
| `antigravity/gemini-4-hydrogen#xhigh` | `gemini-4-hydrogen`, `xhigh` |
| `antigravity/claude-opus-5-5#medium` | `claude-opus-5-5`, `medium` |
| `antigravity/gemini-pro-orchestrator` | no variants; agy's own level |

Switch effort with OpenCode's variant picker. Without a variant agy keeps its current level.
The old `model:effort` form (`gemini-4-neon:high`) still works.

After rebuilding, restart the OpenCode background service (it caches the provider module),
or test with `opencode run --standalone -m antigravity/gemini-4-neon#high "..."`.

Use the plugin for OpenCode. Loading `dist/index.js` alone does not install the
`model.request` hook, so untagged requests will be refused.

Requires `node` on `PATH` (runs the MCP shim).

## Isolation from your own agy use

`agy acp` runs with `--app-data-dir antigravity-opencode-bridge` (option `appDataDir`,
relative to `~/.gemini`; `false` = agy's default `antigravity-cli`). The bridge's
conversations, artifacts (`brain/`), knowledge and other agy state live in
`~/.gemini/antigravity-opencode-bridge`, so:

- whatever agy remembers from your own use is not loaded into OpenCode sessions;
- OpenCode sessions never add to what agy remembers for your own use;
- CLI skills in `~/.gemini/antigravity-cli/skills` are not loaded.

Sign-in is shared (agy keeps credentials in the system keyring). `~/.gemini/config`
(global custom agents, rules, MCP config) is still read; the `opencode-bridge` agent
lives there.

agy has no documented setting to turn memory off. Its binary has `disableMemory` /
`disableAutoGenerateMemories`, but as internal protobuf fields, not `settings.json`
keys, so the bridge doesn't rely on them.

## Session lifecycle

- `x-opencode-session-id` is required. The plugin also requires a resolved directory.
  A hash of session ID and directory maps to the agy session in
  `~/.local/state/opencode-antigravity-acp/sessions.json` (option `stateFile`).
  On upgrade, the first selected model's previous mapping is used if available.
  Separate old model transcripts aren't merged.
- Tools or system prompt changed (e.g. agent switch): `session/close` + `session/resume`
  with the new MCP server and prompt. Nothing is replayed.
- OpenCode restart, idle close (`idleMs`, default 5 min): resumed the same way.
- Turns queue per conversation until the ACP prompt finishes, including time
  spent waiting for tools. Tool results continue that turn. Other sessions run independently.
  A new user message while agy still waits for tool results means OpenCode abandoned
  those calls (e.g. the tool step failed): the old turn is cancelled, not waited for.
- A model or effort selection error stops the turn before sending the prompt.
  The next request can retry. History hashes advance only after a successful,
  non-cancelled response. State writes use a private temporary file and atomic rename.
  A state file that is not valid JSON is moved aside (`sessions.json.corrupt-<time>`)
  and its sessions start new. Two OpenCode processes sharing one state file can
  overwrite each other's newest mapping; the affected session then starts new.
- agy runs with `--disable-telemetry`. Models whose terms require telemetry (the
  Antigravity terms name Anthropic Fable 5 / 5.1) may refuse to run through the bridge.
- Providers with matching settings share an `agy acp` front process. It runs in
  its own process group; unloading the plugin (or OpenCode exiting) stops the group.
- Attachments: images as ACP `image`, text files as embedded `resource`, others as `blob`.

### Cancelling

Interrupting a turn sends ACP `session/cancel` and answers any tool call agy is waiting
on with "Cancelled by user." If agy hasn't ended the turn `cancelGraceMs` later (default
10 s), the agy process group is stopped (SIGTERM, then SIGKILL). The next turn starts a
new process and resumes every session from the state file. Other sessions' running turns
end with an error in that case, since the process is shared.

### Token usage

The final step reports agy's turn totals once, including any internal tool steps.
Input includes cache reads and writes. If `totalTokens` confirms that agy excluded
cache from `inputTokens`, the bridge adds it back. Output includes reasoning.
The original counters remain in `usage.raw`.

With `logFile` or `AGY_BRIDGE_LOG` enabled, the bridge logs the share of input
tokens read from cache, e.g. `cache hit 38.85% (2853/7344 input tokens)`.
This is a per-turn token ratio, not a quota discount or context occupancy.

### Proactive compaction

agy reports its context occupancy (`usage_update.used`). The threshold is the lower
of `compactAt` (default 400K) and 80% of the reported window (`usage_update.size`).
When switching models, the bridge uses the target model's previously observed
window if available, otherwise the last reported session size. At the threshold, the next
turn first sends agy's own `/compact`, shown as a short reasoning block ("Compacting
agy's context: 412k tokens ≥ compactAt 400k… done in 11.8s."). agy keeps what it learned;
the occupancy is unknown until the next normal turn reports it. It can't run inside one
long turn. `compactAt: 0` turns it off.

## Only agent turns reach agy

The plugin (`dist/plugin.js`) handles OpenCode's auxiliary requests without agy:

- `title`: the first line of the first user message (max 60 chars).
- `compaction`: OpenCode records a bounded text transcript with a marker.
  agy keeps its own context and recognises the marker on the next turn.
- `retry`: off. A retry would re-send a turn after agy may already have run tools.
- `model.request`: tags each request with its kind (`x-agy-bridge-kind`).

Streaming and non-streaming requests require `x-agy-bridge-kind: primary`, a
nonblank `x-opencode-session-id`, and at least one function tool. The kind
header classifies requests; it does not authenticate the caller.

## History and model switching

All agy models and effort levels share the conversation's worker and native history.
Model switches use `session/set_config_option` without replaying the conversation.
After turns with another provider, the bridge sends missed turns as a
`<conversation-checkpoint>` before the current message.
This includes user and assistant text, attachment names, tool arguments and results,
but omits reasoning. Entries are clipped at 4,000 characters; older entries are
dropped to fit a 24 KB content budget. Editing or undoing an observed user turn
starts a fresh agy session with a checkpoint of the revised history.
Workers share the configured agy data directory, login and global settings.

## Test

### Claude Agent benchmark

After `npm run build`, run `npm run benchmark` for the recorded Claude Haiku
5.5 baseline and a quota-free fake ACP check. The prompts and `result.usage`
counters come from OpenCode's [text, text-resume and tools recordings](https://github.com/anomalyco/opencode/tree/7f8f9cba1a5c00929079726bc40edfba9a24911e/packages/core/test/plugin/provider/claude-agent/fixtures/recordings).

`npm run benchmark -- --live` uses subscription quota for four turns each on
Gemini 4 Neon Low and Claude Sonnet 5.5 Low. To run just one, append its model
ID, e.g. `npm run benchmark -- --live gemini-4-neon:low`.

The first three turns check exact marker recall, including a process restart
and native resume without history replay. A separate session must look up both
markers, confirm them and reply with only the final marker. `paired` shows
whether both lookups reached OpenCode in one step; it is informational, because
agy 1.5.30 starts an MCP call only after the previous one returns.
Both fixture tools are registered even for memory turns because this provider
requires tools. Model, native prompts and cache state differ from the recordings.

`fresh`, `write` and `read` split input; `hit` is read/input. Thinking is
included in output. `context` is the last reported occupancy, and `ms` includes
session setup. Fake counts are omitted; recorded counts are individual samples.

### Other tests

- `npm run test:prompt` — after building, compare the unfiltered and filtered
  `systemPrompt.append` for default and custom agents with the installed OpenCode
  CLI and fake agy. Uses synthetic instructions and checks that project rules,
  custom roles and MCP schemas survive. No model calls. Paths and IDs are normalized.
  To count the same prompts with Gemini 2.5 Flash and 3.5 Flash, install
  `google-genai[local-tokenizer-transformers]` in a Python environment and run
  `TOKENIZER_PYTHON=/path/to/python npm run test:prompt`. The lighter
  `google-genai[local-tokenizer]` install without Transformers runs 2.5 only.
  Tokenizer files download on first use. These counts are proxies, not Gemini 4
  usage, quota savings or a measure of answer quality.
- `node test/live-switch.mjs` — three real turns using Gemini Neon → Claude Sonnet
  → Gemini Neon. Checks recall of two random codes without history replay. Uses quota.
- `npm test` — no agy, no quota:
  - `test/unit.mjs`: history planning, compaction detection, request refusal, model catalog.
  - `test/fake.mjs`: the provider against `test/fixtures/fake-agy.mjs`, a stand-in for
    `agy acp` (ACP server + MCP client): tool round trip, system prompt, effort, resume
    after restart, isolation, socket authentication, divergence, agent switch, proactive compaction, forced stop
    after cancel, shutdown, web search.
- `npm run test:live` — real agy, a little quota: one tool round trip (`smoke.mjs`),
  `features.mjs` (config change, restart, idle resume, image, catch-up, edited history,
  no `read_file`), and `live-compact.mjs` (agy's `/compact` through ACP).
