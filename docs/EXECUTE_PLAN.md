# 執行計劃：Code Review 修正項目

> 建立日期：2026-12-21
> 基準版本：`086950d`（`master`，與 `origin/master` 同步，工作區乾淨）
> 來源：與 OpenCode Claude Agent 供應商的比對審查，以及公開 repo 前的檢查。
> Claude Agent 原始碼位置：`https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/core/src/plugin/provider/claude-agent/`

---

## 給執行者的規則（先讀完再開始）

1. **按次序執行。** 項目編號就是執行次序。後面的項目可能依賴前面的改動（例如項目 2 依賴項目 1 的 `agySystem`）。
2. **每完成一項，立即更新這份檔案：**
   - 將該項標題前的 `[ ]` 改為 `[x]`。
   - 在該項的「完成紀錄」填寫：完成日期、改動的檔案、`make check` 結果、量度數值（若有），以及任何偏離計劃的地方和原因。
   - 若某個子步驟做不到，將標題改為 `[!]`，在「完成紀錄」寫明原因，然後**停下來問使用者**，不要自行改用其他做法。
3. **遵守 `AGENTS.md`：**
   - 改動前先量度（項目 0）。
   - **不可執行任何使用真實模型配額的指令**，包括 `make live`、`make bench-live`、`npm run test:live`、`test/live-*.mjs`、`npm run record -- --live`，以及任何真實的 agy 提示。只有使用者在**這個執行 session 中**明確同意才可以執行。項目 5 需要配額，必須先問。
   - 只有使用者要求才 commit 或 push。若使用者要求 commit：每個項目一個 commit，逐項暫存；commit 前檢查 `git diff --cached --stat` 和 `git diff --cached --check`。不可提交 `bridge.log`、`metrics.jsonl`、會話映射、憑證或未去敏的錄製檔。
   - 不可修改使用者的設定檔（例如 `~/.config/opencode/opencode.jsonc`）或使用者的檔案權限。
4. **每項的驗收：**
   - 執行 `make check`。它會 build，再跑 unit、fake、roadmap、replay、benchmark、prompt-sim，以及 `git diff --check`。
   - 全部通過才算完成。若缺少 OpenCode CLI，至少執行 `make test bench` 和 `git diff --check`，並在完成紀錄寫明 prompt-sim 未驗證。
5. **文件要和程式碼一致。** 改動行為時，同時更新 `README.md` 相關段落和原始碼頂部的註解。README 用繁體中文書面語。
6. **最簡單的做法優先。** 刪除程式碼勝於新增程式碼；不要加入計劃沒有要求的選項或抽象層。

### 名詞

| 名詞 | 意思 |
|---|---|
| 主會話 | 每個 OpenCode 會話對應的持久 agy ACP 會話（`src/agy/host.ts` 的 `sessions`） |
| `seen` | agy 已收到的 OpenCode 使用者訊息雜湊，按次序排列（`hashUser`） |
| 檢查點 | `checkpoint()` 產生的 `<conversation-checkpoint>` 文字，用來把 agy 錯過的歷史補送給它 |
| `plan()` | `src/context/history.ts`，決定 `continue`、`catch-up` 或 `restart` |
| 請求類型（kind） | OpenCode 的 `SessionRequestKind`：`primary`、`compaction`、`title`、`generate`。`model.request` hook 把它寫入 `x-agy-bridge-kind` 標頭 |

---

## 項目總覽

| # | 優先 | 項目 | 需要配額 | 需要使用者決定 |
|---|---|---|---|---|
| 0 | — | 基準量度 | 否 | 否 |
| 1 | P1 | 角色改從 `agent.data.system` 取得，不再比對提示詞文字 | 否 | 否 |
| 2 | P0 | 刪除自製壓縮 hook，改由 agy 撰寫 OpenCode 標準摘要 | 否 | 否 |
| 3 | P1 | 確認 `generate` 請求的用途，然後處理 | 否 | 視調查結果 |
| 4 | P2 | 補送歷史時保留使用者附件 | 否 | 否 |
| 5 | P2 | 用 agy 官方開關預先載入 MCP 工具，移除系統提示詞內的工具結構描述 | **是** | **是** |
| 6 | 公開 | 新增 LICENSE | 否 | 否 |
| 7 | 公開 | README 加入非官方聲明，淡化漏洞細節 | 否 | 否 |
| 8 | 公開 | `package.json` 補上發佈欄位 | 否 | 否 |
| 9 | 公開 | 新增 GitHub Actions CI | 否 | 否 |
| 10 | 公開 | npm 套件名稱 | 否 | **是** |

最後兩節列出「使用者自行處理」和「不在範圍內」的事項，執行者不需要處理。

---

## [x] 0. 基準量度

**目的：** 記錄改動前的狀態，之後的項目用來比較。

**步驟：**
1. 在 repo 根目錄依序執行，閱讀輸出：
   ```sh
   git status -sb
   git log -3 --oneline
   make help
   make health
   make baseline
   ```
2. `make health` 需要本機已安裝並登入的 agy。若失敗，記錄原因，繼續做離線檢查。`make health` 不會發出模型提示，不用配額。
3. `make baseline` 預計會顯示「No passive samples」，因為使用者沒有設定 `metricsFile`。**不要**為了補樣本而修改使用者設定或執行真實請求。記錄「沒有被動樣本，只有模擬基準」。
4. 執行 `make check`，記錄：
   - fake 測試 PASS 數目（上次是 34）
   - benchmark 結果（上次是 4/4）
   - prompt-sim 的系統提示詞位元組數（上次：預設代理 19,878 → 17,660；自訂代理 18,127 → 17,719）

