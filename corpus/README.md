# 黃金測試集（Golden Test Corpus）

本測試集用來鎖定解析、規則與朗讀稿管線的行為基準，確保後續重構不會造成非預期回歸。

## 目錄與隱私分區

| 目錄 | 是否提交 git | 內容與授權 |
| --- | --- | --- |
| `corpus/public/<case>/` | 是 | **僅限公開／合成／公有領域內容**（本 repo 為公開儲存庫，嚴禁放入私人或受版權保護文件）。 |
| `corpus/private/<case>/` | 否（`.gitignore`） | 本機私人回歸樣本。CI 或未配置此目錄的環境會自動略過且不視為失敗，但測試會明確警告「private 案例缺席，覆蓋不完整」，避免誤以為全覆蓋。 |

每個案例資料夾包含：
- `source.<ext>`：原始檔（支援 `.pdf`、`.docx`、`.epub`、`.txt`、`.md`、`.html`）。
- `case.json`：稀疏硬斷言定義。
- `baseline.json`：軟基準快照（由更新指令自動產生，見 baseline v2）。

合成二進位案例由 `corpus/tools/generate-synthetic-cases.mjs` 產生（重跑位元組一致）：
`node corpus/tools/generate-synthetic-cases.mjs`（需 Node >= 22.18）。
`docx-prose` / `epub-prose` 用固定 zip 時間戳＋STORE 壓縮（source 不提交 git，缺檔時 harness 自動重建）；
`prose-pdf` / `vertical-pdf` 以 `web/test/pdf-builder.ts` 程式產生 PDF（source.pdf 提交 git）。
兩者皆為原創合成內容（license `synthetic`）：真實 prose／直排 PDF 為已知缺口，
待使用者提供真實檔後替換，屆時依 Q-18 人審 baseline 差異。

PDF 案例另有 `pdf-snapshot.json`（pdf.ts 解構階段 0 T3/T4）：中間層 PageLine 序列
（band/colId/layout/isNoise/文字摘要）＋ FingerprintSignature 黃金快照，
由 `web/test/corpus/pdf-golden.test.ts` 驗證；更新指令與人審紀律見該檔檔頭。
pdf.ts 解構階段 1–6（`parsers/pdf.ts` 分解為 `parsers/pdf/` 目錄）全程以
本 corpus baseline＋上述快照零差異為 DoD，baseline 未曾更新。

## 覆蓋矩陣（格式 × 類別）

✓ = 已有 public 案例；N/A = 不適用（附理由）；缺口 = 適用但尚未補（待補，非 N/A）。

| 格式＼類別 | prose | academic | sheet_music | slides | bible_outline |
| --- | --- | --- | --- | --- | --- |
| pdf | ✓ `prose-pdf`（合成，見上） | ✓ `academic-pdf` | ✓ `sheet-music-pdf` | ✓ `slides-pdf` | ✓ `bible-outline-pdf` |
| docx | ✓ `docx-prose` | 缺口 | N/A：歌譜以 PDF 排版／掃描為主，docx 語意樣式與歌譜偵測（調號、和弦）無交集 | N/A：slides 為投影片轉 PDF 匯入路徑，docx 無逐頁投影片概念 | 缺口 |
| epub | ✓ `epub-prose` | 缺口 | N/A：同 docx，電子書歌譜非目前匯入情境 | N/A：同 docx，無投影片頁面概念 | 缺口 |
| txt | ✓ `txt-prose`（＋混讀對照，見下） | 缺口 | 缺口（純文字歌詞適用，待補） | N/A：純文字無投影片頁面概念 | 缺口 |
| md | 缺口（與 txt-prose 規則高度重疊，低優先） | ✓ `md-academic`（含標題層級與表格；表格目前解析為 body 段落，baseline 鎖定現況，未來支援 table role 時差異報告會呈現） | N/A：同 txt，md 歌詞與 txt 歌詞規則重疊，待 txt 案例先行 | N/A：同 txt | 缺口 |
| html | ✓ `prose-web` | 缺口 | N/A：網頁歌譜非目前匯入情境，歌譜偵測由 pdf 案例覆蓋 | N/A：網頁投影片非匯入路徑 | ✓ `html-bible-citations-skip` / `-keep`（設定對照，見下） |

直排（vertical layout，非類別軸）：✓ `vertical-pdf`（合成兩頁直排書信，prose 類別；
右至左欄序、段落大欄距、橫排頁碼除噪）。真實直排檔待使用者提供後替換。

雙欄 A+B+D（2027-01-02 量測後定案，合成案例，幾何同 `web/test/pdf-two-column.test.ts`）：
`two-column-narrow-gutter-pdf`（欄溝 1.15×字級）、`two-column-partial-table-pdf`
（無阻擋跨度約 38% 頁高）、`two-column-sidebar-pdf`（75/25 側欄）、
`toc-leader-guard-pdf`（點線目錄誤切護欄）、`slides-two-column-pdf`
（雙欄投影片每側 2 列）、`bible-outline-number-guard-pdf`（綱目編號欄誤切護欄）、
`bible-verse-label-column-pdf`（節號窄欄垂直置中歸位行首）。


