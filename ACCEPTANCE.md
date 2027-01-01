# 文字朗讀器（中英文 PWA）— 驗收標準

> 對應規格：[DESIGN.md](./DESIGN.md)（歷史規格，地位見其檔頭 S10 註記）  
> 適用範圍：本機完整開發與驗證（Local Dev），涵蓋 AC-01 ～ AC-20（S10 更正標頭範圍）。
>
> **文件地位（S10 同步，2027-01-01）**：本檔為歷次驗收紀錄，**不是現行驗收權威**。
> 現行能力驗收以 `docs/CAPABILITY-EVIDENCE.md`（C-01…C-171 證據分類）為準，
> 發布 smoke test 清單與已知殘餘風險見 `docs/RELEASE-NOTES.md`，部署見 `docs/DEPLOYMENT.md`。
> 最後同步基準：commit `551bc6a`（S9）＋ S10 清理分支；內文舊版號/舊角色集等
> 演進敘述未逐字同步、不得引用為現況，數字以程式碼為準。

---

## AC-01：Monorepo 骨架與可移植核心
- **結構**：採 npm workspaces（`shared`、`server`、`web`），前後端共用 `@reader/shared`（`shared/types.ts`）資料模型，欄位單一名稱、無別名或重複欄位。
- **指令通過**：在專案根目錄執行以下指令均 exit code `0`、無 TypeScript 編譯或型別錯誤：
  - `npm.cmd run typecheck`
  - `npm.cmd run build`
  - `npm.cmd test`
- **本機開發啟動**：`npm.cmd run dev` 可啟動後端（預設 `http://localhost:8787`，`GET /api/health` 回傳 `200 { "ok": true }`）與前端 Vite（預設 `http://localhost:5173`，`/api` 代理至 `http://localhost:8787`）。
- **後端可移植性**：`server/src/app.ts`（含 auth / quota / gcp-tts / gemini / fetch-url 核心邏輯）僅使用 Hono 與 Web Standard API（`fetch`、`crypto.subtle`、`TextEncoder`、`URL`），**不得 import Node 專有模組**（如 `node:fs`、`node:http`、`node:path`、`@google-cloud/*`）；Node 專有部分僅限 `server/src/index.ts` 與本機檔案 `QuotaStore` 實作。

