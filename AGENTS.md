# Antigravity Bridge 開發指引

## 每次優化前：先量度，再改程式

凡涉及效能、資源、可靠性、快取、提示詞或 token 用量的優化，修改前必須在 repo 根目錄依序執行並閱讀結果：

1. `git status -sb`、`git log -3 --oneline`：確認基準版本及現有改動。保留使用者的工作。
2. `make help`、`make health`：確認可用指令、agy 版本、登入及 ACP 相容性。缺少本機 CLI 時記錄限制，繼續可做的離線檢查。
3. `make baseline`：必須查看被動監控報表和本地模擬基準。若外掛 `options.metricsFile` 使用自訂路徑，改用 `make baseline METRICS_FILE="/實際路徑/metrics.jsonl"`。設定及欄位定義見 [README.md](README.md#被動效能統計)。
4. 記下樣本數、目標指標、目前數值及預期改善方向，再追蹤相關呼叫路徑。延遲看 TTFT、總耗時及 P50/P95；會話看 warm 比例及 resume RPC；工具分開看 return 和 round trip；用量看 token 和 cache hit。每次同時檢查錯誤率。

**缺少數據時**：若報表不存在、為空、無法讀取或樣本不足，明確說明缺口。可用 Fake ACP 或重播重現問題，標明結果屬模擬。不要將 `bridge.log` 當作統計檔，不要自動修改使用者設定、清空紀錄或執行付費測試來補樣本。

## 實作與驗收

- 依 [README.md](README.md#原始碼結構) 找到對應模組。保留官方 agy 登入、原生 ACP 回合、MCP 權限檢查、會話隔離及取消流程。不可自動重送可能已執行工具的回合。
- 針對改動補上可離線重現的回歸測試。執行 `make check`，核對測試和基準結果；若缺少 OpenCode CLI，至少執行 `make test bench`、`git diff --check`，說明未驗證項目。
- 再執行 `make metrics`（自訂路徑沿用同一 `METRICS_FILE`）。只比較相同負載、相同指標且可區分版本的樣本。報表是全檔累計；未載入新版或未有新樣本時，不可當成改善證據。
- 回報基準版本、瓶頸、改動、前後數值、樣本數及未驗證風險。分開列出實際使用與模擬結果，只分享彙總數據。

## 配額與提交

- 只有使用者明確要求才執行 `make live`、`make bench-live`、`npm run record -- --live` 或其他真實模型請求。
- 使用者要求提交時，按目的分開 commit。逐項暫存，檢查 `git diff --cached --stat` 和 `git diff --cached --check`。不提交私人日誌、會話映射、憑證或未去敏的錄製檔。只有使用者要求才 push，完成後以 `git status -sb` 確認同步。
