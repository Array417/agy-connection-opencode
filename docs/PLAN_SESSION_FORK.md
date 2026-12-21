# 執行計劃：用 agy `session/fork` 處理 `generate` 請求

> 建立日期：2026-12-21
> 基準版本：`19cc408`（`master`）
> 前一份計劃：[EXECUTE_PLAN.md](EXECUTE_PLAN.md)（項目 3 實作了現行的 `generate` 一次性會話）
> 本計劃是新項目，編號用 `F0`、`F1`…，與前一份計劃分開。

---

## 給執行者的規則（先讀完再開始）

1. **按次序執行。** 後面的項目依賴前面的結果。
2. **每完成一項，立即更新這份檔案：**
   - 將標題前的 `[ ]` 改為 `[x]`。
   - 在該項的「完成紀錄」填寫：日期、改動的檔案、測試結果、量度數值，以及偏離計劃的地方和原因。
   - 做不到的項目，標題改為 `[!]`，寫明原因，然後**停下來問使用者**，不要自行改用其他做法。
3. **遵守 `AGENTS.md`：**
   - **不可使用真實模型配額**，除非使用者在**這個執行 session 中**明確同意，並說明可用多少個回合。
     - 會用配額：`session/prompt`、`make live`、`make bench-live`、`npm run test:live`、`test/live-*.mjs`。
     - **不用配額**：`initialize`、`session/new`、`session/fork`、`session/list`、`session/load`、`session/close`。這些只是會話管理，不會呼叫模型。
   - 只有使用者要求才 commit 或 push。commit 時一個項目一個 commit，提交前檢查 `git diff --cached --stat` 和 `git diff --cached --check`。
   - 不可修改使用者的設定檔或使用者的 agy 資料目錄（`~/.gemini/…`）。測試用的 agy 呼叫一律加 `--app-data-dir` 指向**新建的臨時名稱**，例如 `agy-fork-probe-<隨機字>`，用完後告訴使用者該目錄位置，由使用者決定是否刪除。
4. **驗收：** 每個改程式碼的項目都要執行 `make check`，全部通過才算完成。
5. **文件與程式碼一致：** 行為改變時同時更新 `README.md` 和原始碼頂部註解。README 用繁體中文書面語。
6. **最簡單的做法優先。** 不要加入計劃沒有要求的選項。

---

## 背景

### 現行做法（`8aab076`、`4ea9556`）

OpenCode 的 `generate` 請求來自兩個內建功能：
- `/goal`：每一輪結束、會話將閒置時，執行一次「審查員」，判斷目標是否完成。
- code mode 的 `llm()`：腳本內的無狀態文字請求，可能不帶 `x-opencode-session-id`。

現時每個 `generate` 請求都在一個**新的一次性 agy 會話**中執行（`src/agy/host.ts` 的 `oneShot()`，`src/language-model/model.ts` 的 `generate()`）：
- `session/new`，不提供工具，不寫入狀態檔，回合結束即 `session/close`。
- 對話歷史以文字檢查點（`checkpoint()`）補送，**上限 96 KB**，工具結果每項最多 4,000 字元，不含推理。

**缺點：**
1. 審查員只看到精簡過的文字歷史，看不到 agy 主會話的完整原生上下文。
2. 每次都要重新處理整段歷史，用不到主會話的提示詞快取。

### Claude Agent 的做法

`generate` 和 `compaction` 請求會從主會話**分支**（`claude/sessions.ts` 的 `snapshot()` 和 `branch()`）：分支帶有完整原生上下文，並沿用主會話的工具和系統提示詞，以命中提示詞快取。分支用完後，以 SDK 的 `deleteSession()` 刪除原生檔案。

### 新發現（2026-12-21，用 `initialize` 查證，未用配額）

本機 agy **1.6.1** 的 `initialize` 回應：

```
sessionCapabilities: resume, close, load, list, additionalDirectories, fork
```

ACP 規格（`agentclientprotocol/agent-client-protocol` 的 `docs/rfds/session-fork.mdx`）對 `session/fork` 的定義：
- 參數：`sessionId`（必填，來源會話），`cursorId`（選填，分支位置；省略時由 agent 決定），以及 `session/new` 的設定：`cwd`、`mcpServers`、`additionalDirectories`、`systemPrompt`、`configOptions`。
- 回應：新會話的 `sessionId`，以及與 `session/new` 相同的選填資料。新會話立即可用，不用先 `load` 或 `resume`。
- agent 可以拒絕不支援的分支或選項，例如 `cwd` 與來源不同。

**agy 沒有刪除會話的方法。** `sessionCapabilities` 沒有 delete，執行檔內也找不到 `session/delete`。所以分支出來的會話會像現時的一次性會話一樣，在 agy 資料目錄留下原生檔案。這點本計劃**不處理**。

`src/context/history.ts` 第 4 行的註解寫「agy cannot … fork at a position (it announces no ACP cursors)」。這是根據舊版 agy 寫的，F1 要重新確認。

---

## 項目總覽

| # | 項目 | 需要配額 | 需要使用者決定 |
|---|---|---|---|
| F0 | 基準量度 | 否 | 否 |
| F1 | 離線查證 agy 的 `session/fork` | 否 | 否 |
| F1b | 確認 `/goal` 的 `generate` 請求能否命中分支路徑 | 否 | 若歷史不一致 |
| F2 | 真實測試（2 個回合）：分支是否帶有來源的歷史、是否影響來源、關閉後能否分支 | **是** | **是** |
| F3 | 實作：`generate` 優先從主會話分支，不行時用現行一次性會話 | 否 | 視 F2 結果 |
| F4 | 文件 | 否 | 否 |

