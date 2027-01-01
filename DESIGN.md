# 文字朗讀器（中英文 PWA）— 完整系統規格書

> **文件地位（S10 同步，2027-01-01）**：本檔為演進中的歷史規格（Milestone 1–4、P0–P8），
> **不是現行架構的權威來源**。現行架構以《text-reader-CH-EN-架構書-v2.md》為準，
> 契約與數字以程式碼為準（`shared/contract.ts`、`shared/types.ts`），
> 部署以 `docs/DEPLOYMENT.md` 為準，發布檢查與已知落差銷案見 `docs/RELEASE-NOTES.md`，
> 能力證據見 `docs/CAPABILITY-EVIDENCE.md`。
> 最後同步基準：commit `551bc6a`（S9）＋ S10 清理分支；S10 僅修正下列可查證的事實落差
> （端點表、preview 長度、環境變數名、章節編號、樣式方案、AI 觸發時機），
> 內文其餘歷史敘述（舊版號、舊角色集、verses_only 等演進紀錄）**未逐字同步、不得引用為現況**。

> 版本：v1.4.0（已完成 Milestone 1–4、架構演進 P0–P8 與介面／AI 信心整併）  
> 狀態：P0–P8 與介面整併完成  
> 語言：繁體中文（產品支援繁/簡中文與英文）

---

## 1. 專案總覽與範圍界定

### 1.1 產品目標
打造一款跨裝置（手機與電腦瀏覽器通用）的**個人／小圈子中英文文字朗讀 Web App / PWA**，提供護眼書卷極簡閱讀體驗、多格式智慧解析（含中文直排 PDF 順序還原）、自動去噪與標題辨識，以及具抑揚頓挫的高品質神經網路語音合成，同時**嚴格鎖死於免費額度之內（零額外帳單）**。

### 1.2 核心特性
1. **多格式匯入**：支援 `txt`、`md`、`pdf`（可選取文字型）、`docx`、`epub`、直接貼上文字、公開檢視的 Google Docs 分享連結與公開網頁連結。
2. **中文直／橫排解析自動辨認**：於 PDF 解析層自動判定直排（右至左、上至下）或橫排並還原正確閱讀順序；閱讀介面統一採橫排顯示以利手機單手滑動與中英混排。
3. **自動去噪與手動／AI 整理**：預設以規則引擎快速去除導覽列、頁首頁尾、頁碼、長網址與裝飾符號，保留手動編輯與跳過區塊；有需要時可手動點擊「AI 智慧整理」呼叫免費版 Gemini 僅做區塊分類決策（不改寫原文）。
4. **標題辨識與抑揚頓挫（SSML）**：自動產生章節目錄並依區塊角色（主標題、副標題、引言、正文）產生精簡 SSML，調整前後停頓、語速與音調層次。
5. **嚴格免費額度控管**：純用 GCP Cloud TTS 免費額度（WaveNet / Neural2 / Chirp 3: HD 獨立計數並硬鎖 90% 上限）＋ Google AI Studio 免費版 Gemini API；先以 **Local Dev** 本機完整運行驗證，部署平台後續決定。

### 1.3 明確非目標（Non-Goals）
本版（MVP）**明確不做**以下項目，避免過度工程與額度失控：
- **不做掃描圖片型 PDF OCR**（偵測為純圖片無文字層時提示不支援）。
- **不做 Google OAuth 登入或 Google Drive 檔案選擇器**（Google Docs 僅支援「知道連結的任何人可檢視」分享連結）。
- **不做閱讀介面直書排版切換**（直排僅於解析層還原順序，閱讀畫面固定橫排）。
- **不做整篇／整本書 MP3 批次合成與下載匯出**（防止一次性燒光月度免費額度）。
- **不做雲端帳號系統與多裝置同步**（書庫、進度與音訊快取全存各自瀏覽器 IndexedDB）。
- **不依賴非官方 TTS 介面**（如 Edge-TTS），統一走官方 GCP Cloud TTS REST API。

---

## 2. 系統架構與技術棧

### 2.1 系統架構圖

```mermaid
flowchart TD
    subgraph Client["前端 PWA（React + Vite + TypeScript）"]
        UI["護眼書卷 UI（解鎖 / 書架 / 閱讀 / 目錄 / 設定）"]
        Parser["本地檔案解析器（txt / md / pdf / docx / epub）"]
        Rules["規則除噪 + 標題偵測 + 分句器"]
        SSML["中英混讀偵測 + SSML 組裝器"]
        Player["播放器引擎（隨聽隨轉 + 預載 2~3 句 + Media Session）"]
        IDB["IndexedDB（書庫 / 進度 / 音訊快取 LRU 200MB）"]
    end

    subgraph Server["後端 API（Hono + TypeScript，可移植）"]
        Auth["通行碼驗證（X-App-Passcode）"]
        FetchURL["網頁 / Google Docs 代理（SSRF 防護 + 大小/逾時限制）"]
        Quota["QuotaStore 配額閘門（月硬鎖 90%）"]
        TTSProxy["GCP TTS REST 代理（Web Crypto JWT）"]
        AIProxy["Gemini 分類代理（嚴格 JSON Schema）"]
    end

    subgraph External["外部免費額度服務"]
        GCP["GCP Cloud TTS API（WaveNet / Neural2 / Chirp 3: HD）"]
        Gemini["Google AI Studio Gemini API（免費層）"]
        Web["公開網頁 / Google Docs HTML 匯出"]
    end

    UI --> Parser
    Parser --> Rules
    Rules --> IDB
    UI --> Player
    Player --> IDB
    Player --> SSML
    SSML -->|"POST /api/tts"| Auth
    UI -->|"POST /api/fetch-url"| Auth
    UI -->|"POST /api/ai-clean（手動觸發）"| Auth
    Auth --> FetchURL
    Auth --> Quota
    Auth --> AIProxy
    FetchURL --> Web
    Quota --> TTSProxy
    TTSProxy --> GCP
    AIProxy --> Gemini
```

### 2.2 技術棧選型
| 層級 | 選型 | 選用理由 |
| --- | --- | --- |
| 前端框架 | `React 19` + `Vite` + `TypeScript` | 生態成熟、開發快速、靜態輸出可放任意託管 |
| PWA | `vite-plugin-pwa`（App Shell 快取） | 支援安裝到手機主畫面、離線閱讀已快取文章 |
| 樣式系統 | CSS Variables + 單一全域 `web/src/styles/theme.css`（S10 更正：未採 CSS Modules/Tailwind） | 易於維護米白紙質感／深色雙主題與閱讀排版 |
| 本地解析 | `pdfjs-dist`、`mammoth`（docx）、`jszip`（epub）、`@mozilla/readability`（網頁 HTML 正文抽取） | 檔案完全在瀏覽器端解析，後端零記憶體與上傳流量成本 |
| 本機儲存 | `IndexedDB`（搭配輕量封裝如 `idb`） | 支援儲存大體積音訊 Blob、文章結構與閱讀進度 |
| 後端框架 | `Hono` + `TypeScript` | 極輕量且跨執行環境：本機用 `@hono/node-server`，未來可原封不動部署至 Cloudflare Workers 或 Cloud Run |
| GCP TTS 呼叫 | Web Crypto API 簽發 Service Account JWT → `fetch` 呼叫 REST API | 避免依賴 Node 專屬的 `@google-cloud/text-to-speech` gRPC SDK，保持後端可移植至 Workers |
| 配額儲存 | `QuotaStore` 介面（本機：JSON 檔原子寫入 / SQLite；未來部署：Cloudflare D1） | 解耦儲存層，確保月度字元計數在重啟與部署後不遺失 |

---