**完成紀錄：**
- 2026-12-21。基準 `086950d`，工作區只有未追蹤的 `EXECUTE_PLAN.md`。
- `make health`：全部 PASS（Node v22.23.2、**agy 1.6.1**（計劃寫 1.5.31）、已登入、opencode-bridge/opencode-search 已安裝、23 個模型、ACP initialize + systemPrompt.append）。
- `make baseline`：沒有被動樣本（`~/.local/state/opencode-antigravity-acp/metrics.jsonl` 不存在），只有模擬基準。Fake ACP benchmark 4/4；Cold 41.25 ms、Warm 1.33 ms、Resume 29.12 ms（resume RPC 2.62 ms）、Tools 28.35 ms。
- `make check`：通過。unit PASS；fake **34 PASS**；roadmap、replay 全 PASS；benchmark 4/4；`git diff --check` 通過。
- prompt-sim 位元組數（與計劃記載的上次數值不同，以此為新基準）：預設代理 **25,132 → 23,063**（省 2,069，8.23%）；自訂代理 **23,381 → 23,122**（省 259，1.11%）。
- 註：`/tmp/opencode` 不可寫入，臨時檔改用 `mktemp -d`。

---

## [x] 1. 角色改從 `agent.data.system` 取得（審查 2-1）

**問題：** `src/context/instructions.ts` 的 `agySystem()` 判斷 `system[0]` 是否為 OpenCode 預設提示詞，方法是比對文字開頭 `"You are an AI agent running in OpenCode, a coding agent harness."`。OpenCode 改了這句的任何一個字，整段 OpenCode harness 提示詞就會在沒有任何提示的情況下送給 agy，與 agy 自己的提示詞重疊。

**Claude Agent 的做法**（`claude-agent/instructions.ts`）：一律丟掉 `system[0]`，因為它是 OpenCode 已解析的角色，或者 OpenCode 預設提示詞；角色改從已解析的 agent 讀取（`agent.data.system`）。原始碼註解：「Read the role from the resolved agent, not by guessing which prompt text is a built-in.」

**改動：**
1. `src/context/instructions.ts`，`agySystem(parts, role)`：
   - 一律移除 `parts[0]`。
   - 若 `role` 是非空字串，在最前面放入 `{ type: "text", text: role }`。
   - `parts.slice(1)` 的其餘部分沿用現有邏輯：有效的 `metadata.experimental.instructions` 移除 `core/date` 和 `core/environment`；中繼資料缺失或與文字不符的部分整段保留。
   - 刪除比對 `"You are an AI agent running in OpenCode…"` 的程式碼。
   - 更新函式上方的註解，說明 `parts[0]` 是 OpenCode 已解析的角色或預設提示詞，由 `role` 取代。
2. `src/plugin.ts` 的 `context` hook：維持「取得 agent 失敗（`agent` 為 `undefined`）時不改動 `event.system`」。這是保守做法，避免誤刪。
3. **不要**加入 Claude Agent 的 `# Agent role (from OpenCode)` 標題。目標是令 prompt-sim 的位元組數維持不變。

**測試：**
1. `test/unit.mjs` 第 75-80 行附近的 `agySystem` 測試，改為以下情況：
   - 預設代理：`parts[0]` 是任意文字（**刻意用一句不是 OpenCode 原文的句子**），`role` 為 `undefined` 或 `""`：結果不含 `parts[0]`。
   - 自訂代理：`role = "ROLE"`：結果第一項是 `ROLE`，`parts[0]` 已移除。
   - `core/date`、`core/environment` 依然被移除，其他來源保留且次序不變。
   - 中繼資料與文字不符的部分整段保留。
2. `test/prompt-sim.mjs` 不用改。執行後兩組位元組數必須與項目 0 記錄的數值**完全相同**。若不同，代表 OpenCode 2.5.1 的 `system[0]` 不是角色或預設提示詞：停下來，在完成紀錄寫明實際內容，然後問使用者。
3. `test/fixtures/unfiltered/` 是沒有篩選的對照版本，不要改。

**驗收：** `make check` 全部通過；prompt-sim 數值不變。

**完成紀錄：**
- 2026-12-21。檔案：`src/context/instructions.ts`（一律移除 `parts[0]`，`role` 非空時放在最前；刪除文字比對；更新註解）、`test/unit.mjs`（改用非 OpenCode 原文的 `parts[0]`，測試 `undefined`/`""`/`"ROLE"`、date/environment 移除、中繼資料不符保留）、`README.md` 第 13 行（描述改為一律移除第一段並從代理讀取角色）。`src/plugin.ts` 不用改（`agent` 為 `undefined` 時本來就不改 `event.system`）。
- `make check`：通過。unit PASS；fake 34 PASS；benchmark 4/4。
- prompt-sim：預設代理 25,132 → 23,063；自訂代理 23,381 → 23,122，與項目 0 **完全相同**。

---

## [x] 2. 刪除自製壓縮 hook，改由 agy 撰寫標準摘要（審查 3-1、3-2，P0）

### 問題

`src/plugin.ts` 的 `compaction` hook 設定 `event.result`，令 OpenCode 跳過模型請求，改用 `transcript()` 產生的逐字紀錄（最多 24,000 字元，以 `[agy-bridge compaction checkpoint]` 標記開頭）作為摘要。

- **3-1：** 這個設計假設壓縮後 agy 仍沿用舊會話。實測 OpenCode 2.5.1 壓縮後，`plan()` 會開新 agy 會話，所以 agy 只拿到最近 24,000 字元的逐字紀錄：沒有目標、決策和待辦。摘要第二行寫著「agy still holds this conversation in its own session」，這在新會話中是錯的。
- **3-2：** 壓縮摘要屬於整個 OpenCode 會話。如果壓縮時用的是 agy，之後切到 Claude 或其他供應商，它們也只拿到這份逐字紀錄，不是 OpenCode 的標準結構化摘要。本外掛的 hook 因此影響了其他供應商。