---

## [x] F0. 基準量度

**步驟：**
1. 在 repo 根目錄執行：`git status -sb`、`git log -3 --oneline`、`make health`、`make baseline`。
2. 執行 `make check`，記錄：fake PASS 數目、benchmark 結果、prompt-sim 位元組數。
3. 預計沒有被動統計樣本（使用者未設定 `metricsFile`）。記錄這點即可，不要為補樣本而改設定或執行真實請求。

**完成紀錄：**
- 2026-12-21。基準 `19cc408`（`master`，與 `origin/master` 同步），只有本檔未追蹤。
- `make health`：Node v22.23.2、agy 1.6.1、已登入、`opencode-bridge` 及 `opencode-search` 已安裝、23 個模型、ACP `initialize` + `systemPrompt.append` 全部 PASS。
- `make baseline`：沒有被動樣本（`~/.local/state/opencode-antigravity-acp/metrics.jsonl` 不存在），未改設定、未補樣本。
- Fake ACP 基準（模擬，本機）：Cold Start 總耗時 38.93 ms；Warm Start 1.33 ms；Session Resume 33.84 ms（resume RPC 3.1 ms）；Tools（新會話）35.57 ms；工具 round trip 0.35–1.2 ms。Fake ACP 4/4 passed。
- 錄製用量（Claude Haiku 5.5）：cache hit remember 24.11%、recall 87.55%、resume 98.74%、tools 75.16%。
- `make check`：exit 0；unit PASS；fake 37 PASS；roadmap、replay 全部 PASS；prompt-sim UTF-8 bytes 25132 → 23063（省 8.23%）及 23381 → 23122（省 1.11%）。
- 偏離：`/tmp/opencode` 為 root 擁有、不可寫，`make check` 的輸出改存 `mktemp -d` 建立的目錄。

---

## [x] F1. 離線查證 agy 的 `session/fork`（不用配額）

**目的：** 不發任何提示詞，確認 agy 接受甚麼參數、分支後的會話是否可用，以及 agy 是否宣告 cursor。

**步驟：**
1. 在 repo 以外新建一個臨時目錄，寫一個 Node 腳本放在那裡，**不要提交**。腳本**照抄 `src/agy/host.ts` 的 `boot()`（約第 143–146 行）的啟動參數**，只把 `--app-data-dir` 換成臨時名稱：
   ```
   agy acp --process-per-session --disable-telemetry --app-data-dir <臨時名稱> --agent opencode-bridge
   ```
   - `--process-per-session`：實際運作時每個會話各有獨立工作程序。跨程序分支，以及分支已關閉的會話，結果可能與單一程序不同，所以不可省略。
   - `--agent opencode-bridge`：令 agy 用與外掛相同的自訂代理（只有 `generate_image`），F2 檢查工具呼叫時才與實際情況一致。這個代理定義在 `~/.gemini/config/agents/`，不在資料目錄內，所以臨時資料目錄也能用。
   - 若之後 `boot()` 的參數改了，以 `boot()` 為準。

   然後以 JSON-RPC 依次送出以下請求，並記錄每個回應的完整 JSON：
   1.1 `initialize`（參數照抄 `src/agy/host.ts` 約第 165 行）
   1.2 `session/new`：`{ cwd: <臨時目錄>, mcpServers: [] }`，得到會話 A
   1.3 `session/fork`：`{ sessionId: A, cwd: <臨時目錄>, mcpServers: [] }`，得到會話 B
   1.4 `session/fork`：同上，但加入 `_meta: { antigravity: { systemPrompt: { append: "FORK-TEST" } } }`，看會否被接受
   1.5 `session/fork`：`cwd` 改為另一個臨時目錄，看會否被拒絕
   1.6 `session/list`：看 A 和 B 是否都在
   1.7 `session/load`：`{ sessionId: B, cwd: <臨時目錄>, mcpServers: [] }`，看重播的 `session/update` 通知中有沒有 cursor 欄位（例如 `cursorId`）
   1.8 `session/close` A，然後再 `session/fork` A（`cwd` 同上，`mcpServers: []`），看**已關閉的會話**能否分支
   1.9 `session/close` 所有會話
2. 用 `strings $(readlink -f $(which agy)) | grep -i "fork"` 找出與 fork 有關的錯誤訊息或參數名稱，例如 cursor、限制條件。只記錄與 ACP 有關的部分。
3. 在完成紀錄寫下：
   - 每個請求成功或失敗，以及錯誤訊息
   - `_meta.antigravity.systemPrompt.append` 是否被接受
   - 不同 `cwd` 是否被拒絕
   - 有沒有 cursor
   - 已關閉的 A 能否分支（1.8）。**注意：** A 是空會話，agy 可能要到第一個提示詞才把會話寫入磁碟，所以這個結果只供參考，F2 會用有歷史的會話再測一次。
4. 若 1.3（基本 fork）失敗：標記 `[!]`，停下來問使用者。這代表 agy 雖然宣告支援，實際不可用，本計劃不用再做。

**注意：** 這些請求不呼叫模型，不用配額。若任何一步出現 `session/prompt` 或模型回覆，立即停止並告訴使用者。

