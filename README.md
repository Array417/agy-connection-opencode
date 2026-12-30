# opencode-antigravity-acp-bridge

這個 OpenCode 外掛透過官方 Antigravity CLI（`agy acp`）接續對話，讓 agy 經 MCP 使用 OpenCode 的工具和權限流程。登入由 agy 處理，外掛不讀取或保存登入權杖。

> **非官方社群專案**，與 Google、Antigravity 及 OpenCode 團隊無關，亦未獲其認可。請遵守 [Google Antigravity 服務條款](https://antigravity.google/terms/)。第 6 條容許透過 ACP 等支援介面使用未經修改的官方程式，並禁止將其改作外部代理或推理後端的原始模型代理伺服器。

## 安裝與設定

**資料與配額：** 在現有對話切換至 Antigravity 時，先前的提問、其他模型的回答、工具參數和結果，以及最近的附件都可能經 agy 傳給 Google。截短內容不會移除機密資料。如需隔離歷史，請另開空白會話。模型回合、網頁搜尋、摘要及部分背景請求會消耗 Antigravity 配額。

### 1. 準備環境

需要 Node.js 22 或以上、npm、[OpenCode 2](https://opencode.ai/docs/) 和官方 Antigravity CLI。請確保 `node`、`opencode` 和 `agy` 均在 `PATH` 內。以下指令適用於 POSIX shell，路徑以預設設定為例。

```sh
agy login
agy login --status
agy models
```

Linux 驗證環境：Node.js 22.23.2、OpenCode 2.7.0（模擬 agy 工具回合）、agy 1.6.6（登入、模型清單及 ACP 初始化）。其他平台尚未驗證。agy 必須支援 `systemPrompt.append`。

一般使用者毋須另裝 `@opencode/plugin`。從原始碼建置時，`npm ci` 會安裝開發用 SDK。若在其他 TypeScript 專案直接匯入此外掛的型別，請在該專案加入 `@opencode/plugin@^2.5.1` 作為開發依賴。

### 2. 選擇安裝來源

**本機套件（`.tgz`）**：在套件檔所在目錄執行。請按實際版本修改檔名。

```sh
prefix="$HOME/.local/share/opencode-antigravity-acp-bridge"
npm install --prefix "$prefix" --ignore-scripts ./opencode-antigravity-acp-bridge-0.1.0.tgz
plugin="$prefix/node_modules/opencode-antigravity-acp-bridge"
```

**原始碼**：下載或複製此儲存庫後，在根目錄執行：

```sh
npm ci
npm run build
plugin="$PWD"
```

**npm（版本發佈後）**：由 OpenCode 按套件名稱載入。先取出同一版本隨附的代理檔：

```sh
plugin="$(mktemp -d)"
npm pack opencode-antigravity-acp-bridge@0.1.0 --pack-destination "$plugin"
tar -xzf "$plugin/opencode-antigravity-acp-bridge-0.1.0.tgz" -C "$plugin" package/agents
plugin="$plugin/package"
```

### 3. 安裝 agy 代理

在同一個終端機執行。遇到同名檔案時，請先比對或備份自訂內容，再決定是否覆寫。

```sh
mkdir -p "$HOME/.gemini/config/agents"
cp -i "$plugin/agents/opencode-bridge.md" "$plugin/agents/opencode-search.md" "$HOME/.gemini/config/agents/"
```

### 4. 載入外掛

將以下設定合併至 `~/.config/opencode/opencode.jsonc`。已有 `plugins` 時只加入一個項目，保留其他設定。外掛會自動註冊 `antigravity` 供應商。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "/absolute/path/to/opencode-antigravity-acp-bridge" }
  ]
}
```

- **本機套件或原始碼**：將 `package` 值改成 `echo "$plugin"` 顯示的絕對目錄，保留該目錄。可用 `node "$plugin/dist/agy/health.js"` 檢查安裝，毋須發送模型請求。
- **npm**：將該項改成 `{ "package": "opencode-antigravity-acp-bridge@0.1.0" }`。舊名稱 `opencode-antigravity-acp` 在 npm 屬於另一個專案，請勿用它安裝本外掛。
- **升級**：原有 `file:///…` 路徑仍指向同一目錄時毋須修改。切換來源時只替換 `package`，保留 `options`，避免重複載入。外掛 ID、供應商 ID、會話和快取目錄維持不變。

在 OpenCode 執行 `/reload`，從模型選單選擇 **Antigravity (agy)** 下可用的模型。若未列出，請核對 `agy models`、兩個代理檔及外掛路徑。

## 運作方式

