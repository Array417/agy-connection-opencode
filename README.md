# opencode-antigravity-acp

OpenCode provider that runs the official Antigravity CLI (`agy acp`) the same way
OpenCode's Claude Agent provider runs `claude`:

- agy's own login; the bridge never reads tokens.
- One persistent ACP session per OpenCode session and working directory.
  `agy acp --process-per-session` runs each session in its own worker.
- agy's built-in tools are turned off by the `opencode-bridge` custom agent (`tools: []`).
  What remains is `call_mcp_tool`, `list_resources`, `read_resource` and `manage_task`
  (always injected). agy's own system prompt is kept.
- OpenCode's tools reach agy through a stdio MCP shim. A tool call is held, returned to
  OpenCode as a normal tool call (OpenCode runs it, with its permissions), and the result
  is released back to agy.
- The bridge approves ACP permission requests only for the active turn's exact
  `opencode_<random>` server and registered tools. Other requests, including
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
mkdir -p ~/.gemini/config/agents && cp agents/opencode-bridge.md ~/.gemini/config/agents/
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
`cancelGraceMs` (default 10000).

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
- A model or effort selection error stops the turn before sending the prompt.
  The next request can retry. History hashes advance only after a successful,
  non-cancelled response. State writes use a private temporary file and atomic rename.
- Providers with matching settings share an `agy acp` front process. It runs in
  its own process group; unloading the plugin (or OpenCode exiting) stops the group.
- Attachments: images as ACP `image`, text files as embedded `resource`, others as `blob`.

### Cancelling

Interrupting a turn sends ACP `session/cancel` and answers any tool call agy is waiting
on with "Cancelled by user." If agy hasn't ended the turn `cancelGraceMs` later (default
10 s), the agy process group is stopped (SIGTERM, then SIGKILL). The next turn starts a
new process and resumes every session from the state file. Other sessions' running turns
end with an error in that case, since the process is shared.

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
    after cancel, shutdown.
- `npm run test:live` — real agy, a little quota: one tool round trip (`smoke.mjs`),
  `features.mjs` (config change, restart, idle resume, image, catch-up, edited history,
  no `read_file`), and `live-compact.mjs` (agy's `/compact` through ACP).