**完成紀錄：**
- 2026-12-21，agy 1.6.1。啟動參數 `agy acp --process-per-session --disable-telemetry --app-data-dir agy-fork-probe-ef41476e --agent opencode-bridge`。全程沒有 `session/prompt`、沒有模型回覆，stderr 為空。
- 1.1 `initialize`：`sessionCapabilities` 含 `resume, close, load, list, additionalDirectories, fork`；`_meta.antigravity`：`tier, systemPrompt.append, autoReview, turnUsage`。
- 1.2 `session/new`：成功，得到 A。
- 1.3 `session/fork`（同 `cwd`，`mcpServers: []`）：**成功**，立即回傳新 `sessionId`，回應欄位與 `session/new` 相同（`sessionId, models, modes, configOptions, _meta`）。模型 `configOptions` 的 `currentValue` 為預設值（`gemini-4-neon`、`thought_level: high`），所以分支後仍要 `setModel()`。分支後 agy 對新會話送出 `available_commands_update` 和 `usage_update`（`used: 0`，因為 A 是空會話）。
- 1.4 加入 `_meta.antigravity.systemPrompt.append`：**接受**，沒有錯誤。是否真的取代或附加系統提示詞，離線無法確認；F3 依設計不傳，不受影響。
- 1.5 不同 `cwd`：**沒有被拒絕**，成功。F3 一律用主會話的 `cwd`，不依賴這點。
- 1.6 `session/list`：回傳空清單 `[]`，但資料目錄的 `conversations/` 內已有 A 及所有分支的 `.db` 檔。推測 `list` 只列有內容的會話；計劃不使用 `list`，不影響。
- 1.7 `session/load` B：成功，重播只有 `available_commands_update`、`usage_update`，沒有 ACP 標準的 `cursorId` 欄位。
- 1.8 `session/close` A 後再分支 A：**成功**（空會話，只供參考，F2 再測）。
- 對照：分支不存在的 ID `00000000-…` 回傳 `-32002 Session not found`，證明 agy 真的會檢查來源，1.8 的成功有意義。
- 1.9 全部 `session/close` 成功。
- strings 證據（agy 內建 changelog）：
  - 「Added support for the standard ACP `session/fork` method … branch an existing conversation into a new active session that is immediately ready for prompts **without replaying inherited history**.」
  - 「Added per-turn session forking in `agy acp` by attaching step-keyed `messageId` values to `agent_message_chunk` and `agent_thought_chunk` updates and honoring `_meta.jetbrains.air.fork` (`messageId`) in `session/fork` to branch after the turn containing that message (rejecting unknown or malformed IDs with JSON-RPC `-32602`).」
  - 另有 `appendForkNotice`、`fork_notice_prompt`、`fork_notice_markdown`：agy 可能在分支加入一段「這是分支」的提示。F2 要留意回合 2 的用量及回覆是否受影響。
- **cursor 結論：** 沒有 ACP 標準 cursor。但 agy 有**私有擴充**：以 `agent_message_chunk` 的 `messageId` 加 `_meta.jetbrains.air.fork` 從指定回合之後分支。按「不在範圍內」只記錄，不在本計劃使用；這可能令「用 fork 處理編輯或撤銷歷史」可行，值得另開計劃。F3 改寫 `history.ts` 註解時要反映這點，不可寫「cannot fork at a position」。
- 臨時腳本與輸出：`/tmp/agy-fork-probe-EHf0/`（repo 外，未提交）。臨時 agy 資料目錄：`~/.gemini/agy-fork-probe-ef41476e/`（約 3.4 MB），由使用者決定是否刪除。

---

## [x] F1b. 確認 `/goal` 的 `generate` 請求能否命中分支路徑（不用配額）

**目的：** 分支路徑要求 `generate` 帶來的歷史，與主會話保存的 `seen`、`fingerprints`、`reply` 完全一致；否則每次都判斷為 restart，一直走 `oneShot()`，整個功能白做。

**步驟：**
1. 離線閱讀 OpenCode 原始碼（`https://github.com/anomalyco/opencode`，`dev` 分支）：`packages/core/src/plugin/goal.ts`（約第 172 行）及 `packages/core/src/session/generate.ts`。確認以下四點：
   - `generate` 的 messages 是否就是會話歷史，經同一套轉換，即與主回合 `context` 的 messages 相同；
   - 審查指示加在哪裡：最後一則使用者訊息，還是系統提示詞；
   - 系統提示詞是否與主回合相同；
   - 本外掛的 `prepare` hook（`src/plugin.ts`）是否同樣套用在 `generate` 上。
2. **盡可能用實測確認**：仿照 `test/prompt-sim.mjs`，用真實 OpenCode CLI 加 fake agy（不用配額），先跑一個主回合，再觸發 `/goal`。在 `doStream` 暫時加 log，記錄 `generate` 請求的 `prior` 用 `fingerprints()`、`replies()` 和 `hashUser` 算出的結果，與狀態檔中主會話保存的值比較。記錄後刪除暫時改動。若 `opencode run` 無法觸發 `/goal`，寫明原因，只以第 1 步（閱讀原始碼）的結果為準。
3. 在完成紀錄寫下：歷史是否一致；審查指示的位置；系統提示詞是否與主回合相同（F3 據此決定怎樣處理系統提示詞）。
4. 若歷史**不一致**：標記 `[!]`，停下來問使用者。分支路徑對 `/goal` 不會生效，要先決定是否值得繼續。