### Claude Agent 的做法

- `compaction` 和 `generate` 請求會送到模型。Claude 從主會話分支（`forkSession`），帶著完整原生上下文執行 OpenCode 的標準摘要提示詞。
- `context`、`generate`、`compaction` 三個 hook 都會套用同一套系統提示詞處理（`claude-agent/instructions.ts` 的 `KINDS`）。

### 本專案的新做法（已決定，照做）

agy 不能分支，但**不需要分支**，理由如下：
- 壓縮完成後，OpenCode 的歷史以摘要開頭。摘要雜湊不在 `seen` 中，所以下一回合 `plan()` 必定判斷為 `restart`，開新 agy 會話並補送「摘要 + 最近對話」。
- 因此，在主會話中執行壓縮請求，留下的那一輪對話不會被沿用，不會造成污染。
- 好處：agy 主會話有完整上下文（不受 96 KB 檢查點限制），摘要品質最好，也能沿用提示詞快取。
- 若壓縮失敗或被取消：`seen` 已包含壓縮提示的雜湊，下一回合會判斷為 `restart`，以完整歷史重建。這是正確的行為，只是多開一個會話。

**所以：`compaction` 請求走與 `primary` 完全相同的路徑，唯一差別是不提供工具。**
- 摘要只需要文字輸出。
- 若提供工具，agy 可能在壓縮期間呼叫工具，而 OpenCode 的壓縮流程不會執行工具，結果會卡住。
- 工具不同會令 `sig` 改變，`ensureSession` 會以新設定關閉並恢復主會話。恢復會保留 agy 的對話紀錄，這是預期行為。

### 步驟

**2-0. 先確認 OpenCode 送來的壓縮請求格式（不用配額）**
1. 先完成 2-1（刪除 hook）並 build。
2. 在 `src/language-model/model.ts` 的 `doStream` 開頭**暫時**加入一行 log，例如：
   ```ts
   this.host.log(`DEBUG kind=${options.headers?.[KIND_HEADER]} session=${options.headers?.["x-opencode-session-id"]} tools=${options.tools?.length} toolChoice=${JSON.stringify(options.toolChoice)} roles=${options.prompt.map(m => m.role).join(",")}`);
   ```
3. 在 `test/prompt-sim.mjs` 壓縮情境的外掛 options 中**暫時**加入 `logFile`，指向臨時目錄內的檔案。執行 `make prompt`，在刪除臨時目錄前讀取該 log。
4. 記錄以下事項：
   - 壓縮請求的 kind 是否為 `compaction`
   - 是否帶 `x-opencode-session-id`，值是否與主會話相同
   - 是否帶工具、`toolChoice` 是甚麼
   - 最後一則訊息的角色是否為 `user`
5. 記錄完後**刪除**這兩處暫時改動。
6. 若最後一則訊息不是 `user`，或沒有 session ID：停下來問使用者，因為下面的設計假設兩者都成立。

**2-1. `src/plugin.ts`**
1. 刪除整個 `ctx.session.hook("compaction", …)` 註冊，以及 `COMPACTION_MARKER`、`transcript` 的 import。
2. 把現有 `context` hook 的內容（`agySystem` 篩選，以及工具錯誤標記 `toolError`、`toolAborted`）抽成一個函式。用同一個函式為 `"context"`、`"compaction"`、`"generate"` 三個 hook 註冊，都用 `scope`（`{ providerID }`）。三者的事件型別都繼承 `SessionContext`，形狀相同（見 `node_modules/@opencode/plugin/dist/promise/session.d.ts`）。
3. 更新檔案頂部註解：刪除 `compaction: plain-text transcript…` 兩行，改為說明 compaction 由 agy 在主會話中撰寫 OpenCode 的標準摘要，不提供工具。

**2-2. `src/language-model/model.ts`**
1. 請求類型檢查改為接受 `primary` 和 `compaction`。其他類型維持拋出錯誤，錯誤訊息要列出可接受的類型。`generate` 留待項目 3 處理，這一步仍然拒絕。
2. 若 kind 是 `compaction`，或 `options.toolChoice?.type === "none"`，則 `tools = []`。
3. 「`primary requests require at least one function tool`」檢查只適用於 `primary`。
4. 其餘流程完全不變：`ensureSession` → `plan()` → 檢查點 → `host.prompt()`，`seen` 照常加入最後一則訊息的雜湊。

**2-3. `src/context/history.ts`**
1. 刪除 `COMPACTION_MARKER`、`transcript()`、`isCompactionSummary()`、`TRANSCRIPT_LIMIT`，以及 `plan()` 開頭處理壓縮的整個分支（`const c = findLastIndex(…)` 到該 `if` 區塊結束）。
2. 若 `findLastIndex` 和 `replies` 的 import 已沒有其他用途，一併刪除。
3. `checkpoint()` 的說明句改為：`This part of the conversation happened without you (another model answered, or the history was edited or compacted). Use it as context; its tool calls have already run.`
4. 更新檔案頂部註解，令它與刪除後的程式碼一致。

**2-4. `src/agy/host.ts`**
1. 刪除 `ensureSession` 內的 `compacted` 變數，條件改為 `changed || (last !== undefined && last !== known?.reply)`。
2. 刪除已不用的 import（`isCompactionSummary`；`hashUser` 若沒有其他用途也刪除）。
3. 不要改 `compactAt`、`/compact`、`compacting` 相關程式碼。那是 agy 內部的主動壓縮（README「主動壓縮上下文」），與這個項目無關。

