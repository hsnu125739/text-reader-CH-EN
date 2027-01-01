# pdf.ts 解構階段 0 — Coverage 量測（T6）

> 量測日期：2027-01-01（分支 `pdf-stage0-golden`，基於 main `239305e`）。
> 性質：**僅量測、不設門檻、不擋 CI**。用途是階段 1–5 純搬移的風險地圖：
"> 未覆蓋區段搬移時加倍小心，或先補 characterization 再搬。
> 階段 6 收尾註記：解構已完成，`parsers/pdf.ts` 已刪除、模組移至
> `parsers/pdf/`；coverage include 已改為 `src/parsers/pdf/**/*.ts`。
> 本檔為階段 0 量測紀錄，數字不回溯更新。

## 量測方式

- 工具：`@vitest/coverage-v8@2.1.9`（與 vitest 2.1.9 同版，階段 0 新增 devDependency）。
- 設定：`web/vite.config.ts` `test.coverage`，範圍鎖定 `src/parsers/pdf.ts`，
  reporter `text` + `json-summary` + `json`，輸出 `web/coverage/`（已 gitignore）。
- 指令（repo 根目錄）：`npm run coverage:pdf`（跑全 web 測試套件後產出報告）。
- 本次量測涵蓋全 web 套件（25 檔、292 測試，含階段 0 新增的 corpus 2 案例、
  `pdf-golden.test.ts` 8 測試、`pdf-classification-matrix.test.ts` 13 測試）。

## 結果（`web/src/parsers/pdf.ts`，3,873 行）

| 指標 | 覆蓋 / 總數 | 百分比 |
| --- | --- | --- |
| Lines | 2,928 / 3,237 | **90.45%** |
| Statements | 2,928 / 3,237 | 90.45% |
| Functions | 78 / 84 | 92.85% |
| Branches | 1,336 / 1,556 | 85.86% |

未被呼叫的函式（6）：`mapStructRole`、`collectText`、`walk`（皆 B 區結構樹）、
`toHexByte`、`rgbArgsToHex`、`mulMatrix`（皆 D 區字型/填色運算）。

## 依職責區段（規劃 §1.2 區段，statement 覆蓋）

| 區 | 職責 | 覆蓋 | 判讀 |
| --- | --- | --- | --- |
| A | 常數/regex | 100.0% | — |
| B | 書籤樹/結構樹提示 | **47.7%** | 最大缺口：tagged PDF 結構樹路徑幾乎未觸發（見下） |
| D | 字型解析、operator list 樣式 | **75.1%** | 填色（非黑）與部分矩陣/路徑分支未觸發 |
| E | pdfjs 動態載入 | 66.7% | production 載入分支（test legacy 分支以外）未觸發 |
| F | 工具/band/接合 | 95.4% | 良好 |
| G | 版面方向/切頁/XY-Cut | 92.2% | 良好，少數切分回退分支未觸發 |
| H | 橫排建行 | 100.0% | — |
| I | 橫/直排還原 | 94.7% | 良好 |
| J | 頁首頁尾除噪 | 96.3% | 良好 |
| K | 標題角色/對齊 | 95.9% | 良好 |
| L | `assembleBlocks` | 99.0% | 上帝函式覆蓋極高，階段 5 切分有護欄 |
| M | 分類樣本/指紋/縮圖 | 87.3% | 縮圖 canvas 路徑未觸發（test 環境主動跳過） |
| N | `parsePdfFile` 編排 | 90.5% | topMargin 邊緣行等少數分支未觸發 |

（C 區為純型別，無 statement。區段行號以規劃 §1.2 為準；M/N 因階段 0 T3
observer 與型別新增約 +50 行，判讀不受影響。）

## 未覆蓋區段清單（statement 起始行，309 行 / 71 區段）

```text
87-96, 105-106, 118, 129, 150-151, 154-171, 173-179, 181-201, 225-231,
248-249, 261-290, 369, 385-386, 390-393, 395-400, 402-404, 406-415, 446,
450-451, 473-478, 500, 504, 526-527, 548-560, 564-566, 568-570, 597-600,
642-647, 691-693, 753-754, 964-965, 967-968, 1059, 1086-1096, 1100-1102,
1154-1168, 1223-1224, 1569-1570, 1696-1700, 1705-1709, 1796-1797,
1892-1893, 1895-1897, 2084-2086, 2096-2098, 2236-2238, 2240-2241, 2310,
2330-2331, 2373, 2524, 2730, 2781, 3004, 3006-3008, 3294, 3296,
3395-3407, 3409-3410, 3413-3415, 3451-3455, 3483, 3504-3506, 3523,
3529-3531, 3559-3560, 3583-3587, 3590, 3592, 3597, 3710-3724
```

主要未覆蓋群組與成因：

1. **B 區結構樹（87–290 的多數）**：`extractPageStructHints` 的 tagged-PDF
   結構樹走訪（`walk`/`collectText`/`mapStructRole`）與 `applyPdfStructureHints`
   的部分套用分支。現有 corpus/合成 PDF 無結構樹，書籤樹（outline）路徑有覆蓋、
   結構樹路徑沒有。→ 階段 2 搬 B 前，建議先以帶結構樹的合成/真實檔補
   characterization，或接受純搬移 + diff 審查（函式邊界清楚，風險可控）。
2. **D 區填色運算（385–415、446、473–478 等）**：非黑色填色 `rgbArgsToHex`
   與矩陣乘法 `mulMatrix` 未觸發；分隔線去重與路徑閉合分支部分未觸發。
   → 階段 2 搬 D 時同上；若要補測，pdf-builder 需先支援填色指令。
3. **M 區縮圖（3395–3415）**：`renderFirstPageThumbnail` canvas 路徑，
   test 環境（`MODE === 'test'`）主動回 null，屬已知缺口（規劃 §1.4 缺口 3）。
4. **N 區 topMargin 邊緣行（3710–3724）**：`split.topMarginItems` 非空路徑
   未被現有案例觸發；其餘為 metadata 標題、operatorList 失敗回退等防禦分支。
5. 其餘散布的單行多為防禦性回退/邊界條件（G/I/J/K/L 各區皆 >92%）。

## 對階段 1–3 的就緒判讀

- 階段 1（型別搬移）：就緒。C 區純型別，T3 快照護航交接面。
- 階段 2（葉模組 F/B/D/M/E）：F/M 就緒；**B、D 建議搬移前先補上述
  characterization，或明示接受純搬移風險**；E 的 production 載入分支
  （642–647）需在行為對齊 commit 中以差異表說明。
- 階段 3（中段 G/H/I/J/K）：就緒，各區 ≥92% 且 T3 中間層快照可定位差異。
- 階段 5（assembleBlocks）：L 區 99.0%，護欄充足（仍須逐刀驗證）。
