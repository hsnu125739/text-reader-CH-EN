# 發布說明與發布檢查（S10 清理與文件同步）

> 日期：2027-01-01。基準：`s9-backend` commit `551bc6a` 疊加 S10 清理分支 `s10-cleanup`。
> 本檔為正式發布前的檢查清單與已知殘餘風險明示；**清單勾選須以實際部署環境實跑為準**，
> 本機自動測試通過不替代 smoke test（尤其 AI/TTS 真實上游與裝置行為，見
> `docs/CAPABILITY-EVIDENCE.md` 的 E/F 類）。
> S10 未改 `server/` 與 `shared/contract`（契約版本維持 v2），發布不需重新部署 Worker、
> 不需新 D1 migration；部署流程見 `docs/DEPLOYMENT.md`。

## 1. S10 變更摘要（清理，不刪能力）

清理原則：grep 證實零引用才刪；能力 superset 不變；`web/src/parsers/pdf.ts` 內部未碰。

| 項目 | 處置 | 佐證 |
|---|---|---|
| 舊 401 入口 `setUnauthorizedHandler`（註明「相容舊呼叫點」） | 刪除，統一 `configureApiClient` 注入 | 全 repo grep 零呼叫點 |
| 死碼：`detectSimpleHeadingRole`、`stripPuaChars`、`docHasCategory`、`extractBlocksFromElement`、`getEpubChapterCount`、repository `getSource`/`deleteSourceByDocumentId` | 刪除（等價路徑皆保留：`parseSimpleHeading`、`extractBlocksWithHintsFromElement`、`getEpubChapterCharCounts`、`getSourceByDocumentId`） | 匯出掃描＋grep 零引用（src＋test） |
| 未用常數 `SOFT_WARN_BYTES`、`EPUB_STAGED_CHAPTER_THRESHOLD` | 刪除；門檻單一來源為 registry `inputLimit` policy / 字數預算 | grep 零引用 |
| 舊儲存碼（docChunks 等） | S2 已刪；S10 grep 複核僅剩歷史註解與「無 docChunks」測試斷言 | `grep -rn "docChunks\|db/storage" web/src server/src shared web/test` |
| feature flag | 無殘留 flag（grep `featureFlag/USE_NEW/legacy` 僅 `.doc` 舊格式與 pdfjs legacy build 等正常用法） | 同左 grep |
| /g regex export（P33） | `PUA_RUN_RE`/`BARE_URL_RE`/`FOOTNOTE_RE`/`INLINE_DASH_CITATION_RE`/`PAREN_CITATION_RE` 改 factory（`puaRunRe()` 等，每次新實例）；`PUA_GLOBAL_RE` 隨死碼刪除；script.ts 的 exec+lastIndex 手動重置改 `matchAll`；模組內部 /g const 經查皆 match/matchAll/replace 用法（lastIndex 安全）保留 | grep 舊名零殘留 |
| EPUB 三入口重複（P33） | 抽 `loadEpubPackage` 共用（解壓/DRM/container/OPF）；刪未用入口 `getEpubChapterCount`。一處邊界語意統一：rights.xml 存在且 OPF 缺失時，`getEpubChapterCharCounts` 原回 `INVALID_FILE`、現與 `parseEpubFile` 一致回 `DRM_PROTECTED`（更準確的 DRM 訊息，已明示） | parsers 測試＋corpus epub 案例 |
| ssml 雙家（P32） | `core/ssml.ts` 門面併入 `core/speech/prepare.ts`，對外經 `speech/index.ts`；SSML 建構仍在 `ssml-builder.ts` | import 路徑 grep 無 `core/ssml` 殘留 |
| theme-color 多處寫死（P33） | `web/vite.config.ts` 的 `THEME_COLOR` 為單一來源，manifest 與 index.html meta 共用（plugin 注入）。CSS `--accent` 與圖示 SVG 同色值屬設計資產，未納入（改色時需一併檢查） | grep 色值僅 vite.config＋CSS/圖示 |
| 測試依模組拆分（P27 收尾） | `web/test/core.test.ts`（3,009 行、40 it）依模組拆為 `cleaner-rules`/`sentences-speech`/`ai-pipeline`/`features-templates`/`document-lifecycle`/`settings-voices` 六檔，it 內容逐字搬移未改斷言；`parsers`/`pdf`/`player`/`storage`/`structure` 本已一模組一檔，server 測試依 AC/S9 分檔 | 拆分後 40/40 通過 |
| 保留未刪（刻意） | `shared/contract.ts` 未被引用的 request DTO 型別與 `isOkResponse` guard：屬 S1 凍結契約面（12 端點 DTO 命名完整性），刪之減損契約文件價值；型別出口（internal 使用或模組 API 型別）不作死碼清理 | — |