**完成紀錄：**
- 2026-12-21。OpenCode 原始碼 `dev` `b36100a5`；本機 CLI 為 v2.6.6，`goal.ts`、`generate.ts`、`model-request.ts`、`history.ts` 四個檔案在 `v2.6.6` 與 `dev` 之間**沒有差異**。
- **閱讀結果：**
  - `goal.ts` 的 `judge()` 呼叫 `ctx.session.generate({ sessionID, prompt })`，`prompt` 是 `judge.txt` 渲染出的審查指示。
  - `generate.ts`：`SessionHistory.preview()` 取已完成（settled）的訊息 → `SessionModelRequest.baseTranscript()` → `context.request.generate()`；messages 為 `[...transcript.messages, (instructionUpdate 系統訊息), 審查指示]`。主回合（`runner/llm.ts`）同樣用 `baseTranscript()`，系統提示詞同樣來自 `agent.system` 或 `SessionSystemPrompt` 加 instructions。
  - **審查指示是最後一則使用者訊息**，不在系統提示詞。
  - 本外掛的 `prepare` 掛在 `context`、`compaction`、`generate` 三個 hook（`src/plugin.ts` 第 133–135 行），所以 `generate` 的系統提示詞經同樣處理。
- **實測（fake agy，不用配額）：** 用臨時 HOME 及 XDG 目錄啟動獨立的 OpenCode 背景服務（端口 49399，只寫入臨時設定；使用者的服務 49374 未被觸碰）。`opencode run` 不會把 `/goal …` 當指令，所以改用 `POST /api/session/<id>/command`（`{"name":"goal",…}`）觸發，再以 `POST /api/experimental/session/<id>/wait` 等候。在 `generate()` 暫時加 log，記錄後以 `git checkout` 還原，`git diff --stat src/` 為空，已重新 build。
  - 主回合 2 個（`first message`、goal kickoff）後，`/goal` 發出 2 個 `generate`（fake 回覆不是有效判決，審查員重試一次）。
  - `generate` 的 `prior` 角色為 `user, assistant, user, assistant`；使用者訊息 hash `[733890c7, 9331472c]` 與狀態檔 `seen` **完全相同** → `plan()` 為 `continue`。
  - `fingerprints(prior)[0] = f58d54ab` 與狀態檔 `fingerprints` 相同；`replies(prior)[1] = 02ccdc25…` 與狀態檔 `reply` 相同。按 `ensureSession()` 的三個條件都**沒有分歧**。
  - 兩個 `generate` 的系統提示詞（9,798 字元）與主會話系統提示詞去掉 `# Tools from the \`opencode\` MCP server` 一節後**完全相同**。
- **結論：** 歷史一致，`/goal` 會命中分支路徑且為 `continue`；審查指示在最後一則使用者訊息；系統提示詞與主回合相同（主會話多了工具清單）。F3 **不需要** `instructions` 參數。
- 留意：分支沿用主會話的系統提示詞，裏面有工具清單，但分支沒有工具。F2 回合 2 要特別看 agy 會否嘗試呼叫工具。
- 臨時檔案：OpenCode 原始碼 `/tmp/oc-src-hvqL/`；實測目錄 `/tmp/f1b-RhNn/`（臨時 HOME，服務已停止）；包裝腳本 `/tmp/agy-fork-probe-EHf0/script/oc.sh`。

---

## [x] F2. 真實測試（**需要配額，先問使用者**）

**目的：** 確認 F1 無法離線確認的事：
1. 分支是否帶有來源會話的對話內容，模型是否真的看到。
2. 在分支發提示詞，**不會**寫回來源會話。
3. 有歷史的會話關閉後，仍能分支，即主會話已被閒置關閉的情況。
4. 分支沒有提供工具時，agy 會否嘗試呼叫工具。

第 2、3 點用 `session/load` 檢查重播內容。`session/load` 不呼叫模型，不用配額，比問模型可靠。

**先問使用者：** 說明需要 **2 個真實回合**，模型用 `gemini-4-neon:low`，並等使用者同意。不同意就標記 `[!]`（原因：未獲配額同意），並停止本計劃。現行一次性會話繼續運作，不受影響。

**步驟（沿用 F1 的臨時腳本和啟動參數，包括 `--process-per-session` 和 `--agent opencode-bridge`；另開新的臨時資料目錄）：**
1. **回合 1：** 在會話 A 發提示詞 `Remember the code word FORK-<隨機字>. Reply only OK.`
2. A 仍開著時，用 `session/fork` 從 A 分支出 B，`mcpServers: []`。
3. **回合 2：** 在 B 發提示詞 `What is the code word? Reply with the code word only.` 預期回覆包含那個代碼，證明模型看到複製的歷史。記錄這個回合有沒有 `tool_call` 或 `session/request_permission`。
4. `session/close` A，然後 `session/load` A，收集重播的所有 `session/update` 通知：
   - **正對照：** 重播必須包含回合 1 的使用者訊息（`Remember the code word…`）和 A 的回覆。
   - **主要檢查：** 重播**不可**包含回合 2 的提問（`What is the code word?`）或 B 的回覆。
   - 若正對照不成立（重播連回合 1 都沒有），代表 agy 的重播不可用，這個檢查無效。這時停下來問使用者，是否同意用第 3 個回合，在 A 問 `Did anyone ask you for the code word after you said OK? Reply YES or NO.`，預期 `NO`，並在完成紀錄寫明這個做法較不可靠。
5. 再 `session/close` A（第 4 步的 load 會重新開啟它），然後 `session/fork` **已關閉的** A，得到 C，`mcpServers: []`。
   - 若成功：`session/load` C，重播必須包含回合 1。**不用**在 C 發提示詞。
   - 若失敗：記錄錯誤訊息。F3 在主會話已關閉時就直接改用 `oneShot()`，不嘗試分支。