- 使用 agy 自己的登入機制。橋接程式完全交由 agy 管理登入權杖。
- 每組 OpenCode 會話和工作目錄對應一個持續保存的 ACP 會話。`agy acp --process-per-session` 會為每個會話啟動獨立的工作程序。
- `opencode-bridge` 自訂代理停用 agy 的內建工具，只保留 `generate_image`。agy 一律會加入 `call_mcp_tool`、`list_resources`、`read_resource` 和 `manage_task`，並沿用自己的系統提示詞。
- `generate_image` 在 agy 內執行，毋須額外授權。agy 會將圖片存放在自己的資料目錄（`~/.gemini/<appDataDir>/brain/<session>/`）。由於 ACP 沒有回報檔案路徑，橋接程式會在推理區塊顯示儲存位置。要將圖片放入專案，模型會透過 OpenCode 的 shell 工具複製檔案，並由 OpenCode 處理寫入權限。agy 模型只會看到 agy 提供的圖片工具，其他供應商仍可使用 OpenCode 的 `generate_image`。agy 的檔案工具維持停用，所有檔案操作都經 OpenCode 的權限檢查。
- OpenCode 透過以標準輸入及輸出（stdio）通訊的 MCP 轉接程式向 agy 提供工具。轉接程式會暫停 agy 的工具呼叫，將它以一般工具呼叫交回 OpenCode。OpenCode 依自己的權限設定執行工具，再將結果傳回 agy。
- 橋接程式只會批准目前回合中，來自指定 `opencode_<session hash>` 伺服器並涉及已登記工具的 ACP 權限請求。這個名稱會寫入系統提示詞，恢復會話時也會沿用，以免令供應商的提示詞快取失效。其餘請求會被拒絕或取消，包括其他伺服器發出的讀取和搜尋請求。每次登記都會產生新的隨機 socket 權杖，透過環境變數傳給轉接程式。橋接程式會核對每次呼叫的權杖，權杖只在執行期間使用。
- 外掛保留 agy 的原生系統提示詞，仿照 OpenCode Claude Agent，在每次 `context`、`compaction` 及 `generate` hook 執行時保存附加指引。角色取自已解析的代理，取代 OpenCode 的首段提示詞。其餘指引依 OpenCode 的來源次序保留 `AGENTS.md`、技能目錄及 MCP 指令等，略過 `core/date` 和 `core/environment`。
- Bridge 是外部外掛，執行時可能已有其他外掛加入額外段落。有有效的 `metadata.experimental.instructions` 時，只取標有指引來源的段落，略過獨立追加的無來源文字（例如 Ponytail 自動規則、模型身份及 worktree 提示）。若原指引文字已被修改，保留修改後的文字；完全沒有有效來源資料時，保留當時首段以後的文字。保存後修改 `event.system` 不會影響該次請求。必要規則請放在 `AGENTS.md` 或代理的 `system`。主動指定技能及呼叫 `skill` 工具仍可載入正文。
- 外掛透過 ACP 的 `_meta.antigravity.systemPrompt.append` 附加其餘指令與 MCP 工具結構描述（否則 agy 會嘗試使用 `read_file` 從磁碟讀取）。啟動時，ACP `initialize` 回應必須包含 `agentCapabilities._meta.antigravity.systemPrompt.append: true`。此功能已在 agy 1.5.30 驗證。

## 原始碼結構

`src/` 的 `index.ts` 和 `plugin.ts` 是套件與外掛入口，`provider.ts` 建立供應商，`search.ts` 處理獨立搜尋會話。

| 目錄 | 職責 |
| --- | --- |
| `src/agy/` | 管理 CLI 程序、JSON-RPC 通訊、ACP 會話、狀態檔及模型清單 |
| `src/language-model/` | 轉換訊息、工具結果、串流事件及用量 |
| `src/context/` | 篩選系統指令、比對對話歷史及建立檢查點 |
| `src/tools/` | 管理 MCP 伺服器、stdio 轉接、權限及工具結構描述 |
| `src/metrics/` | 選用的本機回合統計及百分位報表 |

## 外掛選項

可用選項包括 `providerID`（預設為 `antigravity`）、`name`、`agyPath`、`appDataDir`、`idleMs`、`stateFile`、`nodePath`、`logFile`、`compactAt`（預設為 `400000`，設為 `0` 可關閉）、`cancelGraceMs`（預設為 `10000`）及 `searchModel`（預設為 `gemini-4-neon:low`，設為 `false` 可停用搜尋供應商）。