## 3. 核心資料模型（TypeScript 介面契約）

前後端共用 `shared/types.ts`，欄位單一名稱、無別名或重複欄位。

```ts
export type SourceFormat =
  | 'txt'
  | 'md'
  | 'pdf'
  | 'docx'
  | 'epub'
  | 'gdoc'
  | 'url'
  | 'paste';

export type LayoutDirection = 'horizontal' | 'vertical' | 'mixed';

export type BlockRole = 'h1' | 'h2' | 'h3' | 'body' | 'quote' | 'noise';

export type VoiceTier = 'wavenet' | 'neural2' | 'chirp3_hd';

export type SentenceLang = 'zh' | 'en';

export type MixedLangMode = 'auto_per_sentence' | 'document_primary';

export type ThemeMode = 'paper' | 'dark';

export interface TextBlock {
  id: string;
  order: number;
  role: BlockRole;
  /** 規則引擎原始判定的角色，供 AI 整理後一鍵還原 */
  ruleRole: BlockRole;
  text: string;
  /** 來源頁碼（PDF / EPUB 有值） */
  pageNumber?: number;
  /** true 表示朗讀時跳過（noise 預設為 true，使用者可手動切換） */
  skipped: boolean;
}

export interface SentenceItem {
  id: string;
  blockId: string;
  index: number;
  text: string;
  lang: SentenceLang;
  role: BlockRole;
  /** 若為段落最後一句則為 true，供 SSML 加上段落停頓 */
  isBlockEnd: boolean;
  /** 依文字長度估算的朗讀秒數（供剩餘時間顯示） */
  estimatedSeconds: number;
}

export interface DocumentRecord {
  id: string;
  title: string;
  sourceFormat: SourceFormat;
  sourceRef?: string;
  detectedLayout: LayoutDirection;
  primaryLang: SentenceLang;
  blocks: TextBlock[];
  sentences: SentenceItem[];
  /** 上次朗讀到的句子索引（從 0 開始） */
  lastSentenceIndex: number;
  totalEstimatedSeconds: number;
  /** 是否曾套用過 Gemini AI 智慧整理 */
  aiCleaned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AudioCacheEntry {
  /** sha256(voiceName + '|' + ssmlEnabled + '|' + speakingContent) */
  key: string;
  documentId: string;
  sentenceId: string;
  voiceName: string;
  mimeType: string;
  blob: Blob;
  byteLength: number;
  createdAt: number;
  lastAccessedAt: number;
}

export interface UserSettings {
  theme: ThemeMode;
  fontSizePx: number;
  lineHeight: number;
  defaultTier: VoiceTier;
  zhVoiceName: string;
  enVoiceName: string;
  mixedLangMode: MixedLangMode;
  ssmlEnabled: boolean;
  /** 前端即時播放倍速（0.75 ~ 2.0，不重耗 TTS 額度） */
  playbackRate: number;
  prefetchCount: number;
  cacheLimitBytes: number;
}

export interface TierQuotaUsage {
  tier: VoiceTier;
  usedChars: number;
  /** 硬上限（免費額度的 90%） */
  hardLimitChars: number;
  /** GCP 官方免費額度（僅供顯示對照） */
  freeTierChars: number;
}

export interface QuotaStatus {
  /** 台北時間月份鍵，如 "2026-12" */
  monthKey: string;
  tiers: Record<VoiceTier, TierQuotaUsage>;
  aiRequestsToday: number;
}

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'INVALID_INPUT'
  | 'URL_BLOCKED'
  | 'URL_FETCH_FAILED'
  | 'UPSTREAM_ERROR'
  | 'CONFIG_MISSING';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
}
```

### 3.1 預設設定值
- `theme`: `'paper'`
- `fontSizePx`: `18`（範圍 `14–28`）
- `lineHeight`: `1.85`（範圍 `1.4–2.4`）
- `defaultTier`: `'wavenet'`
- `zhVoiceName`: `'cmn-TW-Wavenet-A'`
- `enVoiceName`: `'en-US-Wavenet-D'`
- `mixedLangMode`: `'auto_per_sentence'`
- `ssmlEnabled`: `true`
- `playbackRate`: `1.0`
- `prefetchCount`: `2`（允許調整 `2` 或 `3`）
- `cacheLimitBytes`: `209715200`（200 MB）

### 3.2 架構演進資料模型擴充（P0–P4，`shared/types.ts`）
- **管線版本**：匯出 `CURRENT_PIPELINE_VERSION = 2`，用於書架頁偵測舊版文件並提示重新分析。
- **角色與特徵**：`BlockRole` 擴充 `'code' | 'table' | 'footnote'`（先由確定性規則產生，預設跳過 `noise` / `code` / `footnote`）；新增 `FeatureId`（`'bible_refs' | 'footnotes' | 'code' | 'tables' | 'numeric_dense' | 'latin_dense' | 'dialogue' | 'lyrics_like' | 'math'`）。
- **區塊溯源與品質旗標（`TextBlock`）**：新增 `anchor?`（`${pageNumber}|${normalizedFirst24}|${occurrence}`）、`roleSource?`（`'rule' | 'ai' | 'user'`）、`roleConfidence?`、`flags?`（`low_confidence`、`ai_rule_disagree`、`none_answer`、`outline_sequence_break`、`heading_too_long`）。
- **文件層分析與覆寫（`DocumentRecord`）**：新增 `features?`、`categorySource?`、`categoryConfidence?`、`pageCategoryConfidences?`、`sourceId?`、`fingerprintSignature?`、`analysis?`（`{ pipelineVersion, categorySource, categoryConfidence?, templateId? }`）、`overrides?: BlockOverride[]`、`unmatchedOverrides?: UnmatchedOverride[]`、`previousSnapshot?`。
- **設定遷移（`UserSettings`）**：新增 `readingOptions: Record<string, boolean | string>`（預設 `{ 'bible.skipCitations': false, 'bible.expandRefs': true }`，`migrateSettings()` 自動遷移舊版 `skipBibleCitations`）與 `saveSourceLocally: boolean`（預設 `true`）。
- **IndexedDB v2 新增儲存表（`web/src/db/storage.ts`）**：保留既有 `documents`、`audioCache`、`settings`，新增 `sources`（`SourceBlobRecord`，含 `by-documentId` 索引、SHA-256 與 `byteLength`）、`templates`（`TemplateFingerprintRecord`，含 `confirmed` / `lastModifiedByUser?`）與 `lexicon`（`LexiconEntry`，預留供 P5）。`deleteDocument` 同步清除對應 `sources` 紀錄，並支援 `requestPersistentStorage()`。

---

## 4. 多格式匯入與解析管線

### 4.1 統一匯入原則
- 本機檔案（`txt / md / pdf / docx / epub`）與直接貼上文字**一律在瀏覽器端解析**，不經過後端上傳。
- 外部連結（Google Docs、一般網頁）由後端 `POST /api/fetch-url` 取得 HTML，前端再以 `@mozilla/readability` 與 DOM 規則解析。
- 所有解析器最終統一產出 `TextBlock[]`，再交給規則除噪器、語系偵測器與分句器產生 `DocumentRecord`。

### 4.2 各格式處理規格