6. 用 `session/load` B，確認重播包含回合 1 及回合 2。這只用作輔助紀錄。
7. 每個回合都記錄 `usage_update` 和回合結束時的用量（input、cache read、output）。**特別留意回合 2 有沒有快取命中**，這是用分支的主要好處之一。
8. 完成後 `session/close` 所有會話，關閉 agy。

**判斷：**
- 第 3 步和第 4 步都符合預期：F2 通過，繼續 F3。
- 第 3 步不符：分支不帶歷史，對本計劃沒有用。標記 `[!]` 並停止。
- 第 4 步發現 B 的內容寫回 A：分支會污染來源會話，**不可**用在主會話。標記 `[!]` 並停止。
- 第 5 步只決定 F3 如何處理主會話已關閉的情況，不影響 F2 是否通過。

**完成紀錄：**
- 2026-12-21。使用者在本執行 session 同意 **2 個回合**；實際用了 **2 個**（腳本硬性限制最多 2 次 `session/prompt`）。模型 `gemini-4-neon`，`thought_level: low`。啟動參數與 F1 相同；新臨時資料目錄 `~/.gemini/agy-fork-probe-a8a10e51/`。代碼 `FORK-B0BFEC`。
- 回合 1（A）：回覆 `OK`。用量 input 3,288、output 31（thought 29）、cache read 0、cache write 0、total 3,319。
- 第 2 步 `session/fork` A → B：成功。
- 回合 2（B）：回覆 `FORK-B0BFEC`，**分支帶有歷史，模型看到**。用量 input 3,403、output 36（thought 28）、**cache read 0**、cache write 0、total 3,439。回合開始前 `usage_update.used = 3319`，即分支一開始已計入 A 的上下文。**沒有 `tool_call`，沒有 `session/request_permission`**。
- 第 4 步 close 後 `session/load` A：重播只有回合 1 的 `user_message_chunk`（`Remember the code word…`）和 `OK`。**正對照成立**；**沒有**回合 2 的提問或 B 的回覆 → 分支不會寫回來源。
- 第 5 步 close A 後 `session/fork` **已關閉的** A → C：**成功**；`session/load` C 重播包含回合 1。F3 可直接分支狀態檔映射中的 `acpId`。
- 第 6 步 `session/load` B：重播包含回合 1 及回合 2（輔助紀錄）。
- 判斷：第 3、4 步都符合預期，**F2 通過**。
- **快取：** 回合 2 沒有快取命中。input 只比回合 1 多 115 tokens（新提問加上可能的 fork notice），可見 agy 沒有加入大段分支提示。這次上下文只有約 3.3k tokens，不能斷定分支在長會話也用不到快取；「帶完整原生上下文」這個好處已證實，「沿用提示詞快取」**未證實**。F4 的 README 不可聲稱分支會命中快取。
- 其他發現：agy 的 `agent_message_chunk` 帶 `messageId`（`step-1`、`step-3`），與 F1 strings 中的私有按回合分支功能吻合（不在本計劃範圍）。
- 輸出：`/tmp/agy-fork-probe-EHf0/f2-out.json`，腳本 `/tmp/agy-fork-probe-EHf0/script/f2.mjs`。

---

## [x] F3. 實作：`generate` 優先從主會話分支

**只在 F2 通過後執行。**

### 設計（已決定，照做）

`generate` 請求到達時，若同時符合以下所有條件，就從主會話分支；否則沿用現行的 `oneShot()`：
1. 請求帶有 `x-opencode-session-id`，而且這個 OpenCode 會話有 agy 主會話：可以是仍在執行的 `host.sessions`，或者狀態檔內有映射；而且 `this.removed.has(key)` 為 false，即會話未被刪除（與 `ensureSession()` 約第 194 行相同）。
   - 查詢狀態檔要用 `store.lookup(key, legacyKey)`。`legacyKey` 要與 `src/language-model/model.ts` 約第 96 行用同一算法：`sha256(JSON.stringify([sessionID, cwd, this.model]))`。把這個算法抽成一個共用函式，主回合和 `generate()` 都呼叫它，不要複製一份。
2. 主會話**沒有正在執行的回合**：`host.turns.has(key)` 為 false，**而且** `s.events` 不存在，與 `idle()`（`src/agy/host.ts` 約第 89 行）的條件相同。
   - 只看 `s.events` 不夠。`s.events` 要到 `prompt()` 才設定，之前的 `acquire()` → `ensureSession()` → `setModel()` → 準備檢查點，這段時間回合已開始，`s.events` 卻仍是空的。`turns` 由 `acquire()` 設定，回合真正結束（`prompt()` 的 `.finally()` 呼叫 `release()`）才清除，等候工具的時間也包括在內。
   - `s.events` 在 `prompt()` 的 `.finally()` 中清除，正常結束、取消、出錯都會執行；agy 程序死掉時，`processGone()` 會把會話從 `sessions` 移除。實作時仍要補測試確認（見測試 (g)）。
   - **主會話忙碌時不可等鎖，要立即改用 `oneShot()`。** code mode 的 `llm()` 可能在主回合等候工具時發出，而那個工具正是發出 `llm()` 的腳本；等鎖會死鎖。
3. 歷史**沒有分歧**。判斷要與 `ensureSession()`（`src/agy/host.ts` 約第 199–203 行）**完全相同**，三個條件任一成立都算分歧：
   - `fingerprints` 不符：已保存的群組指紋與 `prior` 不一致，例如使用者編輯了助理回覆或工具結果；
   - 回覆簽名不符：agy 上一次的回覆被另一個模型的回答取代（`replies(prior)[known.fingerprints.length] !== known.reply`）；
   - `plan(prior, seen)` 回傳 `restart`。

   只看 `plan()` 不夠：編輯過助理回覆時，`plan()` 仍可能回傳 `continue`，分支就會帶著錯的內容。**把這段判斷從 `ensureSession()` 抽成共用函式**（例如 `history.ts` 或 `host.ts` 內的 `decide(known, prior)`，回傳與現時相同的 `Plan`），`ensureSession()` 和 `fork()` 都呼叫它。抽出後 `ensureSession()` 的行為必須不變，現有測試全部要通過。
