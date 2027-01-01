# 部署手冊（S9 後端補強，S10 定稿）

> S10 定稿註記（2027-01-01）：S10 為前端清理＋文件同步，**未改 server/ 與 shared/contract**，
> 契約版本維持 v2；S10 發布不需重新部署 Worker、不需新 migration。
> 發布前 smoke test 全流程清單見 `docs/RELEASE-NOTES.md`。

前端：GitHub Pages（push `main` 自動，typecheck＋test 閘門）。
後端：Cloudflare Workers＋D1（`server/`）。**前後端屬契約變更時必須同批發布**，
順序見下「發布順序」。

## 環境變數與機密

| 名稱 | 位置 | 說明 |
|---|---|---|
| `APP_PASSCODE` | secret | 通行碼；未設定/空白拒絕啟動 |
| `GCP_SA_KEY_JSON` | secret | GCP Service Account JSON 全文（Worker）；本機可用 `GCP_SA_KEY_PATH` 指檔案 |
| `GEMINI_API_KEY` | secret | Gemini API key |
| `ALLOWED_ORIGIN` | wrangler `[vars]` | 前端來源（Pages 網域），逗號分隔多個 |
| `GEMINI_MODEL` | vars | 必須為 Decisions API 模型（如 `gemini-decision-2`） |
| `GEMINI_VISION_MODEL` / `GEMINI_VISION_FALLBACK_MODEL` | vars | PUA 視覺辨識主力/備援模型 |
| `TTS_LIMIT_WAVENET` / `TTS_LIMIT_NEURAL2` / `TTS_LIMIT_CHIRP3_HD` | vars | 每月硬上限字元；**只能調低**，超過免費額度 90% 硬上限（3.6M/900K/900K）會被程式夾限並警告 |

本機開發：複製 `.env.example` 為 `.env` 填入（`.env` 已 gitignore），根目錄 `npm run dev`
同時啟動後端（`http://localhost:8787`）與前端 Vite（`http://localhost:5173`，`/api` 代理至後端）。
Worker 機密：`cd server && npx wrangler secret put APP_PASSCODE`（逐一），切勿寫入 `wrangler.toml` 或版控。

前端建置變數（GitHub Pages workflow 注入，非機密）：

| 名稱 | 來源 | 說明 |
|---|---|---|
| `VITE_BASE_PATH` | workflow 以 repo 名自動帶入 | Pages 子路徑 base；本機開發不需設定 |
| `VITE_API_BASE_URL` | repo Settings → Variables（`vars.VITE_API_BASE_URL`） | Worker API 網址；未設定時前端以同源相對路徑呼叫 `/api`（本機代理情境） |

`server/wrangler.toml` 內的 `database_id`、`ALLOWED_ORIGIN` 與模型/上限 vars 為部署設定
（非機密）；換帳戶/換網域時須同步修改，機密永遠只走 `wrangler secret put`。

## D1 資料庫

```bash
cd server
npx wrangler d1 create text-reader-quota          # 首次；把 database_id 填回 wrangler.toml
npx wrangler d1 migrations apply text-reader-quota --remote
```

Migration：`0001_quota.sql`（TTS/AI 配額）、`0002_auth_throttle_anomalies.sql`
（S9 通行碼節流計數＋配額異常記錄）。**先套 migration 再部署 Worker**；
若順序顛倒，節流會 fail-open（只進 log、通行碼仍把關）、配額查詢異常欄位回空，
不會中斷服務，但補強不生效。

## 發布順序（契約變更，如 S9）

1. 套用 D1 migration（若有）。
2. 部署後端 Worker，驗證 `GET /api/health` 回 `contractVersion` 與新版一致。
3. 再合併/發布前端（Pages 自動）。前端帶 `X-Contract-Version` header，
   版本不符僅顯示提示不硬擋，部署窗口短暫不一致可容忍，但不應長期錯版。
4. Smoke test：依 `docs/RELEASE-NOTES.md` 全流程清單逐項勾選（health → 解鎖 → 五類匯入 → AI 整理 → 朗讀 → 離線 → 匯出匯入）。

回退：Worker 可用 `wrangler rollback`；前端 revert 該 commit 重新部署 Pages。
錯誤格式自 S9 起全端點統一 `{error:{code,message}}`（含 401/404），舊前端
遇到新錯誤碼（如 `TIER_MISMATCH`）會退回通用錯誤訊息，不會崩潰。

## Worker CI 部署（D-03，需手動啟用一次）

GitHub App 無 workflows 寫入權限，workflow 檔案先備於
`docs/ci/deploy-worker.yml`。啟用步驟（repo 管理者手動）：

1. 將 `docs/ci/deploy-worker.yml` 複製到 `.github/workflows/deploy-worker.yml` 並 commit。
2. 在 GitHub repo Settings → Secrets and variables → Actions 新增：
   - `CLOUDFLARE_API_TOKEN`：Cloudflare API token，權限最小化——
     Account 層級 `Workers Scripts: Edit`＋`D1: Edit`，僅限本帳戶。
   - `CLOUDFLARE_ACCOUNT_ID`：Cloudflare account id。
3. 之後 push `main` 且 `server/`、`shared/` 有變更時自動：typecheck/test →
   D1 migrations apply → `wrangler deploy`。亦可手動 workflow_dispatch。

注意：Pages 與 Worker 兩個 workflow 在 push `main` 時平行觸發，順序不保證；
契約變更發布仍建議依上「發布順序」先手動 workflow_dispatch 部署後端、
驗證 health 後再合併前端變更。

## 零帳單與安全檢查清單

- [ ] GCP 專案設預算警示（Billing → Budgets，金額 0 或極低，警示寄信）。
      程式硬鎖以免費額度 90% 為界，但免費額度以帳單帳戶合併計算，
      同帳戶其他專案用量程式無法保證，靠預算警示兜底。
- [ ] Service Account IAM 最小化：不給 Editor/Owner；僅供 Cloud TTS 呼叫。
- [ ] OAuth scope 目前為 `cloud-platform`（過寬，架構書 §12.3 已知風險）：
      窄化前先查證 GCP Cloud TTS 支援的最小 scope，未查證前維持並標風險。
- [ ] 通行碼失敗節流：同來源 IP 10 分鐘內失敗 10 次鎖至窗口結束（429）；
      小圈子共用通行碼模型不變（D-02），每人一組列後續。
- [ ] SSRF：Worker 版無 DNS 預解析（DoH 不做，D-03），DNS rebinding 防護
      弱於本機版，屬明示殘餘風險；hostname/literal IP/轉址逐跳重驗已共用。
- [ ] `/api/health` 維持淺層（免通行碼，不洩漏內部狀態），明示維持非疏漏。
- [ ] AI 不設每日硬上限（D-01）：免費層 Vision 每日 20 次/模型，
      靠上游 429 降級（分類改純文字、PUA 延後＋冷卻）。