## 2. 文件落差銷案（架構書 §11.3 清單逐項）

處理方式：可查證事實直接更正；歷史演進敘述不重寫，於檔頭標明地位與最後同步基準
（`551bc6a`＋S10），誠實不假裝全同步。

| # | 落差 | 現況查證 | 處置 | 狀態 |
|---|---|---|---|---|
| 1 | API 端點 DESIGN 列 9、實際 12 | `server/src/app.ts` 共 12 端點 | DESIGN §8.1 補列 ai-merge-pairs/ai-hierarchy/ai-ocr-glyphs＋契約註記 | 已更正 |
| 2 | AI preview DESIGN 寫 ≤160 字、程式 50 | `MAX_PREVIEW_CHARS = 50`（client/gemini） | DESIGN §5.3 更正為 50 | 已更正 |
| 3 | 管線版本 DESIGN v2/AC-16 v3/AC-20 v4、程式曾為 6 | 現行 `CURRENT_PIPELINE_VERSION = 1`（S2 三版號重起） | 歷史敘述保留＋檔頭標明不得引用為現況 | 標明（不重寫歷史） |
| 4 | 設定版本 AC-19 寫 v2 | 現行 `CURRENT_SETTINGS_VERSION = 1`（重起、只補缺省） | 同上 | 標明 |
| 5 | 區塊角色 DESIGN 6/14 種、現行 13 種 | heading/numbered 取代 h1–h3，共 13 role | 同上（P6/AC-20 演進紀錄） | 標明 |
| 6 | 內建詞典 AC-15 寫 4 條、現行 5 條 | `BUILTIN_LEXICON` 5 條 | 檔頭標明數字以程式為準 | 標明 |
| 7 | `.env.example` 文件列為專案檔案但不存在 | S9 已建立 | 無需動作 | 已解決（S9） |
| 8 | ACCEPTANCE 標頭 AC-01～19、內文含 AC-20 | 內文至 AC-20 | 標頭更正為 AC-01～AC-20 | 已更正 |
| 9 | 樣式方案 DESIGN 寫 CSS Modules/Tailwind | 實際單一 `theme.css` | DESIGN 技術表更正 | 已更正 |
| 10 | AI 觸發 DESIGN 寫僅手動 | `aiAssistEnabled` 預設開、匯入分類＋開啟後漸進整理 | DESIGN §5.3 更正觸發敘述 | 已更正 |
| 11 | corpus/README 範例 role `"h1"` | 現行範例已為 `"numbered"` | 無需動作（先前已修） | 已解決 |
| 12 | 環境變數 DESIGN 寫 `HARD_LIMIT_*` | 實際 `TTS_LIMIT_*` | DESIGN 更正 | 已更正 |
| 13 | DESIGN 兩個 §5.2 | 重複編號 | 第二個改 §5.3（無外部引用受影響） | 已更正 |
| 14 | 朗讀模式 verses_only/dialogueVoiceName | 已移除/拆中英第二聲線 | 歷史敘述保留＋檔頭標明 | 標明 |

## 3. 發布 smoke test 全流程清單（實跑勾選）

前置：依 `docs/DEPLOYMENT.md` 發布順序（契約變更才需先後端；S10 前端 only）。
每項記錄：日期、裝置/瀏覽器、結果。AI/TTS 項目會消耗真實免費額度，短句/小文件即可。

### 3.1 後端與解鎖
- [ ] `GET /api/health` 回 ok 且 `contractVersion` 與前端一致（v3，O1 起；含 X-Request-Id header）
- [ ] 錯誤通行碼：401、錯誤格式 `{error:{code,message}}`、停留解鎖畫面
- [ ] 正確通行碼解鎖進入書架；重新整理後仍解鎖（localStorage，D-02）
- [ ] 後端不可達時重新整理：離線放行可看書架並有提示（C-02）
- [ ] 配額頁顯示三等級用量/上限與 AI 今日次數；異常欄位（若有）可見