**2-5. 測試**
1. `test/unit.mjs`：
   - 刪除第 89-130 行附近所有壓縮相關測試：由「After the bridge's own compaction」註解開始，到 `transcript` 測試最後一個斷言 `assert.ok(!opencodeTranscript.includes("undefined"))` 為止。
   - 第 4 行的 import 只移除 `COMPACTION_MARKER` 和 `transcript`，保留 `checkpoint`、`hashUser`、`plan`。
   - 第 151 行附近「Non-agent requests are refused」的迴圈改為 `[undefined, "", "title", "generate", "unknown"]`，即移除 `"compaction"`。
2. `test/fake.mjs`：
   - 第 10 行刪除 `COMPACTION_MARKER` import。
   - 第 205-218 行「after compaction a repeated message answered elsewhere is caught up」改寫為兩個測試：
     - (a) kind 為 `compaction`、沒有工具的請求可以完成，回覆來自 fake agy。
     - (b) 壓縮後的歷史（一則摘要使用者訊息 + 最近對話）再送 `primary`：日誌出現 `history diverged`，fake agy 的新會話收到的檢查點包含摘要文字。
   - 測試輔助函式 `turn()` 若不能指定 kind 或不帶工具，先擴充它。
3. `test/prompt-sim.mjs` 第 106-108 行：
   - 刪除「`compaction used the bridge summary`」和 `\[result read\]` 兩個斷言。
   - 改為斷言：
     - 有 `type === "compaction"` 的訊息，內容**不含** `[agy-bridge compaction checkpoint]`。
     - 摘要文字來自 fake agy 的回覆。fake 的預設回覆是 `ECHO:<最後一句>`，見 `test/fixtures/fake-agy.mjs` 第 168 行。
     - 會話 `outcome === "succeeded"`。
     - 壓縮後那一回合（`"after compaction"`）由一個新的 fake agy 會話處理，該會話的 transcript 包含摘要文字。
   - 更新該段的 `console.log` 說明文字。

**2-6. 文件**
1. `README.md` 第 164 行起「只有代理回合會送往 agy」：改為 `primary` 和 `compaction` 會送往 agy，`title` 不會，`generate` 依項目 3 的結果描述。
2. `README.md` 第 169 行（`compaction` 那一項）：整段重寫，說明：
   - 壓縮請求在 agy 主會話執行，不提供工具，由 agy 撰寫 OpenCode 的標準摘要。
   - 摘要屬於整個會話，切換到其他供應商也會沿用。
   - 下一回合會開新 agy 會話，補送摘要和最近對話。
   - **每次 OpenCode 壓縮會用一次 agy 請求（配額）。**由於工具回合回報的是實際上下文佔用量，OpenCode 一般只在 agy 上下文接近模型視窗時才壓縮，而 `compactAt` 通常更早觸發。
3. `ROADMAP.md`：搜尋 `compaction`、`壓縮`、`COMPACTION_MARKER`，更新已過時的描述。

**驗收：**
- `make check` 全部通過。
- `grep -rn "COMPACTION_MARKER\|isCompactionSummary\|transcript(" src test` 只剩 fake agy 本身的 `s.transcript`，沒有其他結果。
- 在完成紀錄寫下 2-0 觀察到的請求格式，以及刪除和新增的行數（`git diff --stat`）。

**完成紀錄：**
- 2026-12-21。
- **2-0 觀察（fake agy + 真實 OpenCode，不用配額）：** 壓縮請求 `kind=compaction`；帶 `x-opencode-session-id`，值與主會話相同（`ses_agypromptsim0002`）；**帶 12 個工具**，`toolChoice` 為 `undefined`；訊息角色 `system,user,assistant,tool,assistant,user`，最後一則是 `user`。前提成立。暫時改動已刪除（`grep DEBUG src test` 無結果）。
- 另一觀察：壓縮後 OpenCode 把摘要、`<recent-context>` 和待處理訊息（"after compaction"）合成**一則**使用者訊息，外層是 OpenCode 自己的 `<conversation-checkpoint>`。所以新 agy 會話是以這則訊息本身取得摘要（`prior` 為空，沒有另加檢查點）。prompt-sim 的斷言按此寫。
- 檔案：`src/plugin.ts`（刪除 compaction hook 及 import；抽出 `prepare()`，註冊 context/compaction/generate；更新頂部註解）、`src/language-model/model.ts`、`src/context/history.ts`、`src/agy/host.ts`、`test/unit.mjs`、`test/fake.mjs`、`test/prompt-sim.mjs`、`README.md`、`ROADMAP.md`。
- 偏離計劃：
  1. `model.ts`：「至少一個函式工具」檢查用 OpenCode **提供的**工具（`offered`），而非過濾後的 `tools`。否則 `primary` + `toolChoice: none` 會被錯誤拒絕。
  2. `plan()` 的 `reply` 參數只用於已刪除的壓縮分支，一併刪除（`host.ts` 呼叫改為 `plan(prior, seen)`）。
  3. `test/unit.mjs` 另加一個 `plan()` 測試：歷史以未收過的摘要開頭時判斷為 `restart`。
  4. `test/prompt-sim.mjs` 的佔用量斷言改用 `first.transcript[0]`，因為壓縮提示現在也寫入同一個 fake 會話。
  5. README 第 179 行（壓縮後比對最近對話尾段）描述的邏輯已刪除，改寫為「壓縮後一律視為歷史分歧」；README 測試說明刪除「壓縮偵測」；ROADMAP 第 31 行同步更新。
