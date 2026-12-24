# OpenCode、AGY 與 Claude Agent 的回答排版

## 2026-12-24 更新：Bridge 改為按請求保存指引

Bridge 現在仿照 Claude Agent，透過 `event.options.agyInstructions` 傳遞保存的字串。外部外掛的載入次序有別於內建提供者；為涵蓋 Ponytail 先執行的情況，[Bridge](../src/context/instructions.ts) 在有有效來源資料時只取 OpenCode 標有指引來源的段落，另取代理角色。獨立加入的無來源段落會略過，包括本次觀察到的模型身份和 worktree 提示。若完全沒有有效來源資料，會保留 hook 執行時首段之後的文字，較早的外掛注入可能仍在。主動附加技能和工具結果不經此篩選。

使用 OpenCode `v2.6.7`、Ponytail `5.4.0` 和 Fake ACP，在隔離設定下核對 `full`／`off`。統一臨時路徑及 MCP 名稱後，Gemini Neon `high` 的 `full`／`off` 從 28,727／25,864 bytes 變為 25,535／25,535 bytes。Sonnet 5.5 `high` 的 `full` 從 28,735 變為 25,535 bytes。兩種模型的自動規則均由一份降至零；指定技能及工具呼叫仍收到完整正文。這是傳輸內容檢查，沒有量度新版的真實模型回答或 token 用量。

## 2026-12-23 原始研究（以下均為改動前）

Bridge `83ac0bf` · OpenCode `v2.6.7` · agy `1.6.2`（最後一輪 `1.6.3`）· Ponytail `5.4.0`

Gemini 四組實測中，加入排版指引後，表格由 1/6 增至 6/6，但整體篇幅及每個分點都變長。Ponytail `full` 最明顯的影響是結尾交代略過事項；現有樣本不足以將 Gemini 少用表格歸因於 Ponytail。

## 哪一段指引真的送出？

| 主對話、首輪 | OpenCode 的 `event.system` 在 Ponytail 執行後 | 送往 CLI 的附加指引 |
|---|---|---|
| Claude Agent，`full` | 有 Ponytail 規則 | 無該規則；有專案指引和已註冊技能的說明 |
| AGY Gemini、AGY Sonnet，`full` | 有 Ponytail 規則 | 各有一份，內容相同 |
| 三者，`off` | 無 Ponytail 規則 | 無該規則；外掛仍有註冊技能 |

### Ponytail 自動注入與技能載入