## AC-02：通行碼門禁與 SSRF 防護
- **通行碼 fail-fast**：未設定環境變數 `APP_PASSCODE`（或為空字串／純空白）時，後端啟動必須立即拋錯並以非零結束碼退出，不得無密碼暴露 `/api/*`。
- **常數時間驗證**：除 `GET /api/health` 外，所有 `/api/*` 端點皆檢查 HTTP Header `X-App-Passcode`；比對使用常數時間比較（防時序攻擊）。缺漏或錯誤時回傳 `401` 與 `{ "error": { "code": "UNAUTHORIZED", "message": "..." } }`。
- **`POST /api/fetch-url` SSRF 防護**：
  - 僅允許 `http:` 與 `https:` 協定；`file:`、`ftp:`、`data:`、`javascript:` 等皆回傳 `400/403 URL_BLOCKED`。
  - 阻擋 `localhost`、`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`0.0.0.0/8`、`::1`、`fc00::/7`、`fe80::/10`、`::ffff:127.0.0.1` 等內網與雲端 metadata 位址（如 `169.254.169.254`、`metadata.google.internal`），回傳 `URL_BLOCKED`。
  - 轉址（3xx）最多跟隨 **5 次**，每次轉址前**重新驗證**目標 URL；超過上限回傳 `URL_FETCH_FAILED` 或 `URL_BLOCKED`。
  - 單次抓取逾時上限 **10 秒**。
  - 回應體積上限 **5 MB**（超限中斷串流並拒絕）。
  - 僅接受 `text/html`、`application/xhtml+xml`、`text/plain` 內容類型。

## AC-03：三語音等級獨立月度硬鎖（Zero-Billing）
- **獨立硬上限（免費額度 90%）**：
  - `wavenet`：`3,600,000` 字元 / 月（官方免費額度 `4,000,000`）
  - `neural2`：`900,000` 字元 / 月（官方免費額度 `1,000,000`）
  - `chirp3_hd`：`900,000` 字元 / 月（官方免費額度 `1,000,000`）
  - 可由環境變數 `TTS_LIMIT_WAVENET`、`TTS_LIMIT_NEURAL2`、`TTS_LIMIT_CHIRP3_HD` 覆寫（例如測試時調低為 `10`）。
- **台北時間月份鍵**：`QuotaStatus.monthKey` 依 `Asia/Taipei` 時區格式化為 `YYYY-MM`（跨月自動歸零獨立計算）。
- **併發安全與原子更新**：`QuotaStore.consumeOrReject` 在同一時間多筆並發請求下，累計字元數絕不突破硬上限；本機檔案寫入採原子替換（先寫暫存檔再 rename），避免中斷毀損。
- **超額阻擋**：當「本月已用 + 本次請求字元數（含 SSML 標籤）」> `hardLimitChars` 時，直接回傳 `429` 與 `{ "error": { "code": "QUOTA_EXCEEDED", "message": "..." } }`，且**上游 GCP TTS API 呼叫次數為 0**。
- **扣額透明**：`POST /api/tts` 成功回應須含 `X-TTS-Chars-Charged` 與 `X-TTS-Tier-Remaining` Header；`GET /api/quota` 回傳完整 `QuotaStatus`。

## AC-04：瀏覽器端多格式匯入
- **本地解析零上傳**：匯入 `txt`、`md`、`docx`、`epub`、`pdf` 與直接貼上文字時，**不得**向後端發送檔案上傳請求（Network 僅允許 `/api/fetch-url`、`/api/tts`、`/api/ai-clean`、`/api/voices`、`/api/quota`、`/api/auth/verify`）。
- **編碼支援**：`txt` 支援 UTF-8 與 Big5（UTF-8 解碼失敗時自動以 `TextDecoder('big5')` 重試）。
- **格式支援**：
  - `md`：`# / ## / ###` 轉 `h1 / h2 / h3`，`>` 轉 `quote`，去除連結網址／圖片標記，處理程式碼區塊。
  - `docx`：透過 `mammoth` 保留 `h1–h3`、`blockquote`、`p` 語意結構。
  - `epub`：透過 `jszip` 依 `META-INF/container.xml` → OPF `spine` 順序解析 XHTML 章節與標題。
  - `pdf`：透過 `pdfjs-dist` 逐頁解析（詳見 AC-05）。
  - 直接貼上：依空行分段並偵測簡易標題行。
- **友善錯誤提示**：
  - 上傳舊版 `.doc` 檔立即提示另存為 `.docx` 後再匯入。
  - 上傳受 DRM 加密的 `.epub`（如 `encryption.xml` 標示內容加密）立即提示不支援 DRM 電子書。
  - `txt` / 貼上超過 `500,000` 字元時給予分檔建議提示。

## AC-05：PDF 智慧解析與中文直／橫排還原
- **掃描圖片型 PDF 阻擋**：去除空白後，若全書有效字元總數 **< 30** 或平均每頁有效字元數 **< 15**，立即阻擋匯入並顯示不支援 OCR 的友善提示。
- **直／橫排自動辨認**：結合旋轉矩陣、相鄰位移向量（`|dy| > |dx| * 1.4` vs `|dx| > |dy| * 1.4`）與軸向群聚度驗證（直排票數 ≥ 60% 且 `colRun >= rowRun * 1.2`）判定每頁方向；全書混排時標記 `mixed`。
- **直排順序還原**：依 X 座標分欄，欄序**右至左（降冪）**、欄內**上至下（PDF Y 降冪）**，且閱讀介面**統一以橫排顯示**。
- **橫排雙欄還原與連字號修復**：偵測貫穿頁高 ≥ 50%、寬度 ≥ `2.2 * medianFontSize` 之空白溝；雙欄時跨欄頁頂標題維持最前，先左欄由上至下、再右欄由上至下。英文行尾 `[a-zA-Z]-` 接下行首 `[a-z]` 時移除連字號接合（例如 `infor-` + `mation` → `information`）。
- **跨頁重複頁首／頁尾與頁碼除噪**：正規化數字為 `{N}` 後，在 **≥ 3 頁且 ≥ 40% 頁面**重複出現之頁頂／頁底 10% 文字，及獨立頁碼樣式（如 `- 12 -`、`12 / 120`、`第 12 頁`、頁頂/頁底純數字），標記 `role: 'noise'`、`skipped: true`。
- **標題偵測**：依有效內文字級眾數 `bodySize` 偵測短區塊（≤ 60 字、無句末句號）：`>= 1.45×` → `h1`、`>= 1.2×` → `h2`、`>= 1.08×` 且粗體或符合章節樣式 → `h3`。