- 驗收 grep `COMPACTION_MARKER\|isCompactionSummary\|transcript(` 在 src/test：無結果。
- `git diff --stat`（相對 `086950d`，含項目 1）：10 個檔案，+113 / −209。
- `make check`：通過。unit PASS；fake **35 PASS**（刪 1 加 2）；benchmark 4/4；prompt-sim 25,132 → 23,063、23,381 → 23,122（不變）；壓縮情境通過；`git diff --check` 通過。

---

## [x] 3. 確認 `generate` 請求的用途，然後處理（審查 2-3）

**問題：** `generate` 請求目前會拋出「expected a primary request」。Claude Agent 會處理這類請求（從主會話分支）。若 OpenCode 的某個內建功能會發出 `generate` 請求，選用 agy 模型時這個功能就會失敗。

**限制：** `generate` 是附帶請求，結果不屬於對話歷史。若像壓縮一樣在主會話執行，主會話會多出一輪 OpenCode 不知道的對話，下一回合就要 `restart`（開新會話並補送全部歷史）。代價太高，所以**不可**走主會話路徑。

**步驟：**
1. 調查 OpenCode 2.5.1 哪些功能會發出 `generate` 請求：
   - 在 OpenCode 原始碼（`https://github.com/anomalyco/opencode`，`dev` 分支，`packages/core/src`）搜尋 `"generate"` 這個 request kind，以及 `session.generate` 的呼叫者。
   - 在完成紀錄列出功能名稱和檔案路徑。
2. 按調查結果處理：
   - **(a) 沒有內建功能使用**（只有外掛 API `ctx.session.generate`）：
     - 維持拒絕，但把錯誤訊息改為 `antigravity: "generate" requests are not supported; use another model for this feature.`
     - 在 README「只有代理回合會送往 agy」一節寫明。
     - 更新 `test/unit.mjs` 對應斷言。
   - **(b) 有常用的內建功能使用：停下來問使用者。** 提出的方案是：用一次性 agy 會話執行。做法類似 `src/search.ts`：`session/new`，不寫入狀態檔，不提供工具；歷史以 `checkpoint()` 補送（受 96 KB 限制）；完成後 `session/close`。每次會用一次配額。使用者同意後才實作，並補上 fake 測試。

**完成紀錄：**
- 2026-12-21。調查 OpenCode `dev` 分支原始碼（未在本機 OpenCode 2.5.1 二進位檔逐一核對）：
  - `packages/core/src/session/generate.ts:77`：`SessionGenerate.generate` 以 `{ kind: "generate" }` 解析模型，即 `ctx.session.generate` 的實作。
  - **內建 `/goal` 指令**（`packages/core/src/plugin/goal.ts:172`）：每一輪結束、會話將閒置時，用 `ctx.session.generate({ sessionID, prompt })` 執行「審查員」，判斷 done/continue/blocked/paused/wait。使用會話目前的模型，帶會話歷史。選用 agy 時 `/goal` 每輪都會失敗並暫停。
  - **內建 code mode 的 `llm()`**（`packages/core/src/tool/plugin/codemode-agents.ts:830、842`）：子任務的無狀態文字請求，`kind: "generate"`，預設用父會話模型（降為 low variant）。註解寫明「Keep it out of the stateless request headers」，即可能**不帶** `x-opencode-session-id`。
  - 外掛 API：`packages/plugin/src/promise/adapter.ts:732`；伺服器端點 `packages/server/src/handlers/session.ts:690`。
- 結論：屬於 **(b) 有內建功能使用**（`/goal`、code mode）。曾標記 `[!]` 並詢問使用者；使用者於 2026-12-21 選擇方案 (b)。
- 實作（只用 fake agy，未做真實測試，未用配額）：
  - `src/agy/host.ts`：新增 `oneShot()`。在現有 agy 程序上 `session/new`（`mcpServers: []`，沒有 MCP shim，即沒有工具；系統提示詞經 `systemPrompt.append`），設定模型後送出提示，回合結束時 `session/close`。`prompt()` 對 `ephemeral` 會話不呼叫 `store.setSeen`，所以不寫入狀態檔。
  - `src/agy/session.ts`：`Session` 加上 `ephemeral?`。
  - `src/language-model/model.ts`：接受 `generate`，交給 `generate()`。歷史（最後一則使用者訊息之前的訊息）以 `checkpoint()` 補送；最後一則須為 `user`。沒有 `x-opencode-session-id` 時 cwd 用 `tmpdir()`（code mode 可能不帶 session ID），這點計劃沒有寫明。錯誤訊息改為列出三種類型。
  - 偏離計劃：沒有像 `src/search.ts` 那樣另開 agy 程序，改為重用主機已啟動的 agy 程序，省去啟動時間。同樣不寫狀態檔、不提供工具，完成即關閉。
  - `src/plugin.ts` 頂部註解、`README.md`「哪些請求會送往 agy」一節（標題由「只有代理回合…」改名），寫明每次 `generate` 用一次配額。
- 測試：`test/unit.mjs` 拒絕清單移除 `generate`，正則改為新訊息。`test/fake.mjs` 新增「generate runs in a one-off session without tools, leaving the main session warm」：回覆帶檢查點及歷史、沒有工具呼叫、日誌有 `close acp (one-shot finished)`、狀態檔不變、主會話下一回合沒有重建，以及不帶 session ID 的請求也可完成。
- `make check`：通過。unit PASS；fake **36 PASS**；benchmark 4/4；prompt-sim 數值不變；`git diff --check` 通過。
- 未驗證：真實 agy 上的 `/goal` 和 code mode（需要配額）。

---

## [x] 4. 補送歷史時保留使用者附件（審查第 1 項）

**問題：** `checkpoint()` 把使用者附件寫成 `[user attached file: <檔名>]`。例如使用者先用 Claude 傳了截圖，再切換到 agy，agy 就看不到那張圖。Claude Agent 的檢查點會保留真實的圖片和文件區塊。