| 格式 | 解析方式 | 特殊情況與錯誤提示 |
| --- | --- | --- |
| `txt` / 直接貼上 | 偵測 UTF-8（失敗則嘗試 Big5 `TextDecoder('big5')`）；空行分段、辨識簡單標題行（如 `第X章`、`一、`） | 超過 500,000 字元時提示建議分檔匯入 |
| `md` | 輕量 Markdown 解析（`# / ## / ###` → `h1 / h2 / h3`、`>` → `quote`、去除連結網址與圖片標記、跳過純程式碼區塊或提示） | — |
| `docx` | `mammoth.convertToHtml` 轉語意 HTML，保留 `<h1>–<h3>`、`<blockquote>`、`<p>` | 若上傳舊版 `.doc`，立即提示「請先另存為 `.docx` 後再匯入」 |
| `epub` | `jszip` 解壓，依 `META-INF/container.xml` → OPF `spine` 順序讀取各章節 XHTML，保留標題層級並標記章節界線 | 遇 DRM 加密檔提示「不支援受 DRM 保護的電子書」 |
| `pdf` | `pdfjs-dist` 逐頁提取 `textContent.items`（含座標 `transform`、字級 `height`、`hasEOL`），執行 §4.3 演算法 | 偵測為掃描版圖片 PDF（§4.3.1）時立即阻擋並提示不支援 |
| `gdoc` | 擷取網址中的 `documentId`（`/document/d/{id}`），轉為 `https://docs.google.com/document/d/{id}/export?format=html`，透過後端抓取並解析 HTML 標題層級 | 若回傳 HTTP 401/403 或轉址至 Google 登入頁，提示「請將分享權限設為『知道連結的任何人可檢視』後重試」 |
| `url` | 後端抓取公開 HTML（含 SSRF 防護），回傳至前端以 `@mozilla/readability` 抽取正文，保留 `h1–h3`、`blockquote`、`p` | 若為 SPA 空殼（抽得文字 < 120 字元）或遇登入牆／反爬蟲頁，提示「此網頁需登入或動態載入，建議手動複製內文貼上」 |

### 4.3 PDF 中文直排／橫排自動辨認演算法規格

#### 4.3.1 掃描版 PDF 偵測
- 逐頁統計去除空白後的有效字元數。
- 若**全書有效字元總數 < 30** 或 **平均每頁有效字元數 < 15**，判定為掃描圖片型 PDF，停止匯入並顯示友善提示：「此 PDF 疑似為掃描圖片檔（無內嵌文字層），目前不支援 OCR，請改用可選取文字的 PDF 或其他格式。」

#### 4.3.2 直排／橫排自動判定（逐頁判定 + 全書彙總）
對每頁相鄰且屬於同一個連續文字流的 glyph items（排除孤立數字、頁碼與邊界裝飾）：
1. **旋轉矩陣檢查**：檢視 `transform = [a, b, c, d, tx, ty]`；若 `|b|`、` |c|` 顯著大於 `|a|`、` |d|`（接近 ±90°），計入直排權重。
2. **相鄰位移向量分析**：比較相鄰字元的位移 `(|dx|, |dy|)`：
   - `|dy| > |dx| * 1.4` → 投「直排」一票。
   - `|dx| > |dy| * 1.4` → 投「橫排」一票。
3. **軸向群聚度驗證（防零碎排版誤判）**：
   - 依字元中位數尺寸 `fontSize` 做座標分桶：計算依 X 座標分桶後的平均每欄字元數（`colRun`）與依 Y 座標分桶後的平均每行字元數（`rowRun`）。
   - 當直排票數占比 ≥ 60% **且** `colRun >= rowRun * 1.2`，判定該頁為 `vertical`；否則判定為 `horizontal`。
4. **全書方向彙總**：若所有頁均同方向則標記 `vertical` 或 `horizontal`；若同時存在兩種頁面則標記 `mixed`（各頁仍依自己判定的方向還原閱讀順序）。

#### 4.3.3 直排文字順序還原（右至左、上至下）
1. 依 X 座標（容差 `0.6 * medianFontSize`）將 glyph 分組成**欄（Column）**。
2. **欄序排序**：依欄位 X 座標由**右至左（降冪）**排列。
3. **欄內字序排序**：每欄內依 Y 座標由**上至下（PDF 座標系為降冪）**排列。
4. 偵測欄間距大於 `1.8 * medianLineGap` 時插入段落邊界。

#### 4.3.4 橫排文字順序還原（單欄／雙欄）
1. 以 Y 座標（容差 `0.45 * medianFontSize`）初分行，檢查是否存在貫穿頁面高度 ≥ 50% 的明顯垂直空白溝（寬度 ≥ `2.2 * medianFontSize`）。
2. 若判定為雙欄：將頁面分為左欄、右欄（跨欄的頁頂標題維持在最前），**先讀左欄由上至下，再讀右欄由上至下**。
3. 單欄則直接由上至下、每行內由左至右排序。

#### 4.3.5 跨頁重複頁首／頁尾與頁碼偵測
- 取每頁最頂端 10% 與最底端 10% 的行文字，將純數字正規化為 `{N}`。
- 若正規化後的文字在 **≥ 3 頁（且 ≥ 40% 頁面）**重複出現，標記該區塊 `role: 'noise'`, `skipped: true`。
- 符合獨立頁碼樣式（如 `- 12 -`、`12 / 120`、`第 12 頁`、純數字行且位於頁頂/頁底）者，同樣標記 `noise`、`skipped: true`。

#### 4.3.6 智慧斷行合併與英文連字號修復
- **英文行尾連字號**：行尾為 `[a-zA-Z]-` 且下一行首為 `[a-z]` 時，移除 `-` 直接接合（`infor-` + `mation` → `information`）。
- **硬斷行合併**：當上一行未以句末標點（`。！？…!?.;:`）結尾、且行長接近本欄眾數行長（≥ 75%）、且下一行字級與位置屬同一段落時，合併為同一段落；中文字間不加空白，英文字間補單一空白。

#### 4.3.7 標題層級偵測（規則引擎）
- 統計全書有效內文字元的**字級眾數 `bodySize`**。
- 符合下列條件的短區塊（單行或 ≤ 60 字、無句末句號）提升為標題：
  - `fontSize >= bodySize * 1.45` → `h1`
  - `fontSize >= bodySize * 1.2` → `h2`
  - `fontSize >= bodySize * 1.08` 且粗體或符合章節樣式（`^第.{1,5}[章節回部篇]`、`^\d+(\.\d+)*\s+`、`^[一二三四五六七八九十]+、`）→ `h3`

---

## 5. 通用規則 ＋ 互斥類別專屬規則 ＋ Gemini AI 智慧整理

### 5.1 規則分層架構（`web/src/core/rule-registry.ts`）
規則拆分為**通用規則（`common`）**與**互斥類別專屬規則（`DocCategory`）**，避免不同文件類型彼此誤傷：
- `prose`（預設／一般文章）：僅套用通用規則（裝飾線、長網址與註腳清理、頁首頁尾／頁碼除噪、智慧斷行合併）。
- `academic`（雙欄論文）：雙欄空白溝切分、行尾連字號修復、濾除獨立 DOI / arXiv / 收稿日期 / 通訊作者資訊。
- `sheet_music`（歌譜／歌詞）：停用雙欄切分、濾除和弦／調號／簡譜行、壓縮中文字間對齊空白、跨和弦接回斷詞、段首標記 `（一）（副）(二)` 分段。
- `slides`（簡報講義）：停用雙欄切分、保留短條列行不硬合併、移除行首孤立項目符號、逐頁字級標題、允許問句標題、表格左欄垂直置中標籤歸位。
- `bible_outline`（經文綱目）：停用雙欄切分、封面主標獨立成行、階層大/中/小/次小點（`壹/一/1/a`）與縮排附經文獨立分塊、版權行除噪、中文 `h1` 優先為書名；開啟 AI 整理且判定為 `bible_outline` 時，閱讀頁提供「閱讀時略過引用經文」勾選框（僅於朗讀時省略破折號出處串與括號出處，畫面保留原文且附經文節號照唸）。