### 3.2 匯入五格式 × 五類別（各至少一筆真實文件）
- [ ] txt（prose）：Big5/UTF-8 皆可、標題判定合理
- [ ] md（academic）：標題層級、表格現況行為符合預期
- [ ] 網頁連結＋Google Docs 公開連結：正文抽取、權限錯誤訊息友善
- [ ] docx：樣式/編號/註腳還原合理；`.doc` 明確報錯
- [ ] epub：章節順序/目錄；長 epub 分段續載可完成
- [ ] PDF 橫排（academic/slides）：雙欄順序、標題層級
- [ ] PDF 直排（bible_outline 類）：右至左欄序還原
- [ ] PDF 歌譜（sheet_music）：和弦/調號雜訊跳過
- [ ] 長 PDF（>100 頁）：分段載入、範本比對（Q-03）、續載 SHA 核對
- [ ] 空檔/空貼上報錯不建文件；>50 萬字 txt/md/docx/網頁硬上限報錯；
      >100MB PDF/EPUB 軟警告不硬擋（C-171）
- [ ] 分類失敗/儲存失敗出現非阻斷提示（C-167），不跳 modal

### 3.3 AI 整理（漸進，Q-05）
- [ ] 開啟文件後背景漸進整理（不阻塞閱讀）、靠近未整理區段續跑
- [ ] 手動「AI 整理」可觸發；整理後角色/層級/合併合理（F 類人工判斷）
- [ ] 還原規則判斷：有手動修正時跳二選一（C-168）
- [ ] Vision 429 情境（若遇）：分類改純文字、PUA 延後並有提示（D-01）
- [ ] PUA 造字文件：橫幅提示、AI 辨識建議可套用/手動填（F 類品質）

### 3.4 朗讀與播放
- [ ] 短句 TTS 合成成功、配額扣減正確；三等級聲線各試一句
- [ ] 中英混讀切換、對白聲線、標題停頓聽感（F 類）
- [ ] 播放/暫停/跳句/倍速/預載；進度離開再回來正確恢復（語意錨點 C-165）
- [ ] 睡眠定時、鎖屏控制/Media Session（手機實機，F/E 類）
- [ ] 配額超額：零上游呼叫、友善錯誤、停在該句（C-129/C-153）

### 3.5 編輯、重新分析、匯出匯入
- [ ] 區塊新增/刪除/拆分（含 AI 合併拆回）後朗讀稿同步（C-160…C-162）
- [ ] full 重新分析：資產保留（glyph/overrides/AI 一致保留）、區塊編輯消失二次確認
- [ ] 書架匯出 → 匯入勾選選書、按書覆蓋（tombstone 勾選復活）；UI 明示不含原始檔/音訊
- [ ] 刪除文件後背景任務不復活（tombstone C-166）

### 3.6 離線與 PWA
- [ ] 安裝 PWA（manifest/圖示/theme-color 正確）
- [ ] 飛航模式：書架可開、已快取音訊可聽、新合成/AI 明確失敗提示
- [ ] 首次離線匯入未載入過的格式 chunk 失敗行為可理解（precache 取捨，見 vite.config 註解）
- [ ] 更新部署後 autoUpdate 生效、舊書架資料可讀（同 schema 時）

### 3.7 回退演練（發布前確認路徑存在即可，不必實演）
- [ ] 前端：revert commit 重新部署 Pages
- [ ] 後端：`wrangler rollback`；D1 migration 不可逆部分已評估（0002 為新增表，舊版可容忍）

## 4. 已知殘餘風險清單（明示，不假裝已解決）