**改動：**
1. `src/language-model/messages.ts`：把 `userBlocks()` 內「單一 file part → ACP 區塊」的轉換抽成 `fileBlock(part)` 並匯出。`userBlocks()` 改為呼叫它，行為不變。
2. `src/context/history.ts`：新增 `checkpointFiles(missed, limit = 4)`。它回傳 `missed` 中**使用者訊息**的 file parts，最多 `limit` 個，取最新的那幾個，次序由舊到新。
   - 只取 `role === "user"` 的訊息。
   - 工具結果附帶的媒體已在 `model.ts` 由 `isToolMedia` 排除，不用處理。
3. `src/language-model/model.ts`：在 `blocks.unshift({ type: "text", text: checkpoint(...) })` 之後，把 `checkpointFiles(history.missed).map(fileBlock)` 插在檢查點文字之後、新訊息的區塊之前。
   - 最終次序：`[檢查點文字, ...舊附件, ...新訊息區塊]`。
4. `checkpoint()` 文字內的佔位不用改，仍然寫 `[user attached file: …]`。
5. 上限 4 個是為了避免大量附件令提示詞過大。在常數旁加一行註解說明這個理由。

**測試：**
1. `test/fake.mjs` 新增一個測試：
   - 歷史中有另一個模型回答過的使用者訊息，帶一張 image file part。
   - 然後用 agy 發新訊息。
   - fake agy 回覆必須包含 `[1 image]`（見 `test/fixtures/fake-agy.mjs` 第 91 和 168 行）。
2. `test/unit.mjs` 新增：`checkpointFiles` 只取使用者訊息、最多 4 個、保留最新的、次序由舊到新。

**文件：** README「對話歷史與模型切換」一節，加一句：補送歷史時會附上最近 4 個使用者附件。

**驗收：** `make check` 全部通過。

**完成紀錄：**
- 2026-12-21。檔案：`src/language-model/messages.ts`（抽出並匯出 `fileBlock()`，`userBlocks()` 改為呼叫它，行為不變）、`src/context/history.ts`（`checkpointFiles(missed, limit = 4)` 及常數 `CHECKPOINT_FILES`，旁邊有註解說明上限理由）、`src/language-model/model.ts`（次序為 `[檢查點文字, ...舊附件, ...新訊息區塊]`）、`README.md`「對話歷史與模型切換」。
- 偏離計劃：項目 3 新增的 `generate()` 也用同一做法附上附件，令兩條補送路徑一致。
- 測試：`test/unit.mjs` 測試 `checkpointFiles`：只取使用者訊息（排除助理和工具結果）、最多 4 個、保留最新、由舊到新，以及沒有附件時回傳空陣列。`test/fake.mjs` 新增「checkpoint keeps missed user attachments」，回覆為 `ECHO:what colour is it [1 image]`。
- `make check`：通過。unit PASS；fake **37 PASS**；benchmark 4/4；prompt-sim 不變；`git diff --check` 通過。

---

## [!] 5. 用 agy 官方開關預先載入 MCP 工具（審查 2-2）——**需要配額，先問使用者**

**背景：**
- 目前 `src/language-model/model.ts` 第 90 行把 `toolSchemaSection(tools)`（所有工具的結構描述）寫進系統提示詞。
- 原因：agy 預設延遲載入客戶端 MCP 工具，否則模型會嘗試用 `read_file` 讀結構描述。
- agy 1.5.31 二進位檔內的更新記錄寫明，可用以下官方開關一開始就載入結構描述：
  > Editors that need eager schemas can opt in via `_meta.antigravity.eagerMcpServers`, `_meta.antigravity.forceAllToolsEager`, or per-tool `_meta["antigravity/alwaysLoad"]`.

  （查證方法：`strings $(readlink -f $(which agy)) | grep eagerMcpServers`）

**目標：** 改用官方開關，從系統提示詞移除整段工具描述，避免工具描述重複，並減少 token。

**步驟：**
1. **離線（不用配額）：**
   - 用 `strings` 找出 `eagerMcpServers` 的格式：它是伺服器名稱陣列、布林值，還是物件。也確認它放在 `session/new` 參數的 `_meta.antigravity` 之下。
   - 在完成紀錄寫下證據。若找不到格式，標記 `[!]` 並停下來。
2. **問使用者是否同意用配額做真實測試。** 不同意就標記 `[!]`（原因：未獲配額同意），然後跳到項目 6。
3. 使用者同意後，在 `src/tools/server.ts` 的 `register()` 加入官方開關（只針對本會話的 `serverName`），並刪除 `model.ts` 中的 `toolSchemaSection` 附加。兩件事**必須在同一個改動內完成**：只加開關不刪描述，會令工具描述重複。
4. 真實測試（只限使用者同意的次數）：
   - 用 agy 跑一個需要讀檔和執行指令的回合。
   - 確認 agy 直接呼叫 OpenCode 工具，沒有嘗試用 `read_file` 讀結構描述。
   - 記錄改動前後同一負載的輸入 token。
5. 若測試失敗：還原改動，標記 `[!]` 並寫明現象。
6. 成功後更新 README 第 14 行（`systemPrompt.append` 那一項）和 prompt-sim 的位元組數紀錄。若 `src/tools/schema.ts` 已沒有用途，一併刪除。