**擴充方式**：新增類別或規則時，僅需在 `shared/types.ts` 的 `DOC_CATEGORIES` 與 `web/src/core/rule-registry.ts` 的 `PDF_LAYOUT_POLICIES`／`BLOCK_RULES` 各補一筆，後端 Decisions API 會自動同步新選項。

### 5.2 預設通用規則除噪（零成本）
1. **網頁正文抽取**：`@mozilla/readability` 濾除 `<nav>`、`<footer>`、`<aside>`、廣告容器與重複推薦欄。
2. **長網址過濾**：將長度 > 30 字元的裸網址（`https://...`）自朗讀文字清理為可跳過雜訊或省略標記（保留原區塊可檢視）。
3. **裝飾分隔線**：純由 `= - * _ ~ ─ ━ • ·` 構成的分隔行直接標記為 `noise`（`skipped: true`）。
4. **註腳編號**：句中上標式 `[1]`、`[註1]` 等標記於送往 TTS 前可濾除（閱讀介面保留原樣或淡化顯示）。
5. **手動編修與跳過模式**：閱讀頁提供「編輯／跳過」切換，使用者可點擊任意區塊一鍵切換 `skipped`、修改文字內容或調整角色（`h1 / h2 / h3 / body / quote / noise`）。

### 5.3 「AI 智慧整理」觸發（Google AI Studio 免費版）
- **觸發時機（S10 更正）**：`aiAssistEnabled` 預設開啟；匯入時自動分類、首次開啟文件後背景漸進整理（只整理讀到的區段，省額度），亦可手動觸發。舊敘述「一律手動」已不符現況。
- **金鑰策略**：使用 **Google AI Studio 免費版 API Key**（不綁 GCP 帳單帳戶，超額只會回傳 HTTP 429 限速，絕不扣款）。
- **嚴禁改寫原文**：後端 Prompt 要求模型**僅輸出區塊編號與角色分類**，前端依回傳的 `id -> role` 更新 `TextBlock.role` 與 `skipped`（`noise` 自動設 `skipped: true`），**文字內容 100% 保留原文不變**。
- **節省 Token 策略**：
  - 單次送出僅傳 `{ id, currentRole, preview }`（每段截斷前 50 字元 `MAX_PREVIEW_CHARS` + 總字數；S10 更正舊值 160）。
  - 長文件依每批最多 80 個區塊分段送出。
  - 呼叫 **Gemini Decisions API**（`POST https://generativelanguage.googleapis.com/v1beta/decisions`，預設模型 `gemini-decision-2`，**0 output tokens**）：將區塊列表組成共享 `input`，對每個區塊發起 `type: "choice"` 分類問題（選項 `h1 / h2 / h3 / body / quote / noise`），單次前向傳播回傳各區塊的 `choice` 與 `confidence`，完全不生成文字。
- **一鍵還原與錯誤處理**：
  - 保留每個區塊的 `ruleRole`，提供「還原規則判斷」按鈕可隨時復原。
  - 若遇 Gemini 免費速率上限（HTTP 429），回傳 `RATE_LIMITED` 並提示「免費 AI 額度已達目前速率限制，請稍後再試或改用手動跳過區塊」。

---

## 6. 中英混讀、分句與 SSML 抑揚頓挫規格

### 6.1 分句與長度上限規則
- **中文分句符號**：`。！？；…`（保留引號閉合 `」』”’` 與句末標點黏著，不拆斷引號內短語）。
- **英文分句符號**：`. ! ? ;`（避開常見縮寫 `Mr. Mrs. Dr. e.g. i.e. etc. vs. U.S.` 與小數點 `3.14`）。
- **單句長度上限**：Cloud TTS 單次同步請求上限為 **5,000 bytes**；若單句超過 **220 個中文字元** 或 **450 個英文字元**，於最近逗號、分號或空白處再切分，確保播放首字延遲低且絕不超過 API 限制。
- **預估秒數**：中文約 `4.2 字/秒`、英文約 `2.6 詞/秒`（實際播放時間會依音訊長度動態校正剩餘時間）。

### 6.2 中英混讀語系切換策略
- **全文主語言判斷**：去除標點與數字後，統計 CJK 字元與拉丁字母比例；CJK 佔比 ≥ 20% 判為 `zh`，否則判為 `en`。
- **模式 A（預設）：`auto_per_sentence`（逐句判斷）**
  - 若該句 CJK 字元數 = 0 且拉丁字母 ≥ 3 → 標記 `lang: 'en'`，使用英文聲線（`enVoiceName`）。
  - 若該句含 CJK 字元（含中文句內夾雜英文單詞如「這個 API 支援 JSON」）→ 標記 `lang: 'zh'`，由中文聲線直讀（避免頻繁切換聲線產生明顯跳音）。
- **模式 B：`document_primary`（依整篇主語言）**
  - 全篇統一使用 `primaryLang` 對應聲線，使用者可於設定頁切換。

### 6.3 SSML 抑揚頓挫標籤對照表
> [!IMPORTANT]
> GCP Cloud TTS 會將 **SSML 標籤本身計入免費字元數**。本規格採「精簡必要標籤」原則，並於設定頁提供 `ssmlEnabled` 開關（關閉時改傳純文字，可進一步省下約 15%～25% 字元消耗）。

| 區塊角色 (`BlockRole`) | SSML 模板（需先做 XML 跳脫 `& < > " '`） | 聽感效果 |
| --- | --- | --- |
| `h1`（主標題） | `<speak><break time="400ms"/><prosody rate="92%" pitch="-1st">{text}</prosody><break time="650ms"/></speak>` | 前停頓、略放慢與沉穩音調，結尾明顯留白 |
| `h2` / `h3`（副標題） | `<speak><break time="280ms"/><prosody rate="95%" pitch="-0.5st">{text}</prosody><break time="450ms"/></speak>` | 中等停頓、輕微層次區分 |
| `quote`（引言） | `<speak><break time="220ms"/><prosody rate="94%">{text}</prosody><break time="350ms"/></speak>` | 語速略放緩，營造引用感 |
| `body`（一般句） | `<speak>{text}</speak>` | 由標點驅動自然語氣 |
| `body`（段落末句） | `<speak>{text}<break time="320ms"/></speak>` | 段落間自然換氣停頓 |

- **特殊注意**：若使用者選用 `Chirp 3: HD`，若上游針對部分 `cmn-TW` 語音回傳不支援特定 SSML 屬性（如 `pitch` 半音調整），後端需依語音等級僅套用該層級支援的標籤（`Chirp 3: HD` 使用 `<break>` 與 `rate`）。

### 6.4 朗讀稿層與選項註冊表（P1，`web/src/core/speech/`）
畫面原文（`TextBlock.text`）永遠不被改寫；所有送往 TTS 的內容統一由「標註（Annotate）→ 政策（Policy）→ 渲染（Render）」純函式產生：
- **`options.ts`**：以 `READING_OPTIONS` 註冊表管理選項（首批：`bible.skipCitations`、`bible.expandRefs`），透過 `getApplicableReadingOptions(doc)` 依類別與特徵動態決定 UI 選項，並以 `resolveReadingProfile(category, settings, features?)` 合併政策與各角色韻律表。
- **`script.ts`**：`annotateText()` 依優先序產生非重疊 `Span[]`（`url > footnote_mark > citation_paren > citation_dash > bible_ref`），`sentences.ts` 確保分句不切入 `Span` 內部；`renderSentenceScript()` / `renderDocumentScript()` 輸出 `{ display, spoken, edits, billableChars }`、`totalBillableChars` 與純文字 `plainText`（供閱讀頁「朗讀稿」diff 檢視、原因說明、額度警示與 `.txt` 匯出）。
- **`ssml-builder.ts`**：型別化 SSML 節點 AST（`text`/`break`/`prosody`/`phoneme`/`say-as`/`sub`）搭配 `TIER_SSML_CAPABILITIES`（自動移除 `chirp3_hd` 不支援的 `pitch`/`volume`），並提供 `validateSsmlWellFormed()` 以 `DOMParser` 驗證 XML 合法性。
- **HTML / DOCX 前置解析強化**：HTML `PRE` 改輸出 `role: 'code'`、`skipped: true`；HTML `<table>` 依表頭組裝「欄名：內容」輸出 `role: 'table'`；HTML 註腳容器與 DOCX `word/footnotes.xml`、`word/endnotes.xml` 輸出 `role: 'footnote'`、`skipped: true`。