標號歸位（2027-01-02 裁決，合成案例）：`label-verse-note-table-html`
（無表頭 2 欄 verse/note 表逐列成塊、note 朗讀展開）、
`label-outline-question-txt`（獨立綱目／題號塊歸位）、
`label-merged-verses-md`（同塊多節強制切塊＋獨立 note 歸位）為正例；
`label-timetable-table-html`／`label-spec-table-html` 為反例
（右側正文比例閘門擋下，維持 table）。`bible-verse-label-column-pdf`
baseline 同批調整為每節獨立成塊＋verse 角色（預期行為變更）。

歌譜判定負例（2027-01-02）：`neg-prog-*`／`neg-math-*`／`neg-lit-*`／`neg-md-*`
共 12 案例（程式、數學、文學、Markdown 各三，公開樣本去識別重構，
文學為公有領域節錄），鎖定歌譜硬閘門零證據否決與全管線不崩潰；
case.json 以 `sampleGroup`／`expectedGate` 標組別與預期判定，
閘門斷言見 `web/test/sheet-music-gate.test.ts`。

### 關鍵設定對照

| 設定 | 覆蓋方式 |
| --- | --- |
| `skipBibleCitations` 開／關 | `html-bible-citations-skip`（`true`，朗讀稿不得含展開出處）與 `html-bible-citations-keep`（`false`，朗讀稿須含「羅馬書八章28節」等）同源內容對照。注意：`bible_outline` 類別預設略過出處，case 明確指定 `false` 時 harness 會寫入 `readingOptions['bible.skipCitations']` 覆寫預設。 |
| `mixedLangMode` | `txt-mixed-lang-auto`（`auto_per_sentence`，英文句 lang=`en`）與 `txt-mixed-lang-primary`（`document_primary`，全句 lang=`zh`）同源內容對照，以 `expect.sentenceLangs` 硬斷言 lang 序列，baseline 明細亦記錄每句 lang。 |
| 指定類別（跳過 AI 分類） | 所有 corpus 案例皆以 `category` 指定；AI 分類決策鏈另由 fake classifier 測試覆蓋（見下）。 |

### corpus 外的相關覆蓋（不在本目錄重複建案例）

| 主題 | 覆蓋位置 |
| --- | --- |
| fake classifier 決策鏈（AI 命中、失敗降級 prose、指定類別優先，不打真 AI） | `web/test/classifier.test.ts`（`parsePastedTextAsync` / `parseLocalFile` 注入假 `classify`） |
| 儲存 round-trip（save/get/list、分塊文件 >120 blocks、delete 級聯、settings） | `web/test/storage.test.ts`（fake-indexeddb） |
| staged 分段解析 | `web/test/document-lifecycle.test.ts`「Phase 3 分段解析：PDF 固定 100 頁、EPUB 動態字數預算切段與 SHA-256 重傳核對」 |
| 重新分析 reanalyze（完整重跑、覆寫轉移、一鍵還原、rules_only 退回） | `web/test/document-lifecycle.test.ts`「來源保留與重跑（P3）：reanalyzeDocument 有 PDF 原始檔完整重跑＋保留覆寫＋一鍵還原；無原始檔退回 rules_only」 |
| baseline v2 / 差異報告函數 | `web/test/corpus/baseline.test.ts` |

## `case.json` 欄位說明

```json
{
  "id": "bible-outline-pdf",
  "license": "synthetic-public-domain",
  "category": "bible_outline",
  "skipBibleCitations": true,
  "expect": {
    "features": ["bible_refs"],
    "roles": [{ "startsWith": "壹 ", "role": "numbered" }],
    "noise": ["© 2026"],
    "spoken": ["羅馬書一章1節"],
    "mustNotSpeak": ["——四25"]
  }
}
```

- `id`：案例識別碼（與資料夾名稱一致）。
- `license`：來源授權說明（如 `synthetic`、`synthetic-public-domain`、`private`）。含 `private` 時 baseline 明細不存原文預覽（只存 hash）。
- `category`：指定解析類別（`prose` / `academic` / `sheet_music` / `slides` / `bible_outline`）。
- `skipBibleCitations`（選填）：是否略過經文出處。未指定沿用類別預設（`bible_outline` 預設略過、其他照唸）；明確指定（含 `false`）時覆寫預設。
- `mixedLangMode`（選填）：`auto_per_sentence` / `document_primary`，未指定沿用 `DEFAULT_SETTINGS.mixedLangMode`。
- `sourceFormat` / `sourceRef`（選填，`.html` 使用）：預設 `'url'` / `'https://example.com/corpus/<id>'`。
- `expect`（硬斷言，皆為選填）：
  - `features`：檢查 `doc.features` 包含指定的特徵（如 `bible_refs`、`code`、`tables`、`footnotes`）。
  - `roles`：檢查符合 `startsWith` 或 `contains` 的區塊是否為指定 `role`。
  - `noise`：檢查該子字串出現在 `role === 'noise'` 且 `skipped === true` 的區塊。
  - `spoken`：檢查渲染後送往 TTS 的內容（含純文字或 SSML）包含指定子字串。
  - `mustNotSpeak`：檢查所有可朗讀內容皆不包含指定子字串。
  - `sentenceLangs`：檢查句子 `lang` 的完整序列（混讀模式對照案例用）。