**完成紀錄：**
- 2026-12-21。本機 agy 是 **1.6.1**（`~/.local/bin/agy`）。
- **離線證據（`strings`）：**
  - 更新記錄原文仍在：「Editors that need eager schemas can opt in via `_meta.antigravity.eagerMcpServers`, `_meta.antigravity.forceAllToolsEager`, or per-tool `_meta["antigravity/alwaysLoad"]`.」
  - 格式：`Ignoring unsupported eagerMcpServers format in _meta.antigravity (expected list or string, got %T)` 及 `Ignoring non-string entry in _meta.antigravity.eagerMcpServers (got %T)`，即**伺服器名稱字串陣列**（或單一字串）。
  - 位置：`cli/acp/server.extractAntigravityEagerMCPServers`、`server.sessionEagerMCPServers`，屬會話參數的 `_meta.antigravity`。另有 `mcp.entryForceAllToolsEager`（per-server）及工具 `tools/list` 的 `_meta["antigravity/alwaysLoad"]`。
- **配額同意：** 使用者同意最多 2 個真實回合，實際用了 2 個。用臨時腳本（放在 repo 外，不提交），`gemini-4-neon:low`，負載為讀 `package.json` 加執行 `node --version`（bash 工具只執行這一句）。
- **改動前（回合 1）：** 成功。3 步，依次呼叫 `read`、`bash`，沒有 `read_file`，2 次授權都是 `allow_once`，回覆 `opencode-antigravity-acp v22.23.2`。整個回合：inputTokens 6,809、cachedRead 1,605（合計 8,414），output 367；上下文佔用 4,660。
- **改動後（回合 2）：** 在 `register()` 加入 `eagerMcpServers: [serverName]`，並刪除 `toolSchemaSection` 附加。**失敗**：只有 1 步，沒有 OpenCode 工具呼叫，回覆空白。agy 發出 2 個 `tool_call`，其中 1 個授權請求被 `permissions.ts` 回覆 `reject_once`。沒有 `read_file`。inputTokens 3,951（沒有快取），output 268。輸入較少是因為沒有工具描述、回合也提早結束，**不能當作改善證據**。
- **推斷（未驗證）：** eager 模式下 agy 直接呼叫工具，不經 `call_mcp_tool`，授權請求的 `toolCall.rawInput` 沒有 `ServerName` / `ToolName`，所以 `permissionResponse()` 判斷為外來工具而拒絕。要修正，須先記錄 eager 模式下 `session/request_permission` 的實際 `toolCall` 格式，這需要再用至少 1 個真實回合。
- **處理：** 已還原兩處改動（`git diff 086950d -- src/tools/server.ts` 無輸出；`model.ts` 恢復 `toolSchemaSection`）。`make check` 通過（unit PASS、fake 37 PASS、benchmark 4/4、prompt-sim 不變）。README 及 `schema.ts` 未改。
- **待使用者決定：** 是否再用配額記錄 eager 模式的授權請求格式，然後調整 `permissions.ts`。

---

## [x] 6. 新增 LICENSE

**背景：** `package.json` 寫 `"license": "MIT"`，但 repo 沒有 LICENSE 檔。

**改動：** 在 repo 根目錄新增 `LICENSE`，使用標準 MIT 全文，版權行寫 `Copyright (c) 2026 Ray Ng`。這個名字與 git commit 作者名相同，已經公開。若使用者想用其他名稱，由使用者修改。

**驗收：** `git diff --check` 通過。

**完成紀錄：**
- 2026-12-21。新增 `LICENSE`（標準 MIT 全文，`Copyright (c) 2026 Ray Ng`）。`git diff --check` 通過。

---

## [x] 7. README：非官方聲明，淡化漏洞細節

**改動：**
1. 在 `README.md` 標題下、路線圖連結之前，加入一段聲明（繁體中文），內容包括：
   - 這是非官方的社群專案，與 Google、Antigravity 團隊及 OpenCode 團隊無關，也未獲他們認可。
   - 外掛只透過官方 `agy acp` 介面使用 agy，以 agy 自己的登入執行，不讀取或保存登入權杖。
   - 使用者須自行遵守 Google Antigravity 服務條款及使用政策。
2. `README.md` 第 10 行最後一句（描述 agy 檔案工具已知問題的細節）改為：「agy 的檔案工具維持停用，所有檔案操作都經 OpenCode 的權限檢查。」
   - 不要在公開文件寫出未修補安全問題的細節。是否向 Google 回報由使用者決定，見「使用者自行處理」。

**驗收：** `git diff --check` 通過；README 其他段落沒有引用被刪除的那句。

**完成紀錄：**
- 2026-12-21。`README.md` 標題下、路線圖連結前加入非官方聲明（引用區塊）：與 Google、Antigravity 團隊及 OpenCode 團隊無關，也未獲認可；只用官方 `agy acp`，以 agy 自己的登入執行，不讀取或保存權杖；使用者須自行遵守服務條款及使用政策。第 10 行（現為第 12 行）的 `read_file` 句子改為「agy 的檔案工具維持停用，所有檔案操作都經 OpenCode 的權限檢查。」
- 檢查：README 其他段落沒有引用被刪除的句子（第 16、232 行提及 `read_file` 的是延遲載入和停用測試，與該問題無關）。src/test 也沒有相關描述。`git diff --check` 通過。
- 注意：未追蹤的 `EXECUTE_PLAN.md` 本身仍寫有這個問題的細節（第 370、447 行）。公開 repo 前不要提交這份檔案，或先刪除那兩處。

---

## [x] 8. `package.json` 補上發佈欄位

**改動：**
1. 加入 `"files": ["dist", "agents", "README.md", "LICENSE"]`。
   - `agents/` 是使用者要安裝到 `~/.gemini/config/agents/` 的自訂代理定義（見 `src/agy/health.ts` 第 35 行），所以要包含。