### 4.1 後端（架構書 §12.3 未實施/維持項）
| 項目 | 狀態 |
|---|---|
| GCP OAuth scope `cloud-platform` 過寬 | **未窄化**：需查證 Cloud TTS 最小 scope；SA IAM 最小化列部署檢查（DEPLOYMENT.md） |
| SSRF DNS rebinding（Worker 無 DoH 預解析） | D-03 決定不做 DoH；邏輯共用＋轉址逐跳重驗已做，TOCTOU 殘餘空窗明示接受 |
| Worker CI 部署 | workflow 備於 `docs/ci/deploy-worker.yml`，**待 repo 管理者手動複製**至 `.github/workflows/` 並設 Cloudflare secrets（D-03）；啟用前後端仍手動部署，靠 contract handshake 提示錯版 |
| AI 每日硬上限 | D-01 決定不設；靠上游 429 降級（Vision 免費層每日 20 次/模型，分類改純文字、PUA 延後） |
| 通行碼共用＋明文 localStorage | D-02 維持；失敗節流已做（IP 10 次/10 分鐘）；每人一組通行碼列後續 |
| `/api/health` 淺層檢查 | 明示維持（免通行碼不洩漏內部狀態）；深層診斷端點未做 |
| 免費額度以帳單帳戶合併計算 | 程式硬鎖（90%）無法保證同帳戶其他專案用量；靠 GCP 預算警示（部署檢查清單） |
| 模型名稱上游更名/下線 | `gemini-decision-2`/`gemini-helium` 等寫於 vars；Vision 有 fallback、Decisions 無 fallback 模型 |

### 4.2 主計畫外後續項目（完整開發計畫 §5，未實施）
PDF 內部分解（P7，待黃金全覆蓋另行評估）、Probe/Session 方案 B（Q-13）、
範本擴大啟用 docx/epub（Q-02，先驗誤套率）、feature 驅動規則逐條（Q-06）、
rebuild 分句增量化、結構分析 Web Worker 化（皆待長文件卡頓量測）、
role 判別聯合、UI 元件測試全套＋E2E、每人一組通行碼。
另：P8/P10/P20/P31 為「部分」處置（PDF 編排上移、主執行緒全量重算、規則註冊表不強合併、
通行碼儲存），殘餘面同上列後續項。

### 4.3 測試與文件殘餘
- corpus 覆蓋矩陣仍有明示缺口格（見 `corpus/README.md`）；private 案例不在 repo，
  CI 環境覆蓋不完整（測試警告而非失敗）。
- `features-templates.test.ts` 範本測試曾在平行負載下偶發失敗一次、重跑通過
  （S10 觀察，疑似時序敏感）；若 CI 重現應優先查該測試的等待方式。
- DESIGN.md/ACCEPTANCE.md 歷史敘述未逐字同步（見 §2 銷案表「標明」項）；
  引用數字一律以程式碼/contract 為準。
- `pdf.ts` 內部已知問題只記錄不修（紀律）：`detectedLayout:'mixed'` 型別存在但永不回傳；
  `sourceSha256` 註解與寫入語意曾不一致（以程式為準）；內部分解列後續。
- 程式內 `ponytail:` 簡化註記 3 處（詞典跨詞誤匹配硬擋、編號 DAG 斷環複雜度、
  quota-store single-process mutex）為已知取捨，非缺陷。

### 4.4 功能邊界（刻意非目標，非缺陷）
掃描圖片 PDF 無 OCR、舊 `.doc`、DRM epub、需登入/JS 渲染網頁不支援；
語言僅中英逐句二分、無注音；無帳號/多裝置同步/整本 MP3 匯出；
離線僅能聽已快取音訊；IndexedDB 清除即遺失書庫（匯出/匯入為緩解手段）。

## 5. pdf.ts 解構（階段 1–6，2027-01-01）

`web/src/parsers/pdf.ts`（3,873 行，階段 0 後）依解構規劃純搬移分解為
`web/src/parsers/pdf/` 目錄 14 檔（合計 4,462 行，增量為模組檔頭註解、
import/export 與階段狀態註解）：`index.ts`（編排 470 行，`parsePdfFile`／
`getPdfPageCount`／對外型別，封裝層契約不變）、`types.ts`、`constants.ts`、
`text-join.ts`、`band.ts`、`font-style.ts`、`structure-hints.ts`、
`layout.ts`、`restore.ts`、`noise.ts`、`heading.ts`、`extract.ts`、
`sample.ts`、`assemble.ts`（`assembleBlocks` 主函式 778→272 行）。
過渡檔 `parsers/pdf.ts` 已刪除，呼叫者 import 路徑 `parsers/pdf` 不變。