## AC-06：公開網頁與 Google Docs 匯入
- **公開網頁去噪**：透過後端 `POST /api/fetch-url` 取得 HTML，前端以 `@mozilla/readability` 抽取正文，濾除 `<nav>`、`<footer>`、`<aside>` 與廣告容器，保留 `h1–h3`、`blockquote`、`p`。
- **SPA 空殼提示**：若抽取後有效文字長度 **< 120 字元**，提示網頁可能需登入或動態載入，建議手動複製內文貼上。
- **Google Docs 分享連結**：將 `/document/d/{id}` 轉為 `https://docs.google.com/document/d/{id}/export?format=html` 匯入並保留標題層級；遇 HTTP 401/403 或轉址至 Google 登入頁時，回傳清楚的公開檢視權限提示（「請將分享權限設為『知道連結的任何人可檢視』後重試」）。

## AC-07：Gemini Decision 2 統合 AI 智慧整理（自動類別判定＋手動區塊分類）
- **單一統合開關（`aiAssistEnabled`，預設開啟）**：
  - 開啟時：匯入會先呼叫 `POST /api/ai-classify`（前 1–2 頁摘要，PDF 可附首頁縮圖）判定互斥類別（`prose` / `academic` / `sheet_music` / `slides` / `bible_outline`），再套用「通用規則＋該類別專屬規則」；若設定同時勾選「每一頁獨立判定類別」（`perPageClassify`），匯入 PDF 時改為呼叫 `POST /api/ai-classify-pages`（每批最多 40 頁）逐頁判定並套用各頁專屬規則（禁止跨類別合併區塊）。離線／未設金鑰／429 時自動降級為 `prose` 不阻斷匯入；閱讀頁並提供手動「AI 智慧整理」鈕。當文件判定為或包含 `bible_outline` 頁面時，閱讀頁額外顯示「閱讀時略過引用經文」勾選框（打勾於朗讀時省略經文綱目頁的出處串、未打勾照唸；縮排附經文維持正文且行首經節照唸）。
  - 關閉時：匯入與閱讀皆不呼叫 AI，僅套用通用規則（`prose`），不得誤殺一般文章內文（例如單字 `G` / `Em` 或中文字間空白）。
- **嚴格不改寫原文**：後端呼叫 **Gemini Decisions API**（`POST /v1beta/decisions`，模型 `gemini-decision-2`，0 output tokens），以共享 `input` + 每區塊 `type: "choice"` 問題（`h1 / h2 / h3 / body / quote / noise`）取得分類結果，不生成文字；套用後所有 `TextBlock.text` 與整理前 **100% 一字不差**，僅更新 `role` 與 `skipped`（`noise` 自動設 `skipped: true`）。
- **省 Token 分批**：每段僅傳 `id`、`currentRole`、`preview`（≤ 160 字元）與 `charCount`，長文件每批最多 80 個區塊。
- **一鍵還原**：保留每個區塊的 `ruleRole`，提供「還原規則判斷」按鈕可完整回復 AI 整理前的角色與跳過狀態。
- **限速錯誤映射**：上游 Gemini 回傳 HTTP 429 時，後端映射為 `429 RATE_LIMITED`，前端顯示友善重試／手動跳過提示。

## AC-08：中英分句、混讀與 SSML 抑揚頓挫
- **分句規則**：
  - 中文於 `。！？；…` 斷句，閉合引號 `」』”’` 與句末標點黏著不斷開。
  - 英文於 `. ! ? ;` 斷句，保護常見縮寫（`Mr.`、`Mrs.`、`Dr.`、`e.g.`、`i.e.`、`etc.`、`vs.`、`U.S.`）與小數點（如 `3.14`）。
  - 單句長度超過上限（中文 **220 字**、英文 **450 字**）時於最近逗號、分號或空白處再切分，確保任何單句送往 Cloud TTS 均低於 **5,000 bytes**。