### 6.5 特徵層、來源重跑、信心與範本指紋（P2–P4）
- **特徵層（P2，`web/src/core/features.ts`）**：建立聖經 66 卷章數上限表 `BIBLE_BOOK_MAX_CHAPTERS` 與 `isValidBibleChapter()`（攔截 `羅99:1`、`太35:1` 等越界章數）；`detectDocumentFeatures()` 確定性偵測 9 項 `FeatureId`；`BlockRule.appliesTo` 擴充支援 `{ feature: FeatureId }`；`bible.skipCitations` / `bible.expandRefs` 改為 `category === 'bible_outline' || features.includes('bible_refs')` 觸發（一般文章含 `彼前三18` 亦能自動展開）。
- **來源保留與重跑（P3，`web/src/core/reanalyze.ts`）**：`finalizeDocument` 自動補上 `anchor` 與 `analysis.pipelineVersion`。編輯模式修改 `role`/`skipped`/`text` 時以 `recordUserOverride()` 記錄覆寫；`reanalyzeDocument()` 有原始檔時完整重跑階段 ①～⑤（`mode: 'full'`），無原始檔時降級重套規則（`mode: 'rules_only'`），並保留單層 `previousSnapshot` 供一鍵還原；區塊邊界變動時依精準錨點或同頁前 12 字前綴轉移 `role`/`skipped`，無法確定的文字編輯列入 `unmatchedOverrides` 不靜默丟棄。設定頁支援 `saveSourceLocally` 開關、用量顯示與全部清除。
- **信心與範本指紋（P4，`web/src/core/confidence.ts`、`templates.ts`）**：保留 `/api/ai-clean` 回傳的 `confidence` 與 `'none'` 旗標；`detectBlockQualityFlags()` 產生 `low_confidence`（暫定門檻 `0.72`）、`heading_too_long` 與經文綱目 `outline_sequence_break`（大／中／小點序列檢查），透過 `getReviewQueueBlocks()` 驅動閱讀頁「待確認 N 處」導覽條。PDF 與 URL 匯入時提取 `fingerprintSignature`，**同一簽章同類別連續兩次無人修正即自動生效為範本**（命中時跳過 AI 分類並標示「範本沿用」）；使用者手動改分類立即呼叫 `invalidateTemplateOnUserOverride()` 停用舊範本，絕不覆蓋手動決定。未開啟 `perPageClassify` 時，整份分類低信心（`< 0.72`）之多頁 PDF 會自動升級呼叫 `classifyPages`。
- **文字正規化與發音詞典（P5，`web/src/core/speech/normalizer.ts`、`lexicon.ts`）**：依 P0b 發音探針真實聽測（對 175 · 可接受 22 · 錯 42）實作零額外 SSML 字元的文字層修正——66 卷全名冒號章節（`羅馬書8:28`→`羅馬書8章28節`）、千分位逗號與 `NT$` 貨幣、版本號（`v2.1.0`→`版本2點1點0`）、耗時（`00:45:12`）、比分（`勝率 2:0`）、評分斜線（`4/5 顆星`）、序數羅馬數字（`第IV節`）、整千年份（`2000年`→`兩千年`）、台灣單位（`kg`/`cm²`/`m²`/`cm`/`km`）、台灣市話／手機、代碼逐位讀、獨立大寫序號 `參`→`三`；內建 4 筆實測同音詞條（`使徒行傳`→`使徒行撰`、`帖撒羅尼迦`→`鐵撒羅尼迦`、`為人`→`維人`、`重達`→`眾達`），並支援 IDB `lexicon` store 使用者覆寫（`replace` / `phoneme` / `sub`，純文字模式安全降級）、朗讀稿行內「修正發音」與設定頁詞典管理。`READING_OPTIONS` 註冊 `speech.normalize` 與 `speech.lexicon`（皆預設開啟）；對全 10 案黃金測試集計費字元增量為 **+0 字元**。

### 6.6 細緻區塊角色、內建結構真值與類別專屬韻律（P6–P8）
- **管線版本與角色擴充（P6，`shared/types.ts`、`options.ts`）**：`CURRENT_PIPELINE_VERSION` 升至 `3`；`BlockRole` 新增 `'verse' | 'caption' | 'sidenote' | 'meta' | 'toc'`（共 14 角色，`AiCleanRole` 仍鎖定 6 角色），預設跳過角色統一由 `isDefaultSkippedRole()` 管理（`noise | code | footnote | toc | meta`），`selectBlocksForAiClean` 略過 `verse`/`toc`/`meta`。註冊 `reading.preset`（`full` / `focused` / `skim` 僅標題 / `verses_only` 僅經文，跨文件不適用時自動退回 `full`）與 `role.verse` / `role.caption` / `role.footnote` / `role.code` / `role.sidenote` / `role.meta`（`announce` 僅於 `-s0` 以 `zhVoiceName` 朗讀中文提示）；預設 `DEFAULT_PROSODY_BY_ROLE.verse` 採輕量 `{ blockEndBreak: '320ms' }`，僅選 `soft` 時套用 `rate="90%"` 與前後停頓。`isBlockIncludedByPolicy()` 為單一真相來源，確保非預設跳過角色手動 `skipped: true` 絕不被角色政策覆蓋。`UserSettings` 新增 `dialogueVoiceName`（預設 `''`）。
- **內建結構真值與跨格式序列驗證（P7，`parsers/*.ts`、`confidence.ts`、`rule-registry.ts`）**：
  - **PDF**：讀取書籤樹 `pdfDoc.getOutline()` 遞迴鎖定 `h1`/`h2`/`h3`（不受 60 字上限降級）；讀取 Tagged PDF `page.getStructTree()` 輔助標記 `H1`–`H6`/`Caption`/`Note`/`TOC`/`Artifact`（跳過 `bible_outline` 避免 Word 匯出雜訊標籤誤覆寫）；直排還原過濾 `fontSize <= medianFontSize * 0.58` 之注音／著重號小字。
  - **DOCX**：`Caption`/`圖表標題`/`題註` → `caption`、`TOC 1–3`/`TOC Heading`/`目錄` → `toc`（`skipped: true`）；`docProps/core.xml` 讀取非泛用作者／日期補 1 筆 `meta`（`skipped: true`）。
  - **HTML / Google Docs**：`<figcaption>` → `caption`、`<nav role="doc-toc">`/`.toc`/`#toc` → `toc`（`skipped: true`）、主文短 `<aside>`（`<= 200` 字、無 `<nav>`/`<form>`）→ `sidenote`、Readability `article.byline`（+ `publishedTime`）→ `meta`（`skipped: true`）。
  - **EPUB**：解析 EPUB3 `nav` 與 EPUB2 `toc.ncx` 升格章節標題並標記目錄頁為 `toc`（`skipped: true`）。
  - **跨格式序列檢查**：非 `bible_outline` 檢查 `第N章`/`Chapter N`/`N.`/`N.M` 標題跳號（`outline_sequence_break`）；`non-outline.demote-short-list-headings` 將冒號引導段後的連續短中文序號 `h2`（`<= 40` 字）降回 `body`。