- 行為零改變：演算法、門檻、regex、分支順序、分類時機與樣本皆未動；
  corpus baseline 與 PageLine／指紋快照（T3/T4）全程零差異、未更新。
  唯一非搬移改動：pdfjs 載入合併至 `core/pdfjs-loader`（階段 2 E，
  行為對齊差異見該檔註解）與階段 6 刪除一處未用 type-only import。
- `parsers/pdf.ts` 的 ESLint 全檔排除已移除；`eslint.config.mjs` 新增
  pdf/ 內部依賴方向規則（types/constants 為葉、index 為根、僅許
  高層→低層、同層互 import 亦禁，靜態與動態 import 皆涵蓋）。
- 已知內部問題維持不修（紀律，另案決策）：`matchTemplate` 拋錯為 fatal、
  掃描版裸 `Error`、`categorySource` 型別缺 `'specified'`（封裝層補齊）、
  分類失敗 `console.warn` 降級；Probe/Session 方案 B（D-P2）未做，
  分類編排維持 `pdf/index.ts` 方案 A。
- 殘餘驗證缺口：F 類手動驗證（五類真實文件匯入朗讀）未做；
  prose／直排 corpus 仍為合成案例，待真實檔替換（見 `corpus/README.md`）。

## 6. 主流程階段契約遷移 M1–M5（2027-01-01，本機分支未發布）

依《主流程階段契約設計》§6.2 逐階段實施，每階段 corpus/baseline/
pdf 快照零差異、能力 superset、原文不可改寫、AI 漸進省額度不變：

| 階段 | 內容 | 狀態 |
|---|---|---|
| M1 契約落地 | Stage/StageOutcome 型別、app/orchestrator 主流程、txt 完整階段鏈 | 本機 commit bfa49be |
| M2 非 PDF 全接 | 五格式＋url/gdoc 階段鏈、capabilities 審計、編排格式名分支 lint | 本機 commit a2f1053 |
| M3 Clean 收攏 | Clean 獨立階段、cleaner 36 export 內部化、宣告式步驟清單 | 本機 commit aba3ca3 |
| M4 PDF 複合化＋Persist | PDF Extract 複合階段邊界型別化、Persist 階段化、repository 門面 | 本機 commit f7ae373 |
| M5 Enrich 子管線＋型別強制 | Enrich 內部改呼叫 enrich-clean/merge/hierarchy/pua 子階段；pipeline.ts 解散（匯入入口歸 orchestrator、殘餘歸 core/rebuild Rebuild 階段）；Raw/Structured/Final 全流通，中間層禁用持久化區塊型別（D-S4 lint 強制，邊界模組以 PersistedBlock 明示）；SeedAnnotation 排除 flags/anchor/origin | 本機分支 m5-enrich-types |

- 型別流通證據：中間層（編排＋Clean/Structure/Finalize 內部）
  grep 無 `TextBlock` 識別字；`TextBlock` 僅剩 parser 內部
  （§4.1 parser 內部零改，PDF 演算法零改變）與 domain/types 定義處，
  邊界一律 `PersistedBlock`。eslint 探針驗證：中間層引用即 error。
- 未發布：M1–M5 為本機疊加分支，建議單一 PR 分段審查後 merge；
  merge 前不部署，書架/IDB schema 不變、無遷移。
- 殘餘：speech barrel 收窄與 ReaderView session controller
  明示不在本設計範圍（§7.3）；private corpus 缺席警告同 §4.3。

## 7. 架構收尾 A1：orchestrator 拆分（2027-01-01，本機分支未發布）

`web/src/app/orchestrator.ts`（986 行）拆為 `app/orchestrator/` 目錄
深模組，呼叫端 import 路徑與行為零改變：`index.ts` 門面（對外
7 入口函數＋7 參數型別，原 24 export 中階段輸入型別與內部鏈函數
10 個內部化）、`graph.ts` 階段圖宣告（Acquire?→Probe→Extract
複合｜通用→Classify?→Clean?→Structure?→Finalize＋同步子圖，
新增階段／改順序只改圖）、`executor.ts` 讀圖執行器（取消／降級
彙總統一語意，不識格式）、`routing.ts` 格式路由表（adapter 分派
與 capabilities 解讀唯一住所）、`stages.ts` 階段實作（逐字搬移）、
`entries.ts` 公開入口組裝、`segment.ts` 分段續載。內部模組直引
以 eslint 禁令封鎖（探針驗證），格式名分支與 D-S4 禁令涵蓋整個
目錄。`PipelineStage` 補 `'clean'`（型別對齊階段圖，無行為改變）。