本機載入的 Ponytail `5.4.0` 使用 OpenCode V2，模式為 `full`。外掛每次在 `context` 和 `compaction` [讀取模式並附加一段文字](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/.opencode/plugins/ponytail.mjs#L144-L154)，不檢查問題是否涉及程式碼，也不用先呼叫工具。`lite`、`full`、`ultra` 都會[讀取 `SKILL.md`、去掉檔頭並篩選級別](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/hooks/ponytail-instructions.js#L11-L41)，再[加上模式標記](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/hooks/ponytail-instructions.js#L77-L91)。[要求結尾交代未檢查事項及風險](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/skills/ponytail/SKILL.md#L13-L17)是共用規則。

| 路徑 | Claude Agent 主對話 | Bridge Gemini、Sonnet |
|---|---|---|
| 技能目錄 | 附加系統指引有 ID、名稱及描述 | 同左 |
| 外掛自動規則（`full`） | 未進入 SDK 的 `appendSystemPrompt` | `systemPrompt.append` 增加 2,863 bytes |
| 指定 `skills: [{id: "ponytail"}]` | 完整正文在 user 訊息內，位於問題之前 | 完整正文在 ACP 使用者輸入內 |
| 呼叫 `skill({id: "ponytail"})` | 完整正文經 OpenCode MCP 工具結果傳回 | 同左 |

兩種主動載入都用 [`Skill.prepare`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/skill.ts#L321-L341) 生成 `<skill_content>`。此處的「完整正文」指 Ponytail 的 Markdown 去掉 YAML 檔頭和首尾空白；附帶的檔案清單只列路徑。這與[技能目錄的摘要](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/skill/instructions.ts#L9-L76)分開。

- **使用者附加：** [按 ID 準備附件](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/prompt.ts#L34-L94) → [放在提問前](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/to-llm-message.ts#L149-L153) → [轉為 Claude 文字區塊](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/language-model/convert-to-claude-message.ts#L9-L22)。同一提示重複附加相同 ID 只放一次正文。
- **模型呼叫：** OpenCode 的 [`skill` 工具](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/skill.ts#L45-L67)先檢查 `skill` 權限，成功後才回傳正文。測試只確認 Ponytail 在當回合的傳遞；大型工具結果及[壓縮後的近期紀錄](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/recent-text.ts#L39-L84)可能截短。

`off` 只略過自動規則。其餘三條路徑在 `full` 和 `off` 都有效。因此 Bridge 在 `full` 下再載入技能，會收到兩份有重疊的指引。另需區分 [`/ponytail off` 指令](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/.opencode/plugins/ponytail.mjs#L114-L139)：外掛會儲存模式，並把[命令範本](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/.opencode/command/ponytail.md)當使用者文字送出。範本本身仍含精簡開發要求。比較模式宜用新會話，避免舊訊息影響結果。

**怎樣明確附加技能？** OpenCode `v2.6.7` 的 TypeScript TUI 可從 [`@` 自動完成清單](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/component/prompt/autocomplete.tsx#L569-L581)或 [`/skills` 選單](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/component/prompt/index.tsx#L677-L707)選取 `ponytail`。只鍵入 `@ponytail` 而未選取時，[送出時不會補建技能附件](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/component/prompt/index.tsx#L1355-L1363)。`dev` 的 [a258b4a](https://github.com/anomalyco/opencode/blob/a258b4aceb3fbf8db1320445545d0a7ebd911a4b/packages/tui/src/component/prompt/index.tsx#L1361-L1375) 已在非 shell 模式[辨識直接鍵入的已知技能 ID](https://github.com/anomalyco/opencode/blob/a258b4aceb3fbf8db1320445545d0a7ebd911a4b/packages/tui/src/prompt/mention.ts#L106-L137)。兩版的 [Claude Agent `instructions.ts`](https://github.com/anomalyco/opencode/blob/a258b4aceb3fbf8db1320445545d0a7ebd911a4b/packages/core/src/plugin/provider/claude-agent/instructions.ts) 逐字相同。此版本差異依據源碼，未操作 TUI。

### 官方 Claude Agent

1. OpenCode 先放入角色或[預設提示詞](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/prompt/system.txt#L1-L12)，再放專案等指引。[Claude Instructions](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/instructions.ts#L9-L54) 跳過第一段，另讀 `agent.data.system`，從後續來源排除 `core/date`、`core/environment`，把結果存成 `event.options.claudeCodeInstructions` 字串。
2. 提供者在[內建前置外掛](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/internal.ts#L229-L245)註冊，見[載入順序](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/supervisor.ts#L94-L98)和[執行順序](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/hooks.ts#L75-L105)。[Ponytail](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/.opencode/plugins/ponytail.mjs#L144-L154) 隨後才把[規則](https://github.com/DietrichGebert/ponytail/blob/v5.4.0/skills/ponytail/SKILL.md#L15)加到 `event.system`，已建立的字串不會跟着更新。這項差異只涉及這類後加的指引；自訂角色和原先載入的 `AGENTS.md` 仍會傳送。
3. [主對話](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts#L43-L62)使用 [`claude_code` preset](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/language-model/system-prompt.ts#L6-L27)，附加執行環境說明、角色及上述指引。[SDK 設定](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/query-options.ts#L90-L154)有 `settingSources: []`、`disableAllHooks: true`，沒有指定 `outputStyle: "Concise"` 或表格格式。這些是 Claude Code 設定，與 OpenCode 外掛的執行順序分開。OpenCode 的 [verbosity 外掛](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/verbosity.ts#L10-L58)也不適用於本次兩個提供者。
4. [串流轉換](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/language-model/convert-claude-stream.ts#L122-L151)轉交文字，[TUI](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/routes/session/message-parts.tsx#L207-L241)渲染已有的 Markdown。沒有發現將段落改寫成表格的處理。Anthropic 的 [Concise](https://code.claude.com/docs/en/output-styles#concise) 是可選風格；[原生提示詞全文未公開](https://code.claude.com/docs/en/settings#can-i-edit-the-system-prompt)，不能排除其影響。

**為何 `skills: []` 仍能用技能？** [SDK 選項](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/query-options.ts#L95-L148)將 Claude Code 的 `skills`、`tools` 設為空陣列，另註冊 OpenCode 的 MCP 伺服器，允許 `mcp__opencode__*`。OpenCode 執行 `skill` 後，提供者[按工具呼叫 ID 收集結果](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts#L457-L476)，再[交回等待中的 MCP 呼叫](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts#L319-L329)。這一步毋須改寫系統指引。

**保存指引的時機。** 每次請求執行 hook 時都會重新建立字串。`snapshot: false` 是 Claude Code preset 的選項，不會讓字串追蹤後續的 `event.system` 變更。實際送出的 system 和工具都計入[啟動參數](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts#L77-L78)；參數改變時會[重開程序，若尚待工具結果則延後](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/claude/sessions.ts#L421-L428)。[有來源會話的 `generate`、`compaction`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts#L51-L62)也使用這組指引；沒有來源的輔助請求可改用 `utility()` 直接拼合 system 訊息。以下測試只涵蓋主對話。

### AGY Bridge

- [外掛入口](../src/plugin.ts#L104-L136)和[指引篩選](../src/context/instructions.ts#L13-L31)同樣更換首段、保留角色和專案指引。若較早的外掛已修改文字，使它與來源資料不符，Bridge 保留修改後的整段。Ponytail 5.4.0 在 V2 另加一段，正常保留，毋須觸發此例外。
- [模型呼叫](../src/language-model/model.ts#L47-L58)讀取轉換後的 system 訊息，[加入工具結構描述](../src/language-model/model.ts#L89-L121)，以 [`systemPrompt.append`](../src/tools/server.ts#L56-L64) 傳給 agy。Gemini 和 Sonnet 共用這條路徑。即使使用者要求不用工具，工具說明仍可出現在請求中。
- [專用 agent](../agents/opencode-bridge.md) 指示使用 OpenCode 工具及如何處理圖片。與直接 `agy -p` 相比，[啟動方式](../src/agy/host.ts#L142-L149)、[資料目錄](../src/agy/process.ts#L3-L4)、角色、可用工具及附加指引都可能不同。原生 CLI 不能單獨用來判斷 Ponytail 的影響。
- [收到文字](../src/agy/host.ts#L533-L540)後，[串流轉換](../src/language-model/stream.ts#L64-L76)直接傳送文字片段。該處沒有按模型篩掉 Markdown。

## 離線驗證

以獨立臨時 HOME 和 `opencode run --standalone`，各組在 `full`／`off` 之間固定專案指引標記、使用者文字和 `medium`。只載入研究所需的外掛，沒有複製使用者帳號或其他個人設定。以下量度的是提供者交給 CLI 的附加內容，無法觀察各服務最終的完整模型輸入。

- **AGY：兩個模型 × `full`／`off`，共四組。** 參考 [prompt-sim](../test/prompt-sim.mjs#L15-L32)，在臨時副本為 [Fake ACP](../test/fixtures/fake-agy.mjs#L79-L96) 加入兩款模型的 medium 選項，核對模型、推理等級、使用者請求及 `append`。統一臨時路徑與隨機 MCP 名稱後，兩模型只差名稱和 ID。各自從 `off` 切到 `full` 只增加同一段 **2,863 UTF-8 bytes**。逐字回傳含表格、粗體、空行及分點的測試文字，四組 OpenCode JSON 文字皆逐字相符。
- **技能傳遞：三條模型路徑 × `full`／`off` × 普通提問／附加技能／呼叫工具，18/18 個模擬回合完成。** 使用真實 OpenCode 和 Ponytail。附加組透過臨時 `prompt` hook 設定 `prompt.skills`；工具組由模擬程式指定呼叫 `skill`，實際由 OpenCode 執行。逐字比對 `SKILL.md` 去除檔頭和首尾空白後的整段正文，六個附加組及六個工具組皆吻合。未測模型會否自行選用技能。
  - **Claude Agent（6 組）：** `OPENCODE_CLAUDE_PATH` 指向模擬程式，按官方[文字](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/test/plugin/provider/claude-agent/fixtures/recordings/text.jsonl)和[工具](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/test/plugin/provider/claude-agent/fixtures/recordings/tools.jsonl)測試記錄模擬 CLI。統一臨時路徑後，六組 `initialize.appendSystemPrompt` 逐字一致。`full` 的後置 hook 可見自動規則，`claudeCodeInstructions` 沒有。另核對首個 user 訊息和 MCP 回應。
  - **AGY（12 組）：** 核對 [使用者文字區塊](../src/language-model/messages.ts#L10-L14)及 [MCP 結果](../src/language-model/model.ts#L66-L89)，用 Fake ACP 的 [`CALL skill {"id":"ponytail"}`](../test/fixtures/fake-agy.mjs#L131-L147) 取得回傳文字。逐對比較同模型、同載入方式的 `append`，統一路徑和 MCP 名稱後，六對均只相差同一段 2,863 bytes。
- **其他外掛對照（3/3 完成）：** 保持 Ponytail `off`，用另一個外掛在 `context` 末段以 `event.system.push()` 加入無關的測試文字。三組的 `event.system` 均有該文字，Claude Agent 交給 CLI 的 `append` 與普通 `off` 組相同，兩個 AGY 模型只多了該段文字。三者均保留 `AGENTS.md` 標記。這支持執行次序的解釋，未見針對 Ponytail 的特殊處理。

## 已有真實回覆

沿用之前 10 個會話、15 份回答，沒有新增模型請求。每條路徑各有兩個獨立首輪（快取系統比較、雲端選型），架構選型在雲端會話追問。相同問題均要求廣東話、不使用工具，沒有指定排版。按原始 Markdown 計算，字元數排除空白、包含格式標記。

| 路徑 | 首輪有表格 | 追問有表格 | 三題平均字元 |
|---|---:|---:|---:|
| Claude Agent Sonnet 5.5 | 1/2 | 0/1 | 930 |
| Bridge Sonnet 5.5 | 2/2 | 1/1 | 875 |
| 原生 agy Sonnet 5.5 | 2/2 | 1/1 | 937 |
| Bridge Gemini Neon | 0/2 | 0/1 | 916 |
| 原生 agy Gemini Neon | 1/2 | 1/1 | 1,441 |

Gemini 兩條路徑在雲端題都沒有用表格。獨立首輪中，表格差異只出現在快取題。Bridge Gemini 三題均以略過事項或風險收尾，符合 Ponytail 的明文要求。Bridge Sonnet 也收到同一規則，但只有快取題明確提到未核實資料。樣本不足以證明是哪個指引改變表格使用率，也不能推斷 Claude 不受提示詞影響。

## Gemini 四組實測：排版偏好與 Ponytail

使用 `antigravity/gemini-4-neon#medium`，固定專案、Bridge、`build` agent 及工具。每題四組並行，各開獨立新會話，總共 12 個首輪。OpenCode 用 `--standalone` 和臨時 HOME 隔離設定，只額外載入 Bridge 與 Ponytail；agy 沿用本機官方登入。舊的跨路徑測試未併入這組統計。

三題分別是「Redis、Memcached、Valkey 有咩分別？」、「一間 startup 應該用 AWS、GCP 定 Azure？」及「Monolith 同 Microservices 點揀？」。每題附上「請用廣東話答，唔好用工具。」C、D 的 `agents.build.system` 使用下列完整文字：

```text
# Response style

- Lead with the conclusion.
- Prefer tables for multi-option comparisons.
- Use short, descriptive headings.
- Keep one idea per bullet.
- Prefer flat lists over nested lists.
- Use bold selectively for key information.
- Prioritize readability over brevity.
- Follow explicit user formatting requests.
```

**模擬核對：** 先在四組各用 Fake ACP 驗證相同首題、模型與推理等級。統一臨時路徑及 MCP 隨機名稱後，附加提示詞只有兩項差異：Ponytail `full` 增加 2,863 bytes，排版指引增加 322 bytes。

**真實回覆：** 每格為「字元數／有無表格」。字元數包括 Markdown、英文及標點，移除空白。結尾只計明確交代略過、未核實或未納入的事項，一般技術風險建議不計。

| 組別 | Ponytail | 排版指引 | 快取 | 雲端 | 架構 | 平均字元 | 有表格 | 交代略過事項 |
|---|---|---|---|---|---|---:|---:|---:|
| A | full | 無 | 1,052／無 | 781／無 | 810／無 | 881 | 0/3 | 3/3 |
| B | off | 無 | 990／有 | 1,168／無 | 1,014／無 | 1,057 | 1/3 | 0/3 |
| C | full | 有 | 1,436／有 | 1,265／有 | 1,064／有 | 1,255 | 3/3 | 3/3 |
| D | off | 有 | 1,185／有 | 988／有 | 1,178／有 | 1,117 | 3/3 | 0/3 |

- **排版：** 有指引的六份都使用欄數一致的 Markdown 表格。無指引時，關掉 Ponytail 只有快取題多了一張表。兩個因素中，排版指引的效果較一致。
- **篇幅：** A+B 與 C+D 比較，平均從 969 增至 1,186 字元（+22.4%）；扣除表格整行後，從 899 降至 741。部分回答在表格之後仍逐個方案重述選擇理由，例如 D 組雲端題。
- **分點：** 計算所有 Markdown 項目符號和編號行，包含子項，排除表格。平均每份由 11.0 減至 7.2 點，每點平均長度由 56.6 增至 70.3 字元。雖然非表格文字總量減少，分點沒有變短。
- **內容覆蓋：** 四組均提及快取授權及持久化、雲端額度及團隊、架構部署及擴展。只核對主題覆蓋，未驗證個別技術說法或評分可讀性。
- **執行：** 本輪獨立統計檔共 12 個冷啟動，錯誤 0，未見工具呼叫。每組每題只有一次，無法估算同題重跑的穩定性，也不能分辨八條指引各自的貢獻。

## Gemini 五組實測：分開檢驗自動規則與技能介紹

本輪重新編組，沿用上節三題、同一專案及 Gemini Neon `medium`，全部不加排版指引。每題五組並行，各開新會話。原生 `agy -p` 三次成功；Bridge 獨立統計檔記錄 12 個冷啟動，錯誤 0，未見工具呼叫。每組每題只有一份回覆。

| 組別 | 做法 | 自動規則 | 技能介紹數 | 模擬附加指引 bytes |
|---|---|---|---:|---:|
| A | 原生 agy CLI | 無 OpenCode 外掛 | 未量度 | 未量度 |
| B | 現有 Bridge + Ponytail `full` | 有 | 37 | 47,029 |
| C | Bridge 完全不載入 Ponytail | 無 | 30 | 41,316 |
| D | 載入 Ponytail，在它執行前保存指引 | 隔離 | 37 | 44,166 |
| E | 在 D 的基礎上刪去技能目錄的描述，保留 ID 和名稱 | 隔離 | 0 | 27,614 |

**控制方式。** B–E 都使用隔離的 OpenCode 設定，同一份 Bridge 建置；除測試用 hook 外，額外外掛只有 Ponytail。D、E 使用臨時 `context` hook，在 Ponytail 前保存 `event.system`，確認它只新增一段規則後才還原。這重現了官方 Claude Agent 提早保存指引的效果，沒有改用 Claude 的原生提示詞。E 另外從 `available_skills` 移除 37 段 `description`，沒有停用工具。沒有測試主動呼叫技能時載入的完整內容。

四組均先以 Fake ACP 核對。統一隨機名稱與臨時路徑後，B、D 分別與上一輪的 A（`full`）、B（`off`）逐字相同。D 比 B 只少 2,863 bytes 的規則，C 比 D 只少七個 Ponytail 技能項目，E 比 D 只少 16,552 bytes 的介紹。這些數字只計 Bridge 附加文字，不代表完整輸入或 token 數。實測時 D、E 另有檢查每次移除的項目數。

| 組別 | 快取字元 | 雲端字元 | 架構字元 | 平均字元 | 平均分點數 | 每點平均字元 | 有表格 | 交代略過事項 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| A 原生 | 1,501 | 1,357 | 1,133 | 1,330 | 14.7 | 67.1 | 1/3 | 0/3 |
| B 現有 | 926 | 1,022 | 892 | 947 | 8.0 | 59.8 | 1/3 | 3/3 |
| C 不載入 | 1,389 | 953 | 883 | 1,075 | 14.0 | 53.0 | 1/3 | 0/3 |
| D 提早保存 | 1,020 | 1,120 | 844 | 995 | 11.3 | 68.9 | 0/3 | 0/3 |
| E 再移除介紹 | 1,142 | 1,271 | 1,082 | 1,165 | 12.3 | 59.9 | 1/3 | 0/3 |

- **表格跟題目有關。** 四張表全在快取題；雲端及架構題連原生 CLI 也沒有表格。上一輪相同設定中，`full` 與 `off` 分別是 0/3 和 1/3；今輪 B 與 D 剛好相反。合計兩輪，兩邊同為 1/6，沒有證據顯示隔離規則會穩定增加表格。
- **結尾跟自動規則一致。** 上一輪無排版指引的 `full` 加今輪 B，合計 6/6 明確交代略過或未檢查事項；上一輪無排版指引的 `off` 加今輪 D，合計 0/6。只保留技能介紹沒有重現這種結尾。
- **分點數要連同表格閱讀。** B、D 在快取題分別有 3、13 點，其他兩題合計同為 21 點。D 的分點增幅全部來自快取題以清單代替表格。C 在這次的每點平均字元最少，但僅三題，不能據此判斷移除外掛能穩定改善分點。
- **縮短輸入未必縮短回答。** E 比 D 少約 37.5% 附加文字，三題回覆都更長，平均由 995 增至 1,165 字元。這組問題不需要工具，無法衡量省略介紹對技能選擇的代價。

## Gemini 執行模式實測：原生 CLI、ACP、專用 Agent 與完整 Bridge

本輪 A–E 重新編組，依舊使用上面的快取、雲端和架構三題。每題五組並行，每組每題開新會話，沒有指定格式。15 個不同會話均成功。固定 `gemini-4-neon-medium`、同一專案和語言；B、D、E 指定同一份 [`opencode-bridge`](../agents/opencode-bridge.md)，已核對本機安裝檔與 repo 相同。

- A、B 使用 `agy -p`；A 不指定 Agent，B 加 `--agent opencode-bridge`。
- C、D 直接呼叫 `agy acp --process-per-session --disable-telemetry`；C 不指定 Agent，D 指定 Bridge Agent。兩者均未加入 OpenCode 的 MCP 伺服器或附加提示詞。先做不含推理的設定檢查；每次實測在 `session/prompt` 前另核對 `model` 及 `thought_level` 回傳值。六次均收到 `end_turn`，未見工具呼叫。
- E 沿用上輪「現有 Bridge」的隔離設定，以 OpenCode `build`、Ponytail `full` 及 Bridge 執行，使用預設的 Bridge 專用資料目錄。獨立統計檔只有 E 的三次冷啟動，錯誤 0。A–D 使用 agy 原生預設資料目錄。

| 組別 | 平均字元 | 分點數（快取／雲端／架構） | 平均分點 | 平均 `#` 標題 | 有表格 | 交代略過事項 |
|---|---:|---|---:|---:|---:|---:|
| A CLI 預設 | 1,262 | 13／12／12 | 12.3 | 4.3 | 0/3 | 0/3 |
| B CLI 專用 Agent | 1,224 | 16／15／10 | 13.7 | 4.0 | 1/3 | 0/3 |
| C ACP 預設 | 1,161 | 19／19／13 | 17.0 | 4.0 | 0/3 | 0/3 |
| D ACP 專用 Agent | 1,042 | 15／12／7 | 11.3 | 4.0 | 1/3 | 0/3 |
| E 完整 Bridge | 853 | 6／6／6 | 6.0 | 1.7 | 1/3 | 3/3 |

**配對比較：**

1. 換專用 Agent，CLI 分點增加（A→B），ACP 分點減少（C→D）。由 CLI 轉為 ACP，預設 Agent 分點增加（A→C），專用 Agent 分點減少（B→D）。兩種改動均未顯示一致的方向。
2. D→E 三題的分點都減少，合計 34→18（−47%）。即使只計第一層，仍是 34→15。每千個非空白字元的分點由 10.9 降至 7.0。雲端題最直觀：D 分三個平台列優點、缺點與適用情境，再列選擇建議；E 用三個決策步驟，把三個平台放在第三步底下，末段另交代未核實事項。
3. 表格全部出現在快取題，B、D、E 各一次；雲端及架構十份回覆都沒有表格。五組均提及快取授權與持久化、雲端額度與團隊、架構部署與擴展，沒有核實個別技術主張。

**限制：** D→E 同時改變 OpenCode 指引、工具、Ponytail、自訂資料目錄及其記憶來源。這定位到值得追查的差異，不能判定某段提示詞造成 47% 跌幅。上一輪隔離規則消除了額外結尾，但未穩定增加表格。每題只有一次，結果只描述此次輸出。

## Gemini 六組實測：逐段檢查 Bridge 附加提示詞

本輪 agy 已更新到 `1.6.3`，以下比較只用這一輪。沿用三條問題，每題六組並行，共 18 個獨立首輪。全部使用 OpenCode `build`、Gemini Neon `medium`、ACP、`opencode-bridge`、同一專案及同一 Bridge 資料目錄。固定 12 個 MCP 工具的註冊和權限檢查，只在臨時建置副本的 [MCP 註冊處](../src/tools/server.ts#L38-L65)控制 `systemPrompt.append`。沒有加排版指引。

**組別定義。** A 不傳 `append`，仍有原生提示詞、Agent 和工具。B 只附加 [MCP 工具說明及 JSON Schema](../src/tools/schema.ts#L6-L15)與當次伺服器名稱。C 保留模型識別、Code Mode、專案與環境指引；Code Mode 本身仍含工具說明。D 在 C 加入技能使用指引及 37 項技能目錄。E 在 D 加入 B。A–E 均載入 Ponytail 並設為 `off`，F 使用 `full`，只比 E 多 2,863 bytes 自動規則。

**核對方法。** 先用 Fake ACP 驗證六組實際 `append` 的組合、模型、推理等級及首題原文。實測逐組將隨機伺服器名、臨時路徑和模型顯示名稱標準化，對比文字及工具清單的摘要值，18 次全部相符。下表 bytes 指實測附加文字，不包含原生提示詞。分點包括子項目，不計表格行。標題只計 Markdown `#` 標題。

| 組別 | 附加 bytes | 平均字元 | 分點數（快取／雲端／架構） | 平均分點 | 平均標題 | 有表格 | 交代略過事項 |
|---|---:|---:|---|---:|---:|---:|---:|
| A 無附加文字 | 0 | 1,153 | 13／16／10 | 13.0 | 2.7 | 1/3 | 0/3 |
| B 只有 MCP 工具說明 | 13,165 | 1,059 | 5／15／10 | 10.0 | 2.3 | 1/3 | 0/3 |
| C OpenCode 基本指引 | 11,229 | 1,185 | 14／16／12 | 14.0 | 4.3 | 0/3 | 0/3 |
| D 基本指引及技能 | 31,017 | 1,168 | 14／15／11 | 13.3 | 3.7 | 1/3 | 0/3 |
| E 完整 Bridge，Ponytail off | 44,184 | 1,184 | 17／12／12 | 13.7 | 4.3 | 1/3 | 0/3 |
| F 完整 Bridge，Ponytail full | 47,047 | 863 | 3／15／8 | 8.7 | 2.3 | 1/3 | 3/3 |

- **工具說明的影響不一致。** 單獨加入時（A→B），總分點 39→30，其中快取題減少 8 點。已有基本指引和技能時（D→E），總分點 40→41，標題 11→13。加入技能（C→D）也僅從 42→40 點。沒有證據支持為了排版而移除工具結構描述或技能目錄。
- **Ponytail 的影響。** E→F 三題字元數分別為 1,572→925、1,036→830、944→833，平均少 27.1%。三題標題均減少（5→2、4→2、4→3），並新增未核實或略過事項結尾。分點合計 41→26，雲端題卻增加 3 點。扣除快取題，另兩題合計只有 24→23 點。
- **閱讀方式。** 快取題 E 先用 14 點介紹三個方案，再用表格重述部分內容，最後列 3 點選擇建議；F 直接用表格比較，再列 3 點建議。因此少了 14 點並不代表少了 14 項資訊。全輪五張表都出現在快取題，沒有一組在雲端或架構題使用表格。
- **限制。** 18 次冷啟動全部成功，未見工具呼叫。每組每題只有一次；沒有量度主觀閱讀體驗、技術準確度或移除工具說明後的工具使用能力。這輪只分析附加提示詞，沒有改變工具是否可用，不能用來推論停用 MCP 的效果。

## 改動前的建議與取捨

1. 保留外掛相容性。仿照 Claude Agent 提前固定指引，會連其他外掛後加的專案或工作流程要求一起遺漏。避免按外掛名稱刪除文字、全域強制表格或串流後改寫。
2. 個人排版偏好可放在專用 OpenCode agent 的 `system`：「比較多個方案且有共同準則時，優先用短表格；操作步驟用編號，每點一個動作。跟從使用者指定的格式。」若只想改結尾，Ponytail `off` 在這個環境已達到與 D 相同的附加提示詞，仍可保留技能目錄；此設定也會關閉其他自動規則。
3. 如目標是同時減少重述和保留表格，可另測「用表格列共同準則，表後只補選擇建議或例外，避免逐項重述」。這句尚未實測；本輪八條指引不足以證明可以縮短回答。