- **語系判斷與混讀模式**：
  - 全文去除標點與數字後，CJK 佔比 ≥ 20% 判為 `zh`，否則 `en`。
  - `auto_per_sentence`：CJK = 0 且拉丁字母 ≥ 3 → `en`，含 CJK（含中英夾雜短句）→ `zh`。
  - `document_primary`：全篇統一使用 `primaryLang` 對應聲線。
- **精簡 SSML**：
  - 所有文本必先完成 XML 跳脫（`& < > " '`）。
  - 依 `BlockRole` 套用停頓與語速音調：`h1`（400ms / 92% / -1st / 650ms）、`h2/h3`（280ms / 95% / -0.5st / 450ms）、`quote`（220ms / 94% / 350ms）、`body` 一般句（無額外標籤）、`body` 段落末句（320ms 尾停頓）。
  - `Chirp 3: HD` 相容保護：不送出不支援的 `pitch` 半音屬性，僅保留 `<break>` 與 `rate`。
  - 支援 `ssmlEnabled` 開關：關閉時改以 `inputType: "text"` 送出純文字。

## AC-09：播放器引擎、快取、閱讀體驗與 RWD
- **隨聽隨轉與取消舊請求**：僅合成當前播放句與後方 `prefetchCount`（2 或 3）句，絕不在匯入時預轉整篇；快速跳句或切換文章時透過 `AbortController` 取消進行中的舊請求。
- **IndexedDB 快取（LRU 200MB）**：快取鍵含 `voiceName`、`ssmlEnabled` 與實際朗讀內容；重聽已快取句與調整倍速時 **API 請求數為 0**；總容量超過 `cacheLimitBytes`（預設 `209,715,200` bytes）時依 `lastAccessedAt` 由舊至新淘汰音訊 Blob（保留文章文字與進度）。
- **互動與導覽**：
  - 逐句高亮並自動捲動至視野中上區；使用者手動捲動後暫停自動捲動並顯示「回到目前朗讀處」浮動按鈕。
  - 點擊任意非跳過句子立即從該句開播。
  - 章節目錄抽屜列出非跳過 `h1/h2/h3`，點擊可跳轉並捲動。
  - 即時倍速切換支援 `0.75x / 1.0x / 1.25x / 1.5x / 1.75x / 2.0x`。
  - 睡眠定時器支援關閉、`15 / 30 / 45 / 60` 分鐘與「本章結束」。
  - `navigator.mediaSession` 註冊文章標題、來源格式與播放／暫停／上一句／下一句控制。
- **主題與 RWD**：
  - 護眼米白（`--bg-page: #FAF6EE`）與深色夜間（`--bg-page: #1A1816`）可一鍵切換並持久化。
  - `375px` 寬度手機視窗下無水平捲軸／水平溢出（`document.documentElement.scrollWidth <= window.innerWidth`）。
- **離線與 PWA**：包含中文名稱「文字朗讀器」Web App Manifest（`theme_color: #3F6A58`、`background_color: #FAF6EE`）與 App Shell Service Worker 快取。

## AC-10：測試與實跑驗證
- **後端測試（`node:test`）**：涵蓋通行碼 fail-fast／常數時間比對、SSRF 各類阻擋與轉址重驗、`QuotaStore` 三語音等級獨立硬鎖／台北時間月份鍵／併發原子性／超額 0 上游呼叫、`/api/ai-clean` Decisions API（`v1beta/decisions`、`gemini-decision-2`、`choice` 問題）429 映射與答案驗證、`/api/tts` `Chirp 3: HD` SSML 相容處理。
- **前端測試（`vitest`）**：涵蓋 `txt`（UTF-8/Big5）、`md`、`docx`、`epub` 解析、分句／語系／SSML 組裝、Readability 去噪與 SPA 空殼偵測，以及**程式化生成真實 PDF bytes** 測試：中文直排右至左還原、橫排雙欄左→右與連字號修復、跨頁頁首頁尾與頁碼除噪、字級標題偵測、純圖片掃描 PDF 阻擋。
- **全專案檢查與瀏覽器實跑**：`npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test` 全部通過；並啟動本機前後端進行瀏覽器實跑驗證（桌面與 `375px` 手機視窗），確認無 console error 與水平溢出。