4. **code mode 的 `llm()`：** 通常不帶會話 ID，走 `oneShot()`。若有會話 ID，它的 `prior` 通常是空的；`seen` 不為空時，`plan()` 回傳 `restart`（`seen` 比歷史長，不是前綴），所以同樣走 `oneShot()`。這是正確的行為：無狀態請求不應帶主會話的上下文。

**分支後送出的內容：**
- 若 `plan()` 為 `continue`：只送 `generate` 最後一則使用者訊息（審查員的指示）。
- 若為 `catch-up`：照主回合的做法，先送檢查點和 `checkpointFiles()`，再送最後一則使用者訊息。

**分支的設定：**
- `mcpServers: []`，不提供工具。
- **不傳 `systemPrompt`**，分支沿用來源會話的系統提示詞。系統提示詞在上下文最前面，若 agy 以新的 append 取代來源會話的 append，快取前綴會失效，分支沿用提示詞快取的好處就沒有了。
- 按 F1b 的結果處理 `generate` 的系統提示詞：
  - 與主回合相同（預期如此，因為 `prepare` hook 同樣套用）：不用另外處理。
  - 不同：把 `generate` 的系統提示詞放在提示詞文字最前面，用 `<generate-instructions>` 標籤包住，放在檢查點及審查指示之前。
- 若想確認「傳 append」與「放在提示詞文字」何者快取較好，可以在 F2 多加一個回合比較 cache read（共 3 個回合）。這是選做，要使用者另外同意；未做就照上面的做法。
- 用 `host.setModel()` 設定模型和推理強度，與 `oneShot()` 相同。

**分支的生命週期**與 `oneShot()` 相同：
- `ephemeral: true`
- 不寫入狀態檔
- 不寫被動統計
- 回合結束即 `session/close`

**不要改：**
- 主會話的 `seen`、`fingerprints`、`reply`。分支不屬於主會話的歷史。
- 主會話的閒置計時器。

**只在複製期間持有主會話的鎖**（與 Claude Agent 的 `snapshot()` 相同：「Hold the source only while copying its settled prefix, never during side-call inference」）：
- 判斷空閒後，**同步**呼叫 `host.acquire(key, cwd)` 取得鎖。`acquire()` 在第一個 `await` 之前已同步寫入 `turns`，所以「判斷空閒 → 取鎖」之間不會被新的主回合插隊。判斷和取鎖之間不可有任何 `await`。
- `session/fork` 回應後（不論成功或失敗）立即 `release()`。
- 之後在分支上的 `setModel()` 和提示詞都不持有主會話的鎖。

**主會話已被閒置關閉時：** 只有狀態檔映射，沒有執行中的會話。按 F2 第 5 步的結果處理：
- 已關閉的會話可以分支：直接 `session/fork` 映射中的 `acpId`。
- 不可以：直接改用 `oneShot()`，不嘗試分支。
- **不要**為了分支而 `session/resume` 主會話，因為那會重新登記 MCP 伺服器，增加複雜度。

### 改動

1. `src/agy/host.ts`：
   - 新增：
     ```ts
     fork(key: string, legacyKey: string, cwd: string, prior: Msg[], last: Msg, model: string, thought?: string)
       : Promise<{ session: Session; events: EventQueue } | undefined>
     ```
     - `prior`：`generate` 請求最後一則使用者訊息之前的歷史（已移除系統訊息及工具媒體，與現行 `generate()` 相同）。`last`：最後一則使用者訊息，即審查指示。
     - `fork()` 內部依序：檢查條件 1–3（會話存在、未刪除、空閒、沒有分歧）→ 同步取鎖 → `session/fork` → 釋放鎖 → 依 `Plan` 組 blocks → `setModel()` → 送出提示詞。
     - **blocks 由 `fork()` 自己組**：`continue` 時為 `userBlocks(last)`；`catch-up` 時為 `[檢查點文字, ...checkpointFiles(missed).map(fileBlock), ...userBlocks(last)]`，與主回合相同。
     - **沒有 `system` 參數**：設計上不傳 `systemPrompt`。若 F1b 發現 `generate` 的系統提示詞與主回合不同，才加一個 `instructions?: string` 參數，由 `fork()` 以 `<generate-instructions>` 包住，放在 blocks 最前面。
     - 條件不符時回傳 `undefined`，**不拋錯**；`session/fork` 本身失敗時也回傳 `undefined`，並寫日誌。呼叫者收到 `undefined` 就改用 `oneShot()`。
   - `turns` 和 `acquire()` 是 `AgyHost` 的內部狀態。「判斷空閒 → 同步取鎖 → `session/fork` → 釋放鎖」要整段寫在 `AgyHost` 內，例如由 `fork()` 自己處理；主會話忙碌時回傳 `undefined`，不要把 `turns` 開放給 `model.ts`。
   - `oneShot()` 和 `fork()` 共用的部分（建立 `ephemeral` 會話、`setModel`、`prompt`、關閉）抽成一個私有函式，避免重複。