- **類別專屬韻律與閱讀稿提升（P8，`rule-registry.ts`、`sentences.ts`、`speech/*`、`ssml.ts`）**：
  - **歌譜（`sheet_music`）**：保留逐行節奏（`preserveShortLines: true` + 跨和弦續接），`body` 韻律 `{ afterBreak: '220ms', rate: '92%', blockEndBreak: '550ms' }`（段末優先輸出 `blockEndBreak` 避免雙重 `<break>`）；朗讀稿層 `（一）`→`第一節，`，`（副）`/`副歌：`→`副歌，`；註冊 `sheet.repeatChorus`（預設 `false`），開啟時於 `（二）`/`（三）`…後附加副歌句子（獨立 ID）。
  - **簡報（`slides`）**：新增 `slides.dedup-progressive-pages`（相鄰動畫漸進頁去重只唸完整頁）；`body` 韻律 `{ afterBreak: '280ms' }`；註冊 `slides.announcePage`（預設 `false`），換頁首句加 `第N頁。` 與 `500ms` 換張停頓。
  - **小說／散文（`prose` + `dialogue`）**：裝飾分隔線（`***`/`---` 等）於前段末句標記 `sceneBreakAfter: true` 並輸出 `900ms` 停頓；註冊 `prose.dialogueProsody`（預設 `true`），引號對白套用 `{ beforeBreak: '160ms', afterBreak: '160ms', rate: '103%' }`（無 `pitch`，Chirp 3 相容）；設定 `dialogueVoiceName` 時自動切換對白聲線並推斷語系與等級。
  - **經文綱目（`bible_outline`）**：註冊 `bible.headingStyle`（預設 `'original'` 保留原樣並於序號後插入 `<break time="220ms"/>`；可切換 `'spoken_level'` 展開為 `第一大點，`／`第二中點，`／`第N小點，`）；行首 `讀經：` 於朗讀稿層轉為 `本篇讀經：`（畫面原文不變）。

---

## 7. 免費額度鎖死與安全防護（Zero-Billing Guardrails）

### 7.1 GCP Cloud TTS 月度硬上限鎖死表
免費額度依**語音等級各自獨立計算**，後端在**呼叫 GCP 之前**必須先檢查「本月已用 + 本次請求字元數（含 SSML 標籤）」是否超過硬上限，超過即直接拒絕（HTTP 429 `QUOTA_EXCEEDED`）：

| 語音等級 (`VoiceTier`) | GCP 官方免費額度 / 月 | 本 App 硬上限（90%） | 代表預設聲線 |
| --- | --- | --- | --- |
| `wavenet` | 4,000,000 字元 | **3,600,000 字元** | `cmn-TW-Wavenet-A` / `en-US-Wavenet-D` |
| `neural2` | 1,000,000 字元 | **900,000 字元** | 由 `/api/voices` 動態列出 |
| `chirp3_hd` | 1,000,000 字元 | **900,000 字元** | 由 `/api/voices` 動態列出 |

- **併發安全**：`QuotaStore.consumeOrReject(monthKey, tier, charCount)` 須採序列化／交易式更新（本機單行程使用記憶體 Mutex + 原子寫入檔案；未來 Cloudflare D1 使用單條條件 `UPDATE ... WHERE used_chars + ? <= hard_limit_chars`），防止連點或預載競態突破上限。
- **帳單帳戶共用提醒**：GCP 免費額度以**整個帳單帳戶（Billing Account）**合併計算；若其他 GCP 專案也有使用 Cloud TTS，需相應調降環境變數中的 `TTS_LIMIT_*` 數值（S10 更正舊名 `HARD_LIMIT_*`；且程式夾限只能調低）。
- **GCP Console 必設防線（文件化指引）**：
  1. 在 GCP Console → IAM → Quotas 將 Cloud TTS 每日請求字元數設為安全上限（例如每日 150,000 字元）。
  2. 在 Billing → Budgets & alerts 建立 `$1 USD` 預算警示通知。

### 7.2 省額度與效能策略
- **音訊編碼**：請求 `audioEncoding: "MP3"`（32–64 kbps 語音取樣率 `24000Hz`），在音質與流量/快取容量間取得平衡。
- **隨聽隨轉＋預載視窗**：僅合成「目前播放句 + 後方 `prefetchCount`（預設 2）句」，絕不在匯入時預轉整篇。
- **取消舊請求**：使用者快速點擊跳句或切換文章時，立即以 `AbortController` 中止進行中的舊 TTS 請求，避免浪費額度。
- **IndexedDB 音訊快取 + LRU 淘汰**：相同 `key`（聲線 + SSML 開關 + 實際內容）直接由本機播放，**重聽與調倍速完全零額度消耗**。總容量超過 `cacheLimitBytes`（預設 200 MB）時，依 `lastAccessedAt` 由舊到新淘汰音訊 Blob（保留文章文字與進度）。

### 7.3 安全防護
- **通行碼驗證（Passcode Gate）**：
  - 除 `GET /api/health` 外，所有 `/api/*` 端點均要求 HTTP Header `X-App-Passcode`。
  - 後端以 `crypto.timingSafeEqual`（或等價常數時間比較）比對環境變數 `APP_PASSCODE`，避免時序攻擊。
  - 若 `APP_PASSCODE` 未設定，後端啟動時直接報錯（fail fast），禁止無密碼暴露 API。