## AC-11：黃金測試集與 CI 閘門（P0）
- **公開／私有隔離**：`corpus/private/` 須在 `.gitignore` 中，`git status -uall --short` 與 `git ls-files corpus/private` 均為 0 筆；`corpus/public/` 僅含合成或公有領域案例（至少 5 案，涵蓋全 5 類別）。
- **自動略過與雙層驗證**：`web/test/corpus/run.test.ts` 缺省 `corpus/private/` 時明確印出略過訊息且不失敗；逐案驗證 `case.json` 硬斷言（`category`、`features`、`roles`、`noise`、`spoken`、`mustNotSpeak`、`skipBibleCitations`）與 `baseline.json` 軟基準（`blockCount`、`roleCounts`、`sentenceCount`、`totalBillableChars`、每句 `cacheKeyInput` SHA-256）。
- **確定性與 CI**：支援 `UPDATE_CORPUS_BASELINE=1` 更新基準且連續重跑一致；`.github/workflows/deploy-pages.yml` 於 build 前執行 `npm run typecheck && npm test`。

## AC-12：朗讀稿層與設定遷移（P1）
- **行為等價**：`web/src/core/speech/` 重構後，全黃金測試集每句 `cacheKeyInput` SHA-256 與 P0 基準逐位元組相同（確保既有 IndexedDB `audioCache` 不失效）。
- **型別化 SSML**：`ssml-builder.ts` 依語音等級能力表剝除不支援屬性（如 `chirp3_hd` 去 `pitch`），全角色輸出皆通過 `DOMParser` well-formed XML 檢查。
- **設定遷移與 UI**：`migrateSettings()` 自動將舊版 `skipBibleCitations: true` 遷移至 `readingOptions['bible.skipCitations'] = true`；閱讀頁依 `getApplicableReadingOptions(doc)` 動態產生選項，並提供「朗讀稿」diff 檢視（含 `SPAN_TYPE_LABELS` 原因、字元消耗預估與超額警示）及純文字 `.txt` 匯出。

## AC-13：特徵層與防誤判（P2）
- **66 卷章數上限**：`BIBLE_BOOK_MAX_CHAPTERS` 攔截越界章數（如 `羅99:1`、`太35:1`、`羅二十1`），且維持 `大約 10:30`、`最多 1:2` 等既有防誤判測試全過。
- **跨類別特徵偵測**：`detectDocumentFeatures()` 確定性偵測 9 項 `FeatureId`；一般文章（`prose`）內含合法聖經出處（如 `彼前三18`）時自動偵測 `bible_refs` 並展開為 `彼得前書三章18節`，不含特徵之文件維持零漂移。
- **HTML / DOCX 區塊角色**：HTML `PRE` 輸出 `code`（預設跳過，不再靜默消失）、HTML `<table>` 輸出保留欄名關聯的 `table`、HTML 與 DOCX 註腳輸出 `footnote`（預設跳過），且 `selectBlocksForAiClean` 不送出已跳過的 `code`/`footnote`。