除錯日誌預設關閉。`logFile` 或 `AGY_BRIDGE_LOG` 只應指向私有目錄內的專用檔案。新檔以 `0600` 建立；若檔案可供群組或其他人存取、是符號連結或寫入失敗，橋接程式會警告一次並停用該日誌。舊日誌可能含搜尋內容、路徑及 CLI 輸出，升級不會清除內容或變更權限。

### 健康檢查、逾時及錯誤

建置後執行 `npm run health`（或 `npm run health -- /path/to/agy`）。依序檢查 Node、CLI 版本、登入狀態、兩個代理檔的名稱、模型清單和 ACP 初始化。使用本機預設設定，不讀取 OpenCode 外掛設定，不建立模型回合；模型清單及登入狀態可能需要連線。

下列外掛 `options` 以毫秒為單位，`0` 停用對應計時器。

| 選項 | 預設 | 適用範圍 |
| --- | ---: | --- |
| `startupTimeoutMs` | 30000 | 主代理 ACP `initialize` |
| `requestTimeoutMs` | 60000 | 每次建立、恢復、設定及關閉會話的控制請求 |
| `streamTimeoutMs` | 300000 | 主回合或壓縮連續沒有 ACP 更新的時間。等候 OpenCode 工具結果（包括授權）期間暫停 |

串流停滯會觸發下文的取消機制。錯誤訊息帶有分類，例如 `CLI_NOT_FOUND`、`CLI_INCOMPATIBLE`、`AUTH_REQUIRED`、`TIMEOUT`、`QUOTA_EXCEEDED`、`RATE_LIMITED`、`SERVICE_OVERLOADED`。速率及配額分類取決於上游錯誤內容，只有收到可解析的 `resetAt` 或 `resetsAt` 日期字串才附加重設時間。橋接程式不自動重送回合。

### 被動效能統計

預設停用。在外掛 `options` 加上 `"metricsFile": "/absolute/path/metrics.jsonl"`，使用已存在、可寫入的私有目錄，與 `logFile` 分開。日常使用後執行：

```sh
npm run metrics -- /absolute/path/metrics.jsonl
```

每個主回合寫入一行 JSON；`generate` 等附帶請求不計入。不另發模型請求，不寫提示詞、工具名稱、參數、回應、憑證或會話 ID。報表列出回合數、保溫比例、錯誤率、輸入與輸出用量、快取命中率、平均耗時、P50 及 P95。記錄只追加，可在外掛停止時自行封存。

`cold` 是尚未啟動程序，`new` 是在已有程序另開會話，`warm` 是沿用會話，`resume` 是恢復會話，`setup` 是尚未完成準備。TTFT 從供應商接到請求量至首個文字片段。工具耗時從 MCP 呼叫到結果交回，再量至下一次文字、推理或工具活動，包含等候操作及授權；不同於固定測試工具的 benchmark。

### 網頁搜尋

外掛也會為 OpenCode 加入網頁搜尋供應商，透過 agy 的 Google `search_web` 工具執行搜尋，類似 OpenCode 的 Claude Agent 整合提供的 Claude Code WebSearch。任何模型都可使用，需在設定中明確選用。

```jsonc
"websearch": { "provider": "antigravity" }
```

每次搜尋都會在專案目錄以外啟動一個用完即關閉的 `agy acp --agent opencode-search`。搜尋代理只啟用 `search_web`，橋接程式的主要代理則只啟用 `generate_image`。搜尋會話的所有權限請求都會被拒絕。由於 agy 的 ACP 串流未提供原始搜尋結果，搜尋模型會根據結果撰寫摘要並附上引用連結。第一筆結果是摘要，其餘是引用連結。Google 搜尋引用的重新導向連結會各發送一次 HTTP 請求，只讀取回應中的目標網址。若解析失敗，則保留原有的重新導向網址。

每次搜尋會使用 `searchModel` 執行一個 agy 回合，並消耗用量配額。測試中每次約使用 7,000 個 token，耗時 20 至 25 秒。搜尋會在 90 秒後，或在 OpenCode 取消工具呼叫時停止。摘要由搜尋模型撰寫，重要資訊應查閱原始來源核實。

### 登入與 `/connect`

在終端機執行一次 `agy login` 即可登入，可用 `agy login --status` 查看登入狀態。與 OpenCode 的 Claude Agent 整合一樣，此外掛也會在 `/connect` 列出 **Antigravity (agy)**，並提供一種 `external` 登入方式，顯示為「Antigravity CLI login (agy login)」。連接時只會記錄此供應商使用 agy 自己的登入機制。agy 將登入憑證存放在系統鑰匙圈，並自行處理憑證的讀取。供應商在連接前後均可使用。

若終端機已登入，OpenCode 卻無法使用 agy，請在**執行 OpenCode 服務的環境**檢查：