- 護欄：corpus baseline／pdf 快照零差異未更新；typecheck／lint／
  全測試綠（新增 a1 測試 13 項：圖宣告、執行器通用性、路由表、
  門面收窄）。未 push、未部署；後續 A2 speech 門面、A3 session
  controller 不在本項範圍。

## 8. 架構收尾 A2：speech barrel 收窄＋播放器門面（2027-01-02，本機分支未發布）

疊加於 A1 分支。`core/speech/index.ts` barrel 59 符號收窄為 20
（14 runtime＋6 型別）：對外只有朗讀政策／呈現面（選項查詢、
角色政策、標題導航、朗讀稿預覽、內建詞典、額度層級查詢
`resolveActiveVoiceTier`）；合成內部（prepare／SSML 建構／標註／
正規化／詞典掃描）不出門面，朗讀稿預覽形狀移除未被 UI 使用的
SSML 節點樹欄位（內部 `RenderedSentence` 保留）。`core/player.ts`
拆為 `core/player/` 深模組：`facade`（`PlayerFacade` 介面：
play/pause/seek/狀態訂閱＋F3 離線預載接口型別預留，只定型別
不實作）、`reader-player`（播放狀態機，新增 getState/subscribe/
seek，playFrom 相容別名保留）、`synthesis`（合成／音訊快取／
快取鍵／in-flight 去重封裝，adapters 內部化）、`index` 門面
（runtime 4 export）。UI 不再接觸 SSML／快取鍵／tier 推斷；
usePlayer 改經門面訂閱。speech/player 內部直引以 eslint 禁令
封鎖（探針驗證；合法消費者 core/player 與 core/sentences 除外，
speech-text 維持共享葉）。

- 護欄：行為零改變（播放、句序推進、暫停、額度保護、快取語意
  不變）；corpus baseline／pdf 快照零差異未更新；typecheck／
  lint／全測試綠（新增 a2 測試 13 項）。未 push、未部署；後續
  A3 session controller、F1 搜尋、F2 書籤、F3 離線預載（實作
  `PlayerPreloadPort`）不在本項範圍。

## 9. 架構收尾 A3：閱讀 session controller（2027-01-02，本機分支未發布）

疊加於 A2 分支。閱讀 session 狀態（目前文件、模式、AI 整理進度、
分段續載狀態、還原／重新分析待確認、自動觸發去重）自 App／
ReaderView 抽至 `app/session/` 深模組：`controller`（狀態機＋意圖
實作＋自動觸發政策，commit 進度同步／錨點權威／docId 守衛逐字
複刻）、`types`（快照／意圖／ports 契約）、`derive`（句↔區塊
對照、待確認佇列、PUA 彙總等衍生純函數）、`locate`（F1 搜尋
跳轉／F2 書籤錨點定位接口型別預留，只定型別不實作，比照 A2 F3）、
`index` 門面（runtime 7 export，內部直引 eslint 禁令封鎖）。
App 只組裝 ports＋殼層渲染（1,166→699 行、useState 18→6），
ReaderView 只呈現 snapshot＋單一 intents 介面（1,036→946 行，
25 callback 收斂為 controller 意圖；本地僅剩渲染視窗／捲動／
草稿等呈現狀態）。React 綁定在 `hooks/useReaderSession`
（useSyncExternalStore）。

- 護欄：行為零改變（模式切換、播放、編輯、AI 整理進度、還原
  提示、自動觸發時機與去重不變）；能力 superset、原文不可
  改寫；corpus baseline／pdf 快照零差異未更新、PDF 零觸碰；
  typecheck／lint／全測試綠（新增 a3 測試 17 項，s5 harness 改
  真 controller＋fake ports 驅動）。未 push、未部署；後續 F1
  搜尋、F2 書籤（實作 `SessionLocatePort`）、F3 離線預載不在
  本項範圍。