## AC-14：來源保留、覆寫重跑、信心佇列與範本指紋（P3–P4）
- **IndexedDB v2 與原始檔管理**：`reader-db` 升級至 v2（`sources`、`templates`、`lexicon`），`deleteDocument` 同步刪除對應 `sources`；設定頁提供 `saveSourceLocally` 開關、儲存用量與「刪除全部原始檔（保留文字）」。
- **覆寫與重新分析**：編輯區塊記錄 `anchor` 覆寫（含舊版無 `anchor` 文件首次編輯固定基準錨點）；`reanalyzeDocument()` 有原檔時完整重跑階段 ①～⑤（`mode: 'full'`），無原檔降級 `mode: 'rules_only'` 並提示；保留單層 `previousSnapshot` 供還原，未能確定轉移的文字編輯列入 `unmatchedOverrides` 不靜默丟棄。
- **信心與待確認佇列**：保留 `/api/ai-clean` 的 `confidence` 與 `'none'` 旗標，偵測 `low_confidence`、`heading_too_long` 與經文綱目 `outline_sequence_break`；閱讀頁分類徽章顯示來源與信心，並提供「待確認 N 處」導覽與「確認沒問題」動作（設 `roleSource: 'user'` 並寫入覆寫）。
- **範本指紋與自適應升級**：同一簽章同類別連續兩次無人修正自動轉為 `confirmed: true`，命中時跳過 AI 分類並標示「範本沿用」；使用者手動改判分類立即停用該範本，絕不覆蓋手動決定；設定頁支援範本檢視、單筆刪除與清空；未開 `perPageClassify` 時低信心（`< 0.72`）多頁 PDF 自動升級呼叫 `classifyPages`。

## AC-15：文字正規化與發音詞典（P5）
- **P0b 實測修正與防誤判**：涵蓋聖經全名冒號章節、千分位逗號與 `NT$`、`v2.1.0` 版本號、耗時、比分、評分斜線、序數羅馬數字、`2000年`、台灣單位、台灣市話／手機、代碼逐位讀、獨立大寫序號 `參`→`三`；且 `參加`/`參考`/`2026/01/05`/`10:30`/`I am` 均不誤改。
- **詞典合併與純文字安全降級**：內建 4 筆同音詞條（`使徒行傳`、`帖撒羅尼迦`、`為人`、`重達`），支援使用者覆寫及 `replace` / `phoneme` / `sub`（`ssmlEnabled: false` 時 `phoneme` 安全略過、`replace` 照常生效）；變更詞典時中止預載並僅重合成受影響句。
- **UI 與零額外字元成本**：閱讀頁「朗讀稿」檢視顯示具體規則原因（`edit.reason`）並提供行內「修正發音」表單；設定頁提供「發音詞典管理」（新增／刪除／清空自訂詞條、唯讀檢視內建詞條）；全黃金測試集計費字元增量為 **+0 字元**。

## AC-16：細緻區塊角色、角色政策與朗讀模式（P6）
- **型別與管線版本**：`CURRENT_PIPELINE_VERSION = 3`；`BlockRole` 新增 `verse` / `caption` / `sidenote` / `meta` / `toc`（共 14 角色）；`AiCleanRole` 維持既有 6 角色；`UserSettings.dialogueVoiceName` 預設 `''` 並支援 `migrateSettings` 遷移與 `SettingsDrawer` 選擇／清理。
- **確定性偵測與 AI 節約**：`isDefaultSkippedRole()` 涵蓋 `noise | code | footnote | toc | meta`；`selectBlocksForAiClean` 略過已確認跳過區塊與 `verse`/`toc`/`meta`。
- **動態選項與單一真相來源**：
  - `reading.preset` 支援 `full` / `focused` / `skim`（僅標題）/ `verses_only`（僅經文；於不適用文件自動退回 `full`，不鎖死非經文文件）。
  - 6 項 `role.*`（`verse` / `caption` / `footnote` / `code` / `sidenote` / `meta`）動態顯示；`announce` 僅於 `-s0` 以 `zhVoiceName` 唸中文提示。
  - `isBlockIncludedByPolicy()` 確保非預設跳過角色手動 `skipped: true`（編輯模式「跳過此段」設 `roleSource: 'user'`）絕不被角色政策覆蓋。
  - 預設 `DEFAULT_PROSODY_BY_ROLE.verse` 採輕量 `{ blockEndBreak: '320ms' }`（對既有經文綱目計費字元增量 **+0**），僅選 `soft` 時套用 `rate="90%"` 與前後停頓。
- **SSML 與 UI 同步**：14 角色 × 3 語音等級皆通過 `DOMParser` well-formed 檢查且不對 `chirp3_hd` 送出 `pitch`；閱讀頁、切檔、設定變更、AI 整理、還原規則、重新分析後句子清單均即時同步。