- **抓網頁 API（`/api/fetch-url`）SSRF 防護**：
  - 僅允許 `http:` 與 `https:` 協定。
  - 阻擋 `localhost`、`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`::1`、`fc00::/7` 及雲端 metadata 位址。
  - 轉址最多跟隨 5 次，每次轉址重新檢查目標 URL。
  - 逾時上限 `10 秒`、回應大小上限 `5 MB`、僅接受 `text/html` / `application/xhtml+xml` / `text/plain`。
- **金鑰保護**：所有 GCP Service Account 金鑰與 Gemini API Key 僅存於後端 `.env`（已加入 `.gitignore`），嚴禁傳遞至前端或寫死於程式碼。

---

## 8. 後端 REST API 契約

統一錯誤回應格式：`{ "error": ApiError }`（HTTP 狀態碼依錯誤類型對應 `400 / 401 / 403 / 429 / 500 / 502`）。

### 8.1 端點總覽

| 方法與路徑 | 驗證 | 用途 |
| --- | --- | --- |
| `GET /api/health` | 無 | 健康檢查，回傳 `{ "ok": true }` |
| `POST /api/auth/verify` | Header `X-App-Passcode` | 驗證通行碼，成功回 `{ "ok": true }` |
| `GET /api/quota` | 需通行碼 | 取得本月各語音等級用量、硬上限與今日 AI 請求數（`QuotaStatus`） |
| `GET /api/voices` | 需通行碼 | 取得並快取（24 小時）GCP `cmn-TW` 與 `en-US` 可用聲線清單 |
| `POST /api/fetch-url` | 需通行碼 | 抓取公開網頁或 Google Docs 公開匯出 HTML |
| `POST /api/tts` | 需通行碼 | 執行配額檢查後代理呼叫 GCP Cloud TTS 並回傳音訊位元組 |
| `POST /api/ai-classify` | 需通行碼 | 呼叫 Gemini Decision 2 判定文件互斥類別（`prose / academic / sheet_music / slides / bible_outline`，支援首頁縮圖） |
| `POST /api/ai-classify-pages` | 需通行碼 | 批次逐頁呼叫 Gemini Decision 2（每批最多 40 頁），供「每一頁獨立判定類別」使用 |
| `POST /api/ai-clean` | 需通行碼 | 呼叫 Gemini 免費層回傳段落分類決策 JSON |
| `POST /api/ai-merge-pairs` | 需通行碼 | 跨頁合併候選對判定（S10 補列） |
| `POST /api/ai-hierarchy` | 需通行碼 | 標題/編號層級判定（S10 補列） |
| `POST /api/ai-ocr-glyphs` | 需通行碼 | PUA 造字字形辨識（S10 補列） |

> S10 同步註記：現行共 12 個端點，契約定義於 `shared/contract.ts`（含錯誤格式
> `{error:{code,message}}` 與契約版本 handshake，S9）；上表用途為摘要，欄位以 contract 為準。

### 8.2 關鍵端點請求／回應規格

#### `POST /api/fetch-url`
- **Request**: `{ "url": "https://..." }`
- **Response (`200 OK`)**:
  ```json
  {
    "finalUrl": "https://...",
    "sourceFormat": "gdoc",
    "contentType": "text/html; charset=utf-8",
    "html": "<html>...</html>"
  }
  ```

#### `POST /api/tts`
- **Request**:
  ```json
  {
    "inputType": "ssml",
    "content": "<speak>你好世界</speak>",
    "voiceName": "cmn-TW-Wavenet-A",
    "languageCode": "cmn-TW",
    "tier": "wavenet"
  }
  ```
- **Response (`200 OK`)**:
  - `Content-Type: audio/mpeg`
  - `X-TTS-Chars-Charged: 21`
  - `X-TTS-Tier-Remaining: 3599979`
  - Body: MP3 音訊二進位資料
- **超額回應 (`429`)**: `{ "error": { "code": "QUOTA_EXCEEDED", "message": "本月 wavenet 免費額度安全上限已達標，已鎖定合成。" } }`

#### `POST /api/ai-clean`
- **Request**:
  ```json
  {
    "blocks": [
      { "id": "b-001", "currentRole": "body", "preview": "第一章 導論", "charCount": 6 }
    ]
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "decisions": [
      { "id": "b-001", "role": "h1" }
    ]
  }
  ```

---

## 9. 前端 UI/UX 與互動規格

### 9.1 視覺風格：護眼書卷極簡風
| Token | 亮色（預設：米白紙質感 `paper`） | 深色（夜間模式 `dark`） |
| --- | --- | --- |
| `--bg-page` | `#FAF6EE` | `#1A1816` |
| `--bg-surface` | `#F2ECE0` | `#24211E` |
| `--text-primary` | `#2B2621` | `#E6DFD3` |
| `--text-muted` | `#746A5E` | `#9C9182` |
| `--accent` | `#3F6A58`（沉穩墨綠） | `#7CB39B` |
| `--highlight-bg` | `rgba(63, 106, 88, 0.14)` | `rgba(124, 179, 155, 0.22)` |
| `--border` | `#E3DAC8` | `#35302B` |

- **排版**：內文最大寬度 `680px` 居中，預設字體 `Noto Sans TC` / 系統無襯線搭配舒服的行高（`1.85`）與段距；標題具清楚層級對比。
- **響應式**：手機優先設計（單手拇指可觸及底部迷你播放器），桌面寬螢幕時側邊目錄可維持收合或展開。

### 9.2 五大畫面與元件規格
1. **解鎖頁（Passcode Gate）**：首次開啟或驗證失效時顯示簡潔卡片輸入通行碼，驗證成功後存於 `localStorage` 並自動帶入 Header。
2. **書架頁（Library）**：
   - 頂部「＋匯入」主按鈕（支援拖放檔案、選檔、貼上連結或貼上文字，清楚區分 Google Docs 需設公開檢視）。
   - 文章卡片顯示：標題、來源格式徽章、直/橫排偵測標籤（PDF）、進度條、剩餘預估時間、離線快取標記與刪除按鈕。
3. **橫排閱讀頁（Reader）**：
   - 頂部精簡工具列：返回書架、文章標題、章節目錄鈕、「AI 智慧整理」鈕、「編輯／跳過」切換鈕、設定鈕。
   - 正文區：所有內容統一橫排顯示；`noise / skipped` 區塊預設摺疊或淡化顯示並標註「已跳過」；點擊任意句子立即從該句開播。
   - **逐句高亮與自動捲動**：目前朗讀句高亮並平順捲動至視野中上區；使用者手動上下捲動瀏覽他處時暫停自動捲動，並顯示「回到目前朗讀處」浮動按鈕。
   - **底部固定迷你播放器**：播放／暫停、上一段／下一段、即時倍速切換（`0.75x / 1.0x / 1.25x / 1.5x / 1.75x / 2.0x`）、睡眠定時器（關閉 / 15 / 30 / 45 / 60 分鐘 / 本章結束）、當前句載入狀態指示。
4. **章節目錄抽屜（TOC Drawer）**：自動收集所有非跳過的 `h1 / h2 / h3` 區塊，依縮排顯示層級並標示目前閱讀章節，點擊即跳轉並捲動。
5. **設定抽屜（Settings Drawer）**：
   - 佈景主題（米白／深色）、字體大小、行距。
   - 預設語音等級（WaveNet / Neural2 / Chirp 3: HD）、中文聲線、英文聲線、中英混讀模式、SSML 抑揚頓挫開關、預載句數（2 / 3）。
   - **免費額度儀表板**：顯示本月 `WaveNet`、`Neural2`、`Chirp 3: HD` 的已用字元／硬上限進度條，以及本機音訊快取佔用量與「清除快取」按鈕。

### 9.3 介面術語與選項歸屬表
為確保介面文字、程式註解與測試命名一致，全專案統一採用以下術語與選項歸屬：

| 術語 | 對應識別碼 | 定義與顯示位置 |
| --- | --- | --- |
| **朗讀範圍** | `reading.preset` | 全類別通用，決定朗讀層級：`完整`（`full`）、`精讀`（`focused`，略過圖表說明／註腳／旁註等附屬角色）、`速覽（僅標題）`（`skim`）。顯示於閱讀頁通用工具列。 |
| **經文綱目** | `bible_outline` | 基督徒聚會／特會信息綱目類別（含聽抄混合綱目）。於閱讀頁以 `<fieldset>` 呈現「經文綱目專屬」控制群組。 |
| **附經文** | `role.verse` | 經文綱目或含經文區塊文件專屬；控制縮排附經文區塊的朗讀方式：`照唸`、`降速柔和`、`略過`（速覽模式下停用）。 |
| **行內出處** | `bible.skipCitations` | 經文綱目或含 `bible_refs` 特徵文件專屬；僅處理括號內經文出處（如 `（羅五12）`），`照唸` 或 `略過`（連同括號省略）；括號外與縮排附經文出處維持照唸（速覽模式下停用）。 |
| **朗讀文字處理** | `ssmlEnabled`、`prose.dialogueProsody`、`speech.normalize`、`speech.lexicon`、`bible.expandRefs` | 全域預設開啟，集中於設定抽屜「進階設定 → 朗讀文字處理」（附「已自訂」標示與「恢復預設」）。 |
| **各角色朗讀** | `role.caption`、`role.footnote`、`role.code`、`role.sidenote`、`role.meta` | 全域偏好，集中於設定抽屜「進階設定 → 各角色朗讀」（於「完整」朗讀範圍下套用）。 |
| **本機儲存與管理** | `saveSourceLocally`、`templateFingerprintEnabled`、`audioCache`、`lexicon` | 集中於設定抽屜「進階設定 → 本機儲存與管理」，其中「範本指紋管理」與「發音詞典管理」另開獨立置中彈窗操作。 |
| **待確認** | `ai_rule_disagree`、`none_answer`、`heading_too_long`、`outline_sequence_break` | 僅顯示於編輯模式（閱讀頁不顯示），分為**AI 判斷**（不一致且信心不足／AI 無法確定）與**結構異常**（標題過長／編號跳號）兩類；提示框採 sticky 固定於頂部操作列下方，預覽文字可點擊捲動跳轉。 |