2. 加入 `"repository": { "type": "git", "url": "git+https://github.com/Array417/agy-connection-opencode.git" }`（來自 `git remote -v`）。
3. 加入 `"engines": { "node": ">=22" }`。目前開發環境是 Node 22；不要聲稱支援未測試的舊版本。
4. 加入 script `"prepack": "npm run build"`，確保打包時 `dist/` 是最新的（`dist/` 在 `.gitignore` 內）。
5. **不要改** `name`。見項目 10。

**驗收：**
- 執行 `npm pack --dry-run`，確認清單只有 `dist/`、`agents/`、`README.md`、`LICENSE`、`package.json`。
- 清單**不包含** `test/`、`src/`、`bridge.log`、`metrics.jsonl`、`test/fixtures/recordings/`。
- 在完成紀錄貼上檔案數目和總大小。

**完成紀錄：**
- 2026-12-21。`package.json` 加入 `files`、`repository`、`engines`（`node >=22`）及 script `prepack: npm run build`；`name` 未改。
- `npm pack --dry-run`：共 **57 個檔案**（`dist/` 52、`agents/` 2、`LICENSE`、`README.md`、`package.json`）；打包 **52.3 kB**，解壓後 153.2 kB。清單不含 `test/`、`src/`、`bridge.log`、`metrics.jsonl` 或錄製檔。`prepack` 已在打包時執行 build。

---

## [x] 9. 新增 GitHub Actions CI

**改動：** 新增 `.github/workflows/ci.yml`：
- 觸發：`push` 和 `pull_request`
- 執行環境：`ubuntu-latest`，Node 22（`actions/setup-node`，`cache: npm`）
- 步驟：`npm ci`、`npm run build`、`npm test`
- **不要**加入 `prompt-sim`（需要 OpenCode CLI）、`benchmark`，或任何 live 測試。

**本機驗證（必須做）：** `npm test` 不可依賴本機的 agy 或 OpenCode。用沒有 agy 的乾淨環境跑一次：
```sh
env -i HOME=$(mktemp -d) PATH="$(dirname "$(which node)"):/usr/bin:/bin" npm test
```
若失敗，找出依賴本機環境的測試，修正測試（不是修正 CI），並在完成紀錄寫明。

**驗收：** 上述指令通過；`git diff --check` 通過。真正的 GitHub 執行結果要等使用者 push 後才知道，在完成紀錄寫明「未在 GitHub 上驗證」。

**完成紀錄：**
- 2026-12-21。新增 `.github/workflows/ci.yml`：`push` 和 `pull_request` 觸發，`ubuntu-latest`，`actions/setup-node@v4`（Node 22，`cache: npm`），依次執行 `npm ci`、`npm run build`、`npm test`。沒有加入 prompt-sim、benchmark 或 live 測試。repo 已有 `package-lock.json`。
- 乾淨環境：`env -i HOME=$(mktemp -d) PATH="/usr/bin:/bin" npm test`（node 在 `/usr/bin`；已確認這個 PATH 下沒有 `agy` 和 `opencode`）**通過**：unit PASS、fake 37 PASS、roadmap 及 replay PASS。不用修改測試。
- `git diff --check` 通過。**未在 GitHub 上驗證**（要等使用者 push）。

---

## [!] 10. npm 套件名稱——**需要使用者決定，不要自行執行**

**背景：** npm 上的 `opencode-antigravity-acp` 已被另一個專案使用（system1970/orkestrate）。

**風險：** 套件名稱同時出現在 `src/plugin.ts` 的 `id: "opencode-antigravity-acp"`、`PROVIDER_PACKAGE = "aisdk:opencode-antigravity-acp"`、README 的安裝設定，以及使用者自己的 `opencode.jsonc`。改名會令現有設定失效（違反「不破壞使用者」原則）。

**步驟：**
1. 問使用者兩件事：
   - 是否發佈到 npm？
   - 若發佈，新名稱是甚麼（例如 `@array417/opencode-antigravity-acp` 這類 scoped 名稱）？
2. 使用者決定後才改：
   - 只改 `package.json` 的 `name`。
   - `PROVIDER_PACKAGE` 必須與新名稱一致，`aisdk:` 前綴保留。
   - 外掛 `id` 和供應商 ID（`antigravity`）**保持不變**，避免使用者的狀態和設定失效。
   - 更新 README 安裝段落；在 README 寫明舊設定要改的那一行。
3. 若使用者暫時不發佈，標記 `[!]`，原因寫「使用者暫不發佈」。

**完成紀錄：**
- 2026-12-21。使用者暫不發佈。沒有改動 `name`、`PROVIDER_PACKAGE`、外掛 `id` 或 README。

---

## 使用者自行處理（執行者不要做，完成全部項目後提醒使用者）

1. `bridge.log` 目前權限是 0664。外掛拒絕寫入不安全的日誌檔，所以除錯日誌由 2026-12-16 起停用。若需要日誌，請自行執行：`chmod 600 /home/ray-ng/side-project/agy-connection-opencode/bridge.log`
2. 改動 build 好後，在 OpenCode 執行 `/reload`（或重新啟動 OpenCode）載入新版外掛。
3. 決定是否向 Google 回報 agy 檔案工具的已知問題（經官方漏洞回報渠道）。
4. 決定是否在公開 repo 前處理 git 歷史中公開的 commit 作者電郵。

## 不在範圍內（審查時已判斷為合理差異，不用修改）

- 檢查點用 `[user]` 文字前綴，而非 Claude Agent 的 XML 標籤，且有 96 KB 上限：上限是因為 agy 會從尾部截斷過大的提示詞，有實測根據。
- 歷史被改動時一律重建 agy 會話，而非分支：agy 沒有分支功能。
- 只有工具呼叫、沒有文字的回覆被另一個模型替換時偵測不到：已知限制，暫不處理。
- `compactAt`（agy 內部 `/compact`）：運作正常，與項目 2 無關。