- `CLI_NOT_FOUND`：執行 `command -v agy`。若桌面程式的 `PATH` 不同，可在外掛項目加入 `"options": { "agyPath": "/absolute/path/to/agy" }`，填入該執行檔的實際路徑。
- `AUTH_REQUIRED`：用同一個執行檔執行 `agy login --status`。確認服務使用相同的作業系統帳戶，並能存取已解鎖的系統鑰匙圈。遠端主機、容器及 Linux 無桌面環境可能無法共用本機登入，詳見 [agy 登入排錯](https://antigravity.google/docs/cli/troubleshooting/)。

`appDataDir` 用來隔離會話和記憶。排查登入問題時毋須更改這個選項或複製憑證。

### 模型與推理強度

模型清單來自 `agy models`，快取位於 `~/.local/state/opencode-antigravity-acp/models.json`，在背景最多每日更新一次。首次執行前會使用內建清單。外掛按基礎模型整理 agy 模型 ID，並將推理強度對應到 OpenCode 的模型變體。

| OpenCode | agy |
| --- | --- |
| `antigravity/gemini-4-neon#high` | 模型 `gemini-4-neon`，推理強度 `high` |
| `antigravity/gemini-4-hydrogen#xhigh` | `gemini-4-hydrogen`，`xhigh` |
| `antigravity/claude-opus-5-5#medium` | `claude-opus-5-5`，`medium` |
| `antigravity/gemini-pro-orchestrator` | 無模型變體，使用 agy 自己的推理強度 |

可透過 OpenCode 的模型變體選單切換推理強度。若未選擇變體，agy 會沿用目前的強度。舊有的 `model:effort` 格式（例如 `gemini-4-neon:high`）仍然適用。

重新建置後，可在 OpenCode 執行 `/reload`。若要測試真實回合，請按可用模型替換下例的模型 ID：`opencode run --standalone -m antigravity/gemini-4-neon#high "..."`。這會消耗配額。

在 OpenCode 中須透過外掛載入此供應商，才能安裝 `model.request` hook。若只載入 `dist/index.js`，未加標記的請求會被拒絕。

請確保 `node` 可從 `PATH` 找到，以便執行 MCP 轉接程式。

## 與個人 agy 使用環境隔離

`agy acp` 預設帶上 `--app-data-dir antigravity-opencode-bridge`。`appDataDir` 選項的路徑以 `~/.gemini` 為基準，設為 `false` 時會使用 agy 預設的 `antigravity-cli`。橋接程式的對話、產出檔案（`brain/`）、知識和其他 agy 狀態均存放在 `~/.gemini/antigravity-opencode-bridge`。

- OpenCode 會話從橋接程式的資料目錄載入記憶，與個人使用 agy 時的記憶隔離。
- OpenCode 會話產生的記憶也會存放在橋接程式的資料目錄。
- `~/.gemini/antigravity-cli/skills` 下的 CLI 技能會在橋接會話中略過。

兩邊共用 agy 登入，憑證由 agy 存放在系統鑰匙圈。兩邊也會讀取 `~/.gemini/config` 下的全域自訂代理、規則和 MCP 設定。`opencode-bridge` 代理也存放在這個目錄。

agy 目前沒有公開記載的記憶停用設定。`disableMemory` 和 `disableAutoGenerateMemories` 是 agy 執行檔內部的 protobuf 欄位。`settings.json` 不支援這兩個設定鍵，因此橋接程式沒有採用它們。

## 會話生命週期

**跨供應商資料傳送：** 在同一 OpenCode 會話切換至 Antigravity 時，橋接程式會把 agy 未見過的歷史整理成文字檢查點，經 agy 傳給 Google。這可能包括先前的提問、其他模型的回答、工具參數及結果。截短內容不會移除機密資料。若要隔離對話歷史，請另開空白會話。

若狀態檔只有部分映射欄位損壞，橋接程式會略過無效項目，在下次寫入時保留其餘有效映射。

- 外掛需要 `x-opencode-session-id` 和已解析的工作目錄。會話 ID 與目錄合併後的雜湊值會用來查找對應的 agy 會話。對應關係存於 `~/.local/state/opencode-antigravity-acp/sessions.json`，可用 `stateFile` 設定。升級時，若有舊的對應關係，會沿用升級後首個選用模型的對應關係。舊有各模型的對話紀錄會維持獨立。
- 工具或系統提示詞變更時（例如切換代理），外掛會先執行 `session/close`，再以新的 MCP 伺服器和提示詞執行 `session/resume`。工具按名稱排序，因此只有排列次序改變時會沿用現有會話。
- OpenCode 重啟或會話閒置關閉後，外掛會先比對歷史紀錄。若已編輯或撤銷舊訊息而需要重建會話，便會跳過 `session/resume`。
- `idleMs` 預設為 30 分鐘（`1800000`），減少短暫離開後恢復會話的等待時間。每個閒置會話會保留工作程序及記憶體；如需沿用原來的 5 分鐘，可在外掛 `options` 設定 `"idleMs": 300000`。
- 同一對話的回合會依序執行，直到 ACP 提示詞請求完成，等候工具的時間也包括在內。工具結果會用來繼續原來的回合，其他會話可獨立執行。如果 agy 還在等候工具結果時收到新的使用者訊息，代表 OpenCode 已放棄這些呼叫，例如工具步驟失敗。橋接程式會取消舊回合，讓新回合繼續。
- 若選擇模型或推理強度時出錯，回合會在傳送提示詞前停止，下次請求可重試。只有成功完成且未被取消的回應才會推進歷史紀錄的雜湊值。寫入狀態時會先使用私有暫存檔，再以原子方式重新命名。若狀態檔不是有效的 JSON，會移到 `sessions.json.corrupt-<time>`，相關會話會重新開始。兩個 OpenCode 程序若共用同一個狀態檔，可能互相覆寫最新的對應關係，受影響的會話會重新開始。
- agy 會以 `--disable-telemetry` 啟動。使用條款要求啟用遙測的模型可能拒絕透過橋接程式執行，Antigravity 條款點名了 Anthropic Fable 5 / 5.1。
- 當 `experimental.idle` 回報子代理已閒置且沒有背景工作，會提前關閉該 ACP 會話並保留恢復映射。`session.deleted` 則會關閉會話並清除對應的橋接映射，不刪除 agy 保存的原生檔案。
- agy 沒有刪除會話的 ACP 方法，所以外掛不會刪除任何 agy 原生檔案，包括 `generate` 的分支和一次性會話。如需清理 `~/.gemini/<appDataDir>/`，由使用者手動處理；刪除後該會話無法恢復。
- 相同工作目錄及設定的外掛實例會共用 `agy acp`。最後一個外掛實例卸載後，如仍有閒置會話，會保留程序 3 秒供同一 JavaScript 環境的相容外掛接手。重啟整個 OpenCode 服務仍需恢復會話。
- 圖片以 ACP `image` 傳送，文字檔案以內嵌 `resource` 傳送，其他附件以 `blob` 傳送。
- MCP 工具可回傳圖片、內嵌文件及資源連結，亦支援 OpenCode 隨工具結果附加的媒體訊息。橋接程式不下載 URL；實際可讀格式由 agy 及模型決定。工具失敗、拒絕及中止會以 `isError` 回傳。

### 取消回合

中斷回合會傳送 ACP `session/cancel`，並以「Cancelled by user.」回覆 agy 正在等候的所有工具呼叫。如果 agy 在 `cancelGraceMs`（預設 10 秒）後仍未結束回合，橋接程式會向 agy 程序群組先送出 SIGTERM，再送出 SIGKILL。由於其他會話共用該程序，當時正在執行的回合也會以錯誤結束。下一個回合會啟動新程序，並按狀態檔恢復所有會話。

### Token 用量

agy 只在回合結束時回報整個回合的總用量。回合內每次呼叫工具，agy 都會重新讀取整段上下文，因此總用量可以遠超上下文大小。例如一個呼叫 42 次工具的回合，總用量約 2.2M，但 agy 的上下文只有約 130k。

橋接程式參考 OpenCode 的 Claude Agent 供應商，在最後一步回報：

- **沒有呼叫工具（單次模型呼叫）：** 回報整個回合的用量。如果從 `totalTokens` 可確認 agy 的 `inputTokens` 未計入快取用量，橋接程式會補計。
- **有呼叫工具：** 輸入用量改為 agy 在該回合最後回報的上下文佔用量（`usage_update.used`），令 OpenCode 的上下文百分比及自動壓縮按實際佔用量運作。agy 沒有提供最後一次呼叫的快取明細，因此按整個回合的快取比例分配未快取、快取讀取及寫入。若該回合沒有佔用量資料，輸入用量留空。
- **輸出用量：** 一律是整個回合的總和，包含推理。

整個回合的原始計數保留在 `usage.raw`。被動統計（`metricsFile`）及下述日誌記錄的也是整個回合的處理量，所以 OpenCode 顯示的會話 token 總數會比 agy 實際處理的少。

設定 `logFile` 或 `AGY_BRIDGE_LOG` 後，橋接程式會記錄每回合從快取讀取的 token 佔該回合輸入 token 的比例，例如 `cache hit 38.85% (2853/7344 input tokens)`。這個比例只反映該回合的快取使用情況，與配額折扣或上下文佔用量無關。

### 主動壓縮上下文

agy 透過 `usage_update.used` 回報上下文佔用量。觸發門檻取 `compactAt`（預設 400,000）和模型視窗大小（`usage_update.size`）的 80% 之中的較低值。收到有效的新視窗大小時，會更新 OpenCode 模型清單。在此之前（例如外掛剛重新載入），模型清單參考 Claude Agent 供應商，假設視窗為 1,000,000，令 OpenCode 的自動壓縮仍然生效。未取得目標模型的視窗時只用 `compactAt`，不套用其他模型的視窗或回合累計用量。

達到門檻時，下一回合會先執行 agy 的 `/compact`，並在簡短的推理區塊顯示進度，例如「Compacting agy's context: 412k tokens ≥ compactAt 400k… done in 11.8s.」。agy 會保留已掌握的資訊。壓縮後的佔用量要到下一個正常回合才會回報。壓縮只能在回合之間執行。使用 `compactAt: 0` 即可停用。

## 哪些請求會送往 agy

OpenCode 的請求由外掛（`dist/plugin.js`）按類型處理。`primary`（代理回合）、`compaction` 和 `generate` 會送往 agy；`title` 不會。

- `context`、`compaction` 及 `generate` 的系統提示詞和工具錯誤標記用同一套處理。
- `title` 取首則使用者訊息的第一行，最多 60 個字元，不會呼叫 agy。
- `compaction` 在 agy 主會話執行，不提供工具，由 agy 按 OpenCode 的標準摘要提示詞撰寫摘要。主會話帶有完整原生上下文，不受檢查點 96 KB 上限影響。摘要屬於整個 OpenCode 會話，之後切換到其他供應商也會沿用。壓縮後 OpenCode 的歷史以 agy 未收過的摘要開頭，所以下一回合會開新 agy 會話，並補送摘要和最近對話；實測 OpenCode 2.5.1 會把摘要連同最近對話及待處理訊息合成一則使用者訊息。**每次 OpenCode 壓縮會用一次 agy 請求（配額）。**由於工具回合回報的是實際上下文佔用量，OpenCode 一般只在 agy 上下文接近模型視窗時才壓縮，而 `compactAt` 通常更早觸發。
- `generate` 是不屬於對話歷史的附帶請求，例如 OpenCode 內建 `/goal` 每輪的審查，以及 code mode 的 `llm()`。
  - 橋接程式優先以 `session/fork` 從該對話的 agy 主會話分支。分支帶有主會話完整的原生上下文，沿用主會話的系統提示詞，不提供工具。若其他模型答過幾回合，這些回合會先以 `<conversation-checkpoint>` 補送。外掛只在 agy 複製會話期間佔用主會話，分支作答時主會話可繼續下一回合。主會話已閒置關閉時，會直接分支已保存的會話，不用先恢復。
  - 以下情況改用一次性 agy 會話：沒有 `x-opencode-session-id`（code mode 可能如此，會話在系統暫存目錄執行）、沒有主會話、主會話正在執行回合（包括等候工具結果）、歷史已分歧（例如編輯或撤銷，或只帶一則訊息的無狀態請求），或分支失敗。一次性會話使用請求自己的系統提示詞，對話歷史以 `<conversation-checkpoint>` 補送，受 96 KB 上限限制。
  - 兩種做法都不寫入會話映射，回合結束即關閉，也不計入被動統計。主會話不受影響，下一回合不用重建。
  - 分支是否命中提示詞快取未經證實：agy 1.6.1 的實測（約 3.3k tokens 的短會話）中，分支的首個回合沒有快取命中。
  - **每個 `generate` 請求會用一次 agy 請求（配額）。** agy 沒有刪除會話的方法，分支和一次性會話的原生檔案都會留在 agy 資料目錄（`~/.gemini/<appDataDir>/`）。
- `retry` 已停用，以免重新送出可能已執行過工具的回合。
- `model.request` 會為每個請求加上類型標頭 `x-agy-bridge-kind`。

串流與非串流請求都需要 `x-agy-bridge-kind` 為 `primary`、`compaction` 或 `generate`。`primary` 和 `compaction` 另需非空白的 `x-opencode-session-id`，`primary` 還需至少一個函式工具。類型標頭僅用於區分請求類型。

## 對話歷史與模型切換

除了使用者訊息雜湊，橋接程式會在成功回合後保存該次請求所帶歷史的群組指紋，涵蓋已出現在歷史中的助理文字、檔案、工具呼叫及結果，不包括推理。新產生的回應不在這組指紋內，因此橋接程式另存 agy 該次回覆文字的雜湊（去除空白後計算，不含推理及工具結果）。若下一次歷史中該回覆被其他模型的回答取代，會視為歷史分歧並重建 agy 會話。舊映射沒有指紋時先沿用使用者訊息雜湊。

OpenCode 壓縮後，歷史以摘要開頭，不再延續 agy 已收到的訊息，因此一律視為歷史分歧：agy 開新會話，並以檢查點取得摘要和最近對話。升級前保存、未有回覆雜湊的映射只能比對訊息雜湊，下一個成功回合後便會補上。

所有 agy 模型與推理強度都共用同一對話的工作程序和 agy 原生歷史紀錄。切換模型時會使用 `session/set_config_option`，並直接接續現有對話。

若對話中有回合使用了其他供應商，橋接程式會在目前訊息前，以 `<conversation-checkpoint>` 補送 agy 未收到的回合。補送的內容包括使用者和助理的文字、附件名稱、工具參數及結果，推理內容會省略。補送歷史時，最近 4 個使用者附件（例如在其他模型傳送的截圖）會以原本的圖片或文件區塊附在檢查點之後；只限 4 個，以免提示詞過大。每筆最多保留 4,000 個字元。若超出 96 KB 的總容量，會移除較舊的紀錄。agy 會從尾部截斷過大的提示詞，連同最後的使用者訊息一起丟掉：在 agy 1.5.31 實測，96 KB 的提示詞完整保留，192 KB 的在約 191 KB 處被截斷。上限因此定在 96 KB，為使用者訊息預留空間。若使用者自己貼上的內容接近 190 KB，同樣會被 agy 截斷。若使用者編輯或撤銷橋接程式已處理的回合，外掛會用修訂後的歷史紀錄建立 `<conversation-checkpoint>`，並開啟新的 agy 會話。

各工作程序共用已設定的 agy 資料目錄、登入和全域設定。

## 測試

[開發路線圖及驗收範圍](https://github.com/Array417/agy-connection-opencode/blob/master/docs/ROADMAP.md)。以下開發指令均在原始碼根目錄執行。

`npm run test:pack` 會在根目錄建立 `.tgz`，在臨時目錄全新安裝該套件，複製兩個代理檔，再用 OpenCode CLI 和模擬 agy 執行一次 `read`，驗證結果能經 MCP 傳回。安裝相依套件可能需要網絡連線，測試不消耗模型配額。

執行 `make help` 查看捷徑。`make baseline` 會讀取被動統計及執行模擬基準，`make check` 會建置、跑離線測試、模擬基準、OpenCode 提示詞測試及檢查差異。`make prompt` 和 `make check` 需要已安裝 OpenCode CLI。`make live` 和 `make bench-live` 會消耗模型配額。

`make metrics` 預設讀取 `${XDG_STATE_HOME:-$HOME/.local/state}/opencode-antigravity-acp/metrics.jsonl`。若外掛設定的 `metricsFile` 不同，使用 `make baseline METRICS_FILE=/path/to/metrics.jsonl`。此捷徑只讀取統計，不會啟用收集。

### Claude Agent 基準測試

執行 `npm run build` 後，再執行 `npm run benchmark`，即可查看預先記錄的 Claude Haiku 5.5 基準，並執行免用量配額的模擬 ACP 檢查。提示詞及 `result.usage` 的計數取自 OpenCode 的 [text、text-resume 和 tools 測試紀錄](https://github.com/anomalyco/opencode/tree/7f8f9cba1a5c00929079726bc40edfba9a24911e/packages/core/test/plugin/provider/claude-agent/fixtures/recordings)。

`npm run benchmark -- --live` 會以 Gemini 4 Neon Low 和 Claude Sonnet 5.5 Low 各執行四個回合，並消耗訂閱配額。若只想測試其中一個模型，可附上模型 ID，例如 `npm run benchmark -- --live gemini-4-neon:low`。

首三個回合會檢查模型能否準確記住標記，包括在重啟程序後，透過 agy 原生機制恢復會話，在沒有重播歷史紀錄的情況下仍能正確回憶。另一個獨立會話須查出兩個標記、確認內容，並只回覆最後的標記。`paired` 顯示兩次查詢是否在同一步送達 OpenCode，僅供參考，因為 agy 1.5.30 會等前一次 MCP 呼叫完成後再發出下一次。此供應商要求提供工具，因此即使是測試記憶的回合，也會登記兩個測試工具。實測使用的模型、原生提示詞及快取狀態均與紀錄不同。

輸入分為 `fresh`（未從快取讀取且未寫入快取）、`write`（快取寫入）和 `read`（快取讀取）。`hit` 是快取讀取量佔輸入的比例。輸出包含推理用量。`context` 是最近一次回報的上下文佔用量，`ms` 的耗時包含會話設定。結果省略模擬用量數字，紀錄中的數字來自個別樣本。

### 效能基準（Performance Benchmark）

上述 `benchmark` 指令會同時輸出兩張耗時表（毫秒）。預設使用模擬 ACP，只反映本機開銷；`--live` 才包含真實 agy 和模型延遲。每個場景只跑一次，適合定位延遲，不代表平均速度。

| 場景 | 起點狀態 |
| --- | --- |
| Cold Start | 尚未啟動 `agy acp`，首次建立會話 |
| Warm Start | 沿用運行中的程序和同一會話 |
| Session Resume | 停止程序後重新啟動，從狀態檔恢復原會話 |
| Tools | 沿用程序，另開會話執行兩次 `lookup` 和一次 `confirm` |

從供應商收到回合請求開始計時：`readyMs` 量至首次 `doStream` 傳回串流，`ttftMs` 量至首個非空文字片段（不計推理及工具事件），`totalMs` 量至整個回合結束。三者是累計時間，不應相加。`resumeRpcMs` 只量度 `session/resume` 請求，已包含在恢復回合的 `readyMs` 內。

Tool Round Trip 每批一行，從收到該批首個工具呼叫起計。`returnMs` 量至測試工具結果交回橋接層並取得接續串流；`roundTripMs` 量至接續串流首次出現文字、推理或下一個工具呼叫，包含等待模型繼續回應的時間。測試直接呼叫供應商，不包含 OpenCode UI、人工審批或真實檔案操作。

### 其他測試

- `npm run record` 使用模擬 ACP 產生 `test/fixtures/recordings/text.jsonl`。`npm run record -- --live` 才會用真實 Gemini 執行一次固定文字回合，消耗配額並寫入 `live-text.jsonl`。只重建允許的事件欄位，文字以 `sample` 代替，略過推理及原始請求。
- `npm run replay` 以離線程序把上述文字回合重播給供應商，檢查 RPC 次序和最終輸出。`npm test` 包括重播及 `test/roadmap.mjs` 的生命週期、逾時、指紋、媒體、錯誤及統計檢查。

- `npm run test:prompt` 在建置後執行，使用已安裝的 OpenCode CLI 和模擬 agy，在預設代理和自訂代理下比較過濾前後的 `systemPrompt.append`。測試使用合成指令，確認專案規則、自訂角色和 MCP 工具結構描述均有保留。測試期間無需呼叫模型，路徑和 ID 會統一格式。若要用 Gemini 2.5 Flash 和 3.5 Flash 計算相同提示詞的 token 數，請在 Python 環境安裝 `google-genai[local-tokenizer-transformers]`，再執行 `TOKENIZER_PYTHON=/path/to/python npm run test:prompt`。較精簡的 `google-genai[local-tokenizer]` 不含 Transformers，只支援 2.5 Flash。Tokenizer 檔案會在首次使用時下載。這些數字僅供比較提示詞長度，無法反映 Gemini 4 的實際用量、配額節省或回答品質。
- `node test/live-switch.mjs` 會依序使用 Gemini Neon → Claude Sonnet → Gemini Neon 執行三個真實回合，確認模型在未重播歷史紀錄時仍能記住兩個隨機代碼。此測試會消耗配額。
- `npm test` 使用模擬環境，毋須安裝 agy 或消耗配額。
  - `test/unit.mjs` 測試歷史紀錄處理、請求拒絕及模型清單。
  - `test/fake.mjs` 透過 `test/fixtures/fake-agy.mjs`（模擬 `agy acp` 的 ACP 伺服器和 MCP 用戶端）測試供應商，涵蓋工具呼叫和結果回傳、系統提示詞、推理強度、重啟後恢復會話、隔離、socket 驗證、歷史紀錄分歧、切換代理、主動壓縮、取消後強制停止、關閉程序和網頁搜尋。
- `npm run test:live` 使用真實的 agy 並消耗少量配額。`smoke.mjs` 測試一次工具呼叫和結果回傳，`features.mjs` 測試設定變更、重啟、閒置後恢復、圖片、補送歷史紀錄、編輯歷史紀錄及 `read_file` 的停用狀態，`live-compact.mjs` 則測試透過 ACP 執行 agy 的 `/compact`。