### 9.4 PWA 與鎖屏控制
- 透過 `navigator.mediaSession` 註冊文章標題、來源格式、播放／暫停、上一句／下一句控制，支援手機鎖屏與藍牙耳機按鍵操作。
- Service Worker 快取 App Shell 靜態資源；已合成音訊存於 IndexedDB，無網路時仍可續聽已快取內容。

---

## 10. 建議目錄結構與環境變數

### 10.1 目錄結構
```text
文字朗讀器/
├── DESIGN.md                  # 本規格書
├── .env.example               # 環境變數範本（無真實金鑰）
├── .gitignore
├── package.json               # npm workspaces（web / server / shared）
├── shared/
│   └── types.ts               # 共用資料模型與 API 型別
├── server/
│   ├── src/
│   │   ├── app.ts             # Hono app（純可移植核心，無 Node 專有依賴）
│   │   ├── index.ts           # 本機 @hono/node-server 啟動入口
│   │   ├── auth.ts            # X-App-Passcode 常數時間驗證
│   │   ├── quota-store.ts     # QuotaStore 介面 + 本機檔案原子實作
│   │   ├── gcp-tts.ts         # Web Crypto JWT 簽發 + Cloud TTS REST 呼叫
│   │   ├── gemini.ts          # Google AI Studio 免費層分類代理
│   │   └── fetch-url.ts       # SSRF 防護與公開網頁/GDoc 代理
│   └── data/                  # 本機配額紀錄檔（.gitignore）
└── web/
    ├── public/                # PWA icons / manifest
    ├── src/
    │   ├── main.tsx
    │   ├── App.tsx
    │   ├── styles/            # 主題 Tokens 與全域樣式
    │   ├── db/                # IndexedDB 操作與 LRU 快取
    │   ├── parsers/           # txt / md / pdf (含直排偵測) / docx / epub / html
    │   ├── core/              # 規則除噪、語系判斷、分句、SSML 組裝、播放器引擎
    │   ├── api/               # 後端 REST 客戶端（含 AbortController）
    │   └── components/        # Unlock / Library / Reader / TOC / Settings / MiniPlayer
    └── vite.config.ts
```

### 10.2 環境變數規格（`.env.example`）
```env
# 後端服務埠號（本機開發）
PORT=8787

# 存取通行碼（必填，未設定時後端拒絕啟動）
APP_PASSCODE=change-me-to-a-strong-passcode

# 允許的前端來源（本機 Vite 預設）
ALLOWED_ORIGIN=http://localhost:5173

# GCP Cloud TTS 憑證（Service Account JSON 檔案路徑或內容，擇一）
GCP_SA_KEY_PATH=
GCP_SA_KEY_JSON=

# GCP Cloud TTS 月度硬上限（預設為免費額度 90%，共用專案請自行調低）
TTS_LIMIT_WAVENET=3600000
TTS_LIMIT_NEURAL2=900000
TTS_LIMIT_CHIRP3_HD=900000

# 本機配額紀錄檔路徑
QUOTA_STORE_PATH=./data/quota.json

# Google AI Studio 免費版 Gemini Decisions API Key（僅手動按下 AI 整理時呼叫）
GEMINI_API_KEY=
GEMINI_MODEL=gemini-decision-2
```

### 10.3 黃金測試集與 CI 閘門（P0，`corpus/`）
- **公開／私有分區**：`corpus/public/<case>/` 存放可提交的合成／公有領域回歸案例（涵蓋全 5 類別）；`corpus/private/<case>/` 已列入 `.gitignore`，僅存放本機私有樣本，CI 或未配置環境自動略過且不視為失敗。
- **兩層驗證（`web/test/corpus/run.test.ts`）**：硬斷言（`case.json`：`category`、`features`、`roles`、`noise`、`spoken`、`mustNotSpeak`、`skipBibleCitations`）與軟基準（`baseline.json`：`blockCount`、`roleCounts`、`sentenceCount`、`totalBillableChars`、每句 `cacheKeyInput` SHA-256 雜湊）。
- **指令與 CI**：`npm.cmd run corpus` 驗證，`UPDATE_CORPUS_BASELINE=1` 更新基準；`.github/workflows/deploy-pages.yml` 已於建置前加入 `npm run typecheck && npm test` 自動把關公開案例與單元測試。

---

## 11. 分階段實作路線圖與驗證清單

### Milestone 1：骨架、通行碼與 TTS 核心播放閉環
- 建立 `shared/`、`server/`、`web/` monorepo 骨架與 `.env.example`。
- 完成後端通行碼驗證、GCP Cloud TTS JWT + REST 代理、`QuotaStore` 月硬鎖、`/api/voices`、`/api/quota`。
- 完成前端解鎖頁、直接貼上文字匯入、分句器、中英混讀與 SSML 組裝、隨聽隨轉＋預載播放器與 IndexedDB 音訊快取。
- **驗證重點**：貼上中英混排短文可即時朗讀、重聽不重複呼叫後端、將硬上限調低為 `10` 字元時正確回傳 `429 QUOTA_EXCEEDED`。

### Milestone 2：多格式解析與直／橫排 PDF 引擎
- 完成 `txt`、`md`、`docx`、`epub`、`pdf` 本地解析器。
- 實作 PDF 掃描版偵測、直／橫排自動判定、直排右至左上至下還原、橫排雙欄還原、跨頁頁首頁尾與頁碼除噪、智慧斷行合併、字級標題偵測。
- **驗證重點**：
  1. 中文直排 PDF 匯入後閱讀順序正確不跳行，且閱讀畫面呈橫排。
  2. 純圖片掃描 PDF 正確阻擋並顯示友善提示。
  3. 雙欄英文 PDF 左欄讀完再接右欄，行尾連字號正確合併。

### Milestone 3：網頁／Google Docs 代理與 AI 智慧整理
- 完成 `POST /api/fetch-url`（SSRF 防護 + 逾時／大小限制）與 Google Docs 公開連結轉換。
- 前端整合 `@mozilla/readability` 與規則除噪。
- 完成手動觸發 `POST /api/ai-clean`（Gemini 免費層嚴格 JSON 決策）與「還原規則判斷」＋手動編輯／跳過區塊 UI。
- **驗證重點**：
  1. 公開新聞網頁過濾導覽列、頁尾與廣告。
  2. 私有 Google Docs 連結給予清楚權限指引；內網 URL（如 `http://127.0.0.1`）被 `URL_BLOCKED` 擋下。
  3. AI 智慧整理僅改變區塊角色與跳過狀態，**原文一字不差**。

### Milestone 4：護眼閱讀打磨、書架與 PWA 離線體驗
- 完成護眼米白／深色雙主題、書架進度記憶與剩餘時間顯示、章節目錄抽屜、設定抽屜與額度儀表板。
- 完成手動捲動暫停跟隨＋「回到目前朗讀處」按鈕、倍速、睡眠定時器、Media Session 鎖屏控制、PWA Manifest 與 Service Worker。
- **驗證重點**：手機窄螢幕單手操作無溢出、重新整理後書架與朗讀進度完整保留、關閉網路仍可重聽已快取句子。