2. `src/language-model/model.ts` 的 `generate()`：
   - 按上述條件決定分支或一次性會話。
   - 讀取主會話資料、判斷是否分歧、判斷是否空閒，都在 `AgyHost` 內完成（`store`、`turns`、`removed` 都是私有成員，不要開放）。`model.ts` 只傳入上面簽名列出的資料，並得到 `{ session, events }` 或 `undefined`（改用 `oneShot()`）。
   - 日誌寫明選用哪條路徑及原因，例如 `generate: forked from <key>`、`generate: one-shot (main session busy)`。
3. `src/context/history.ts` 第 4 行附近的註解：依 F1 的 cursor 結果更新。
   - 若仍沒有 cursor，改寫為「agy 1.6.1 can fork a whole session but announces no cursors, so it cannot fork at a position」。

### 測試

1. `test/fixtures/fake-agy.mjs`：
   - `initialize` 的 `sessionCapabilities` 加入 `fork: {}`。
   - 新增 `session/fork`：複製來源會話的 `transcript` 和 `system`；若請求帶有 `systemPrompt.append`，則用新值。回傳新 `sessionId`。
   - 新增一個環境變數，例如 `FAKE_NO_FORK=1`，令 `session/fork` 回傳錯誤，用來測試退回路徑。
2. `test/fake.mjs` 新增以下測試：
   - (a) 主會話閒置時，`generate` 走分支：日誌有 `forked from`；`RECALL` 回覆包含主會話的內容，但**沒有**檢查點文字；主會話下一回合仍然 warm，沒有 `history diverged` 或 `config changed`；狀態檔沒有改變。另外要檢查：
     - fake agy 收到的 `session/fork` 請求**沒有** `_meta.antigravity.systemPrompt`。fake 要記錄每個 `session/fork` 的參數，供測試讀取。
     - 分支會話的 `system` 與主會話的 `system` 完全相同，即沿用來源會話的系統提示詞。
   - (b) 主會話有正在執行的回合（例如工具呼叫未交回結果）時，`generate` 走 `oneShot`。
   - (c) 歷史已分歧時，走 `oneShot`。三種情況都要測：
     - 使用者編輯或撤銷了訊息（`plan()` 回傳 `restart`）；
     - agy 的上一次回覆被另一個模型的回答取代（回覆簽名不符）；
     - 助理回覆或工具結果被編輯，使用者訊息不變（`fingerprints` 不符，`plan()` 仍為 `continue`）。
   - (d) 沒有 session ID 時，走 `oneShot`。
   - (j) 有 session ID 但 `prior` 為空（code mode 的 `llm()`），主會話已有 `seen`：走 `oneShot`，主會話不受影響。
   - (k) OpenCode 會話已刪除（`provider.remove()` 之後）：不分支，走 `oneShot`，請求仍然成功。
     - 注意：這個測試只驗證「刪除後走 oneShot」，**不能**證明 `removed` 檢查有效。`remove()`（`src/agy/host.ts` 約第 95–103 行）會關閉會話並執行 `store.remove(id)`，刪除後映射已不存在，沒有 `removed` 檢查也會走 oneShot。
     - `removed` 只在「刪除時剛好有回合進行中」才會設定，而那時 `turns` 已有這個 key，會先被忙碌條件（條件 2）擋下。所以 `removed` 檢查保留作為防禦，不另寫測試。
   - (e) `FAKE_NO_FORK=1` 時，退回 `oneShot`，請求仍然成功。
   - (f) 其他模型回答過幾回合（`catch-up`）時，分支會先收到檢查點，再收到審查指示。
   - (g) 主回合在取消後、出錯後（例如 fake agy 回傳錯誤），以及正常結束後，下一個 `generate` 都能走分支。這證明 `turns` 和 `s.events` 在這三種情況都已清除。
   - (h) 主回合已 `acquire()`，但仍在 `ensureSession()` 或 `setModel()` 階段（`s.events` 未設定）時，`generate` 走 `oneShot`。可以用 fake agy 延遲 `session/set_config_option` 的回應來製造這個時間窗。
   - 注意：(b) 測試「主回合等候工具結果」，這時 `turns` 和 `s.events` 都已設定；(h) 測試只有 `turns`、還未有 `s.events` 的時間窗。兩者測的情況不同，都要保留。
   - (i) `generate` 的分支請求進行中時，同一會話的主回合要等 `session/fork` 回應後才開始；分支上的推理期間，主回合不用等。
3. 保留原有的 `generate runs in a one-off session…` 測試，但視乎情況改為測試 (d) 或 (e) 的路徑。
4. `test/roadmap.mjs` 的「generate 不寫被動統計」檢查必須繼續通過。
5. 抽出共用判斷函式後，若放在 `history.ts`，在 `test/unit.mjs` 為它加單元測試，涵蓋三個分歧條件。

**驗收：**
- `make check` 全部通過。
- 在完成紀錄寫下 `git diff --stat`。