## AC-17：內建結構真值與跨格式序列驗證（P7）
- **PDF 內建結構**：`getOutline()` 書籤樹鎖定 `h1`–`h3`（不受 60 字上限降級且不覆寫 `verse`/`noise`/`toc`）；`getStructTree()` 輔助標記 `H1`–`H6`/`Caption`/`Note`/`TOC`/`Artifact`（跳過 `bible_outline` 防雜訊）；直排還原過濾注音／著重號小字（`fontSize <= medianFontSize * 0.58`）。
- **DOCX / HTML / EPUB**：DOCX 支援 `Caption`/`TOC` 樣式與 `docProps/core.xml` 作者／日期 `meta`（`skipped: true`）；HTML 支援 `<figcaption>` → `caption`、`<nav role="doc-toc">`/`.toc`/`#toc` → `toc`、短 `<aside>`（`<= 200` 字且無 `<nav>`/`<form>`）→ `sidenote`、Readability `byline` → `meta`；EPUB 支援 EPUB3 `nav` 與 EPUB2 `toc.ncx` 標題升格與目錄頁標記。
- **序列驗證與短清單保護**：非 `bible_outline` 檢查 `第N章`/`Chapter N`/`N.`/`N.M` 標題跳號並標記 `outline_sequence_break`；冒號引導段後的連續短中文序號 `h2`（`<= 40` 字）自動降回 `body`。

## AC-18：類別專屬韻律與閱讀稿提升（P8）
- **歌譜（`sheet_music`）**：保留逐行節奏與跨和弦續接；朗讀稿層行首 `（一）`→`第一節，`，`（副）`/`副歌：`→`副歌，`（原文不變）；`sheet.repeatChorus` 預設 `false`，開啟後於各節後複製附加副歌句子（獨立 ID）；`body` 段末優先輸出 `blockEndBreak: '550ms'` 避免雙重 `<break>`。
- **簡報（`slides`）**：相鄰動畫漸進重複頁自動去重僅保留最完整頁；`body` 條列停頓 `280ms`；`slides.announcePage` 預設 `false`，開啟時換頁首句加 `第N頁。` 與 `500ms` 停頓。
- **小說／散文（`prose` + `dialogue`）**：裝飾分隔線（`***`/`---` 等）於前段末句標記 `sceneBreakAfter: true` 並輸出 `900ms` 停頓；`prose.dialogueProsody` 預設 `true`，引號對白套用 `{ beforeBreak: '160ms', afterBreak: '160ms', rate: '103%' }`（無 `pitch`，Chirp 3 相容）；設定 `dialogueVoiceName` 時自動切換聲線並推斷語系與等級。
- **經文綱目（`bible_outline`）**：`bible.headingStyle` 預設 `'original'`（保留原樣並於序號後插入 `<break time="220ms"/>`），切換 `'spoken_level'` 時展開為 `第一大點，`／`第二中點，`／`第N小點，`；行首 `讀經：` 於朗讀稿層轉為 `本篇讀經：`（畫面原文不變）。
- **合法性與測試**：全部 P8 SSML 均通過 `validateSsmlWellFormed`，並涵蓋對應單元測試與黃金測試集驗證。

## AC-19：閱讀／編輯職責分離、選項去重與 AI 信心合併
- **AI 信心合併規則**：
  - AI 與規則判定一致時不標記任何旗標（不再單獨觸發 `low_confidence`）。
  - AI 與規則不一致且 `confidence >= LOW_CONFIDENCE_THRESHOLD` 時，以 AI 為準且不標記待確認，保留 `ruleRole` 供還原。
  - AI 與規則不一致且 `confidence < LOW_CONFIDENCE_THRESHOLD` 時，維持規則判斷並標記 `ai_rule_disagree`。
  - AI 回覆 `none` 時維持規則判斷並標記 `none_answer`。
- **確認狀態保留**：按下「確認沒問題」設 `roleSource: 'user'` 並寫入 anchor 覆寫後，無論有原檔或無原檔（含切換分類）重新分析皆維持已確認狀態，不再跳回待確認佇列。
- **閱讀頁與編輯頁分離**：
  - 閱讀頁工具列僅顯示唯讀分類徽章、「朗讀範圍」與 `<fieldset>` 包裹的類別專屬控制群組，**完全不顯示待確認、AI 整理與還原按鈕**。
  - 「僅讀經文」已移除；「附經文」（`role.verse`）與「行內出處」（`bible.skipCitations`，僅限括號內出處）職責正交；「速覽（僅標題）」模式下停用經文控制項並顯示原因提示。
  - 編輯模式集中放置分類選單、手動重跑 AI 整理／還原規則／上一版與待確認導覽；設定開啟 AI 時，每份文件首次載入閱讀頁即自動執行一次 AI 智慧整理（含還原後與失敗防重試）。
