# 黃金測試集（Golden Test Corpus）

本測試集用來鎖定解析、規則與朗讀稿管線的行為基準，確保後續重構不會造成非預期回歸。

## 目錄與隱私分區

| 目錄 | 是否提交 git | 內容與授權 |
| --- | --- | --- |
| `corpus/public/<case>/` | 是 | **僅限公開／合成／公有領域內容**（本 repo 為公開儲存庫，嚴禁放入私人或受版權保護文件）。 |
| `corpus/private/<case>/` | 否（`.gitignore`） | 本機私人回歸樣本。CI 或未配置此目錄的環境會自動略過且不視為失敗。 |

每個案例資料夾包含：
- `source.<ext>`：原始檔（支援 `.pdf`、`.docx`、`.epub`、`.txt`、`.md`、`.html`）。
- `case.json`：稀疏硬斷言定義。
- `baseline.json`：軟基準快照（由更新指令自動產生）。

## `case.json` 欄位說明

```json
{
  "id": "bible-outline-pdf",
  "license": "synthetic-public-domain",
  "category": "bible_outline",
  "skipBibleCitations": true,
  "expect": {
    "features": ["bible_refs"],
    "roles": [{ "startsWith": "壹 ", "role": "h1" }],
    "noise": ["© 2026"],
    "spoken": ["羅馬書5章12節"],
    "mustNotSpeak": ["——四25"]
  }
}
```

- `id`：案例識別碼（與資料夾名稱一致）。
- `license`：來源授權說明（如 `synthetic`、`synthetic-public-domain`、`private`）。
- `category`：指定解析類別（`prose` / `academic` / `sheet_music` / `slides` / `bible_outline`）。
- `skipBibleCitations`（選填）：呼叫 `prepareSentenceSpeech` 時是否啟用略過經文出處。
- `sourceFormat` / `sourceRef`（選填，`.html` 使用）：預設 `'url'` / `'https://example.com/corpus'`。
- `expect`（硬斷言，皆為選填）：
  - `features`：檢查 `doc.features` 包含指定的特徵（如 `bible_refs`、`code`、`tables`、`footnotes`）。
  - `roles`：檢查符合 `startsWith` 或 `contains` 的區塊是否為指定 `role`。
  - `noise`：檢查該子字串出現在 `role === 'noise'` 且 `skipped === true` 的區塊。
  - `spoken`：檢查渲染後送往 TTS 的內容（含純文字或 SSML）包含指定子字串。
  - `mustNotSpeak`：檢查所有可朗讀內容皆不包含指定子字串。

## `baseline.json` 欄位說明

- `blockCount`：解析後的 `TextBlock` 總數。
- `roleCounts`：各角色區塊數量。
- `sentenceCount`：分句後的 `SentenceItem` 總數。
- `totalBillableChars`：所有可朗讀句送出內容（含 SSML 標籤）的字元總數。
- `sentenceHashes`：每句 `cacheKeyInput` 的 SHA-256 雜湊（無法朗讀時為 `null`，保留 1:1 對齊）。

## 常用指令

```bash
# 執行公開與本機私有案例驗證（與 baseline.json 比對）
npm run corpus

# 更新 baseline.json（Linux / macOS）
UPDATE_CORPUS_BASELINE=1 npm run corpus
```

```powershell
# Windows PowerShell 5.1
npm.cmd run corpus
$env:UPDATE_CORPUS_BASELINE='1'; npm.cmd run corpus; Remove-Item Env:UPDATE_CORPUS_BASELINE
```