**完成紀錄：**
- 2026-12-21。`make check` exit 0：unit PASS；fake **45 PASS**（基準 37，新增 9 個，原有一個 generate 測試由新測試取代）；roadmap、replay PASS；Fake ACP 4/4；prompt-sim 位元組數與 F0 相同（25132 → 23063、23381 → 23122）。`git diff --check` 通過。
- `git diff --stat`：`src/agy/host.ts` +69/−…、`src/agy/session.ts` +5、`src/context/history.ts` +26、`src/language-model/model.ts` +26、`src/plugin.ts` +3、`test/fake.mjs` +183、`test/fixtures/fake-agy.mjs` +20、`test/roadmap.mjs` +7、`test/unit.mjs` +20；共 9 個檔案，+319/−40。
- 實作：
  - `history.ts`：新增 `decide(known, prior, groups?)`，內容與原本 `ensureSession()` 的三個分歧條件完全相同；`ensureSession()` 改為呼叫它。頂部註解改寫為 agy 1.6.1 能分支整個會話、沒有 ACP cursor、私有按回合分支未使用。
  - `session.ts`：新增 `legacySessionKey()`，主回合和 `generate()` 共用。
  - `host.ts`：新增 `fork()`、私有 `forkSource()`（同步判斷：已刪除、忙碌、沒有主會話、狀態檔不可讀、歷史分歧）、私有 `sideTurn()`（`oneShot()` 與 `fork()` 共用）。判斷後無 `await` 即 `acquire()`；`session/fork` 回應後（成功或失敗）立即 `release()`。分支依 `Plan` 組 blocks；不傳 `systemPrompt`；`mcpServers: []`。
  - `model.ts`：`generate()` 有會話 ID 時先試 `host.fork()`，回傳 `undefined` 就用 `oneShot()`；日誌 `generate: forked from <key> (<plan>)` 或 `generate: one-shot (<原因>)`。
  - `plugin.ts` 頂部註解更新。
- 測試（`test/fake.mjs`）：(a) 分支、沿用主會話系統提示詞、fork 請求不帶 `systemPrompt`、不改狀態檔、主會話仍 warm；(f) catch-up 檢查點；(j) 與 (d) 無狀態請求；(k) 刪除後；(c) 三種分歧；(b) 等候工具；(h) 只有 `turns` 的設定階段（fake 的 `"slow"` 設定值延遲 300 ms）；(g) 出錯後及取消後（取消後 agy 被停止，從狀態檔映射分支已關閉的會話）；(e) `FAKE_NO_FORK`；(i) 只在 `session/fork` 期間持鎖（`FAKE_SLOW_FORK=300`）。`test/unit.mjs` 為 `decide()` 加單元測試。`test/roadmap.mjs` 的「generate 不寫被動統計」改為同時覆蓋 one-shot 和分支兩條路徑。
- 變異檢查：暫時在 `dist/` 移除 `turns.has(key)` 條件，(h) 失敗；移除 `fingerprints` 比較，(c) 第三種情況失敗。檢查後已重新 build。
- 偏離計劃：
  - `fork()` 簽名照 F1b 結果，沒有 `instructions` 參數。
  - 狀態檔讀取失敗時 `forkSource()` 回傳「state file unreadable」並改用 `oneShot()`，不拋錯（主回合仍按原有行為處理）。
  - (g) 的「正常結束後」由 (a) 覆蓋，沒有另寫。
  - fake 的 `session/fork` 可從已儲存的會話檔分支，對應 F2 第 5 步的實測結果。

---

## [x] F4. 文件

1. `README.md`「哪些請求會送往 agy」一節的 `generate` 項目改為說明：
   - 優先從主會話分支，帶完整原生上下文，可沿用提示詞快取。
   - 主會話正在執行、歷史已分歧、沒有會話 ID，或分支失敗時，改用一次性會話，以檢查點補送，受 96 KB 上限限制。
   - 每個 `generate` 請求仍用一次 agy 請求（配額）。
   - agy 沒有刪除會話的方法，分支和一次性會話的原生檔案都會留在 agy 資料目錄（`~/.gemini/<appDataDir>/`）。
2. README「會話生命週期」一節加一句：agy 沒有刪除會話的 ACP 方法，所以外掛不會刪除任何 agy 原生檔案；如需清理，由使用者手動處理，但刪除後該會話無法恢復。
3. 若 F2 量度到快取命中，把數值寫入 README 或完成紀錄。

**驗收：** `git diff --check` 通過。

**完成紀錄：**
- 2026-12-21。`README.md`「哪些請求會送往 agy」的 `generate` 項目改為分項說明：優先分支（完整原生上下文、沿用主會話系統提示詞、只在複製期間佔用主會話、可分支已關閉的會話）、改用一次性會話的情況、兩者都不寫映射及統計、配額、原生檔案留在資料目錄。「會話生命週期」加入 agy 沒有刪除方法、外掛不刪原生檔案一句。`git diff --check` 通過。
- 第 3 點：F2 **沒有**量度到快取命中，README 寫明「分支是否命中提示詞快取未經證實」及實測條件，沒有聲稱可沿用快取。這與計劃第 1 點「可沿用提示詞快取」的字眼不同，按 F2 數據修正。
- 未驗證：真實 OpenCode `/goal` 加真實 agy 的端對端分支（F1b 以 fake agy 驗證歷史一致；F2 以腳本驗證 agy 分支行為）；長會話的快取命中；跨 agy 程序重啟後分支已關閉的會話（fake 測試覆蓋，真實 agy 只在同一程序內實測）。`make metrics` 無被動樣本，沒有前後比較。

---

## 不在範圍內

- **刪除 agy 原生會話檔：** agy 沒有官方刪除方法。直接刪除資料目錄內的檔案有風險，因為檔案結構不公開，隨時可能改變。
- **用 fork 處理編輯或撤銷歷史：** 需要從指定位置（cursor）分支。若 F1 發現 agy 有宣告 cursor，只在完成紀錄記下，另開計劃處理。
- **`compaction` 改用分支：** 現行做法在主會話執行，壓縮後下一回合本來就會開新會話，不需要分支。
- **閒置時間：** Claude Agent 用 5 分鐘，本外掛預設 30 分鐘（`idleMs` 可設定）。這是刻意的取捨（減少恢復等待），不改。