- **Sticky 待確認提示框**：採 `position: sticky` 固定於頂部操作列下方、具 AI 判斷／結構異常分類篩選與分色徽章、預覽限 2 行且點擊即跳至區塊，按下「確認沒問題」或修改焦點區塊角色／跳過狀態跳至下一筆時自動捲動對齊目標區塊，並透過 `ResizeObserver` 更新 `--review-bar-h` 確保跳轉後區塊不被遮蓋；具備 `aria-live="polite"` 狀態播報。
- **設定抽屜分層、雙語第二聲線與獨立管理彈窗**：
  - 常用區保留外觀與排版、語音聲線（中文／中文第二聲線、英文／英文第二聲線、中英混讀模式）、AI 智慧整理（含逐頁分類）與本月免費額度。
  - 「進階設定」預設收合，內含「朗讀文字處理」（含 `ssmlEnabled` 與四項文字處理開關）、「各角色朗讀」、「播放預載」與「本機儲存與管理」（合併本機保存原始檔開關與用量、加入「自動建立範本指紋」開關 `templateFingerprintEnabled`，並由獨立 Modal 彈窗管理範本指紋與發音詞典）。
  - `migrateSettings` 升至 `settingsVersion = 2`，將舊版 `verses_only` 轉為 `full`、舊 `dialogueVoiceName` 依語系遷至 `zhDialogueVoiceName`/`enDialogueVoiceName`，並一次性把四項文字處理預設重設為 `true`（v2 後保留使用者手動關閉）。

## AC-20：統一標題／編號辨認與層次確認引擎（M1–M4）
- **角色簡化與無限層級**：`CURRENT_PIPELINE_VERSION = 4`；`BlockRole` 以 `heading`（無序號標題）與 `numbered`（有序號／項目符號）取代 `h1`/`h2`/`h3`，層級獨立存於 `level` / `ruleLevel` / `levelSource` / `levelConfidence` 與結構化 `numbering`（`BlockNumberingMeta`）；舊版 IndexedDB 文件經 `migrateDocumentRoles` 冪等遷移。
- **跨全格式無 AI 結構引擎**：`web/src/core/structure/{numbering,hierarchy}.ts` 統一處理 TXT / MD / HTML / EPUB / DOCX / PDF / Paste：原生清單優先、手打 7 道檢核（含 `bible_outline` 逗點切割與句尾破折號聖經出處豁免、全形字母 `ａ/ｂ/ｃ`、無空白 `2.`/`a.` 辨識與 `leadingGapRatio` 防誤判 `一切點`）、15 欄樣式指紋分群、多證據 DAG 去環拓樸分層與先驗／視覺回退。
- **AI 兩階段整理**：`/api/ai-clean` 角色更新為 `heading | numbered | body | quote | noise | none`；新增 `POST /api/ai-hierarchy`（`heading` 全量打包、`numbered > 80` 採方案一群組充分抽樣 5–8 筆／組且信心加權多數決回填，低信心或平票保留 `ruleLevel`）；`restoreRuleRoles` 同步還原 `ruleLevel`。
- **目錄、速覽與編輯 UI**：章節目錄（`TocDrawer`）、章節睡眠計時與速覽模式（`reading.preset = 'skim'`）共用 `isNavigableHeading` 排除無序項目符號（`isBullet: true`）；編輯模式提供 `標題`／`編號` 與 `L1`–`L6` 選單並寫入 `overrides.level`；閱讀頁無序項目符號以段落樣式渲染而非 `<h1..h6>`。
- **後端部署提醒**：本變更更新 `server/`（新增 `/api/ai-hierarchy` 與更新 `/api/ai-clean` 角色定義），`git push` 後需手動重新部署後端服務。