## `baseline.json` 欄位說明（v2）

v2 保留全部 v1 彙總欄位（相容），另加可讀明細，讓差異能逐項審查而非只看 hash：

- `version`：固定 `2`。讀到 v1（無 `version`）時比對會報差異，要求更新至 v2。
- `blockCount`：解析後的 `TextBlock` 總數。
- `roleCounts`：各角色區塊數量。
- `sentenceCount`：分句後的 `SentenceItem` 總數。
- `totalBillableChars`：所有可朗讀句送出內容（含 SSML 標籤）的字元總數。
- `sentenceHashes`：每句 `cacheKeyInput` 的 SHA-256 雜湊（無法朗讀時為 `null`，保留 1:1 對齊）。
- `blocks[]` 明細：`role` / `level` / `skipped` / `page` / `textHash`，public 案例另有 `textPreview`（前 48 字）。
- `sentences[]` 明細：所屬 `block` 索引、`role` / `level` / `lang` / `textHash`，public 案例另有 `textPreview`（前 64 字）。
- `spoken[]` 明細：與 `sentenceHashes` 對齊的 `hash` / `chars`，public 案例另有 `preview`（前 80 字）；不可朗讀為 `null`。

**隱私**：private 案例（`corpus/private/` 目錄或 `license` 含 `private`）的明細**只存 hash，不存任何原文預覽**。

## 差異報告與 Q-18 更新流程

corpus 比對失敗、或執行更新指令時，會產出 `corpus/.diff-report.md`（已 gitignore），
逐案例列出彙總差異與 blocks / sentences / spoken 的增（+）／刪（-）／改明細；
全綠時舊報告會被清除，避免誤讀過期差異。

更新 baseline 的強制流程（Q-18）：

1. 先跑 `npm run corpus`，開啟 `corpus/.diff-report.md` 逐案例人審每一項差異。
2. 每一項差異都必須能分類為「預期行為變更」（附理由，如修 bug、支援新 role）或「回歸」（修程式，不要更新 baseline）。
3. **未分類差異＝失敗**：說不清為什麼變，就不准更新 baseline。
4. 分類完成後才執行更新指令；更新時產出的差異報告要隨變更一併檢視（PR 描述附上或貼出重點）。
5. **禁止無腦更新**：不看報告直接 `UPDATE_CORPUS_BASELINE=1` 讓測試變綠，視同繞過回歸防線。

## 常用指令

```bash
# 執行公開與本機私有案例驗證（與 baseline.json 比對）
npm run corpus

# 更新 baseline.json（Linux / macOS）——先讀上方 Q-18 流程
UPDATE_CORPUS_BASELINE=1 npm run corpus
```

```powershell
# Windows PowerShell 5.1
npm.cmd run corpus
$env:UPDATE_CORPUS_BASELINE='1'; npm.cmd run corpus; Remove-Item Env:UPDATE_CORPUS_BASELINE
```

## 本機私有真實 corpus（O4 / D-16）

真實檔案永不入 GitHub。repo 內只有工具與說明；真實檔、case.json、baseline
全在本機 `corpus/private/`（gitignore），baseline 明細只存 hash 不存原文。

```bash
# 1. 建立本機 manifest（corpus/private-manifest.local.json，已 gitignore）：
#    [{ "id": "f1-sheet-music", "category": "sheet_music", "source": "/abs/path/real.pdf" }, ...]
#    category 為指定類別（fake 分類，不打真 AI）。
# 2. 複製真實檔進 corpus/private/<id>/ 並產生 case.json
node corpus/tools/setup-private-corpus.mjs
# 3. 本機產生 baseline（先依 Q-18 人審差異報告）
UPDATE_CORPUS_BASELINE=1 npm run corpus
# 4. 之後回歸比對（public＋private 一起跑；CI 無 private 會警告但不失敗）
npm run corpus
# 5. 確認真實檔與 private baseline 未被 git 追蹤（輸出應不含 corpus/private）
git status --porcelain
```

## E2E 冒煙（O4 / D-16）

三條 Playwright 冒煙（`e2e/smoke.spec.ts`，後端全 mock、不真打 AI/TTS）：
匯入播放進度留存、刪除 tombstone 跨分頁不復活、AI 分類 429 降級提示。

```bash
npx playwright install chromium   # 首次；或 PLAYWRIGHT_CHROMIUM_PATH=/path/to/chrome
npm run e2e
```

CI 範本在 `docs/ci/e2e.yml`（手動複製到 `.github/workflows/` 啟用）。
