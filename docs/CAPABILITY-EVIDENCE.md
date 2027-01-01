# 能力證據彙總表（C-01…C-171，S10）

> 彙總日期：2027-01-01（S10 清理分支，基準 commit `551bc6a`）。
> 能力定義與保留方式/驗證分類引自《text-reader-CH-EN-文件處理流程-統合規劃.md》§2/§5
> （C-01…C-171 已凍結為 superset 驗收基準，D-08）；本表補上 S0–S10 實施後的實際證據位置。
>
> **驗證分類**：A corpus 黃金等價（硬斷言＋baseline）；B 單元/性質測試；
> C fake-IDB 整合測試；D fake API 契約測試（不真打 AI/TTS）；
> E 手動/裝置檢查；F 不可自動驗證（明示＋需使用者實際使用確認）。
>
> **誠實邊界（不假裝全覆蓋）**：
> - A 類證據是 corpus 13 個 public 案例的 baseline 鎖定整體輸出（blocks/sentences/spoken 明細）
>   ＋ case.json 硬斷言，**不是逐 C 編號各有一條專屬斷言**；private 案例缺席時覆蓋不完整
>   （測試會警告，見 `corpus/README.md` 覆蓋矩陣，矩陣中仍有明示缺口格）。
> - D 類全程 fake/錄製決策，**未真打 AI/TTS**；AI/TTS 真實品質屬 F 類。
> - E 類尚未在本機自動化執行，須依 `docs/RELEASE-NOTES.md` smoke 清單實跑勾選。
> - F 類逐項標於「F 類待使用者確認」欄，自動測試通過**不代表**該項已驗證。

| 編號 | 能力（摘要） | 落點 | 保留 | 驗證 | 證據位置 | F 類待使用者確認 |
|---|---|---|---|---|---|---|
| C-01 | 通行碼閘門：未解鎖只顯示 UnlockView；`POST /api/auth/verify` header 驗證，成功… | Acquire 前置閘門＋api 層 401 handler 不變 | 原 | D/E | `contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-02 | 啟動離線放行：有已存通行碼先載 IDB 再驗證；401 停解鎖畫面，其他錯誤（後端不可達）仍放行並提示離線瀏覽 | 啟動流程不變，status 衍生呈現 | 原 | D/E | `contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-03 | 貼上入口：選填標題＋textarea，空白報錯；不走範本指紋 | Acquire→txt adapter（probe 回無簽章） | 封 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口） | — |
| C-04 | 檔案入口：拖放＋accept 清單，單檔只取第一個；格式只看副檔名；`.markdown` 只能拖放；`.doc` 報錯… | Acquire 分派改 registry，副檔名規則複刻；大小邊界依 C-171 | 等 | B | `contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口） | — |
| C-05 | 公開連結入口：後端回 sourceFormat gdoc/url 決定路徑、原始檔存抓回 HTML、GDoc 權限提示 | Acquire fetch→html adapter，gdoc/url 判別不變 | 封 | A/D | corpus 黃金（13 public 案例 baseline＋硬斷言）；`contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口） | — |
| C-06 | 設定注入匯入：aiAssistEnabled/perPageClassify/templateFingerprintEn… | StageContext 政策參數，預設值不變 | 等 | B | `contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口） | — |
| C-07 | 匯入進度 stage 與錯誤呈現（對話框不可關閉、表單保留重試）；無 share_target/file_handler… | Acquire UI 契約不變；負能力維持 | 原 | E | `contracts.test.ts`/`s3-nonpdf.test.ts`/`server.test.ts`（閘門/入口）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-08 | txt 解碼 UTF-8 嚴格失敗改 Big5、去 BOM；上限 500,000 字（貼上同限） | txt adapter 內部 | 原 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-09 | txt 空行分段、裝飾線→noise、`parseSimpleHeading` 章/節/小數標題判定 | txt adapter＋cleaner 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-10 | txt 硬換行還原：CJK 接 CJK 不加空白、否則一空白 | txt adapter 內部 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-11 | md ATX 標題 L1–6、quote、清單 numbered＋nativeList、HR→noise、連結定義丟棄、… | md adapter 內部，負能力維持 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-12 | md 行內清理：圖片刪、連結留字、去反引號/粗斜/簡易 HTML | md adapter 內部 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-13 | md 未處理：frontmatter 變 body、表格管線保留、setext 不辨識（負能力）；同字數上限 | 維持未處理（Q-11 未含此項改善，維持現況） | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-14 | 標題推斷優先序；空 txt/md 建空文件無檢查（負能力，推論；Q-11 定案改空內容報錯，見 C-171） | adapter meta；空內容改報錯（C-171） | 增 | B | `parsers.test.ts` | — |
| C-15 | 共用 DOM 抽取器（html/docx/epub 共用）：跳過 script/style/nav/footer/asi… | html adapter 共用層，docx/epub 續用 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-16 | DOM 優先例外：footnote→footnote、目錄容器→逐項 toc、短 aside→sidenote | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-17 | DOM 語意映射 h1–h6/p/blockquote/figcaption/pre/清單/table 逐列「欄名：值」 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-18 | gdoc 不用 Readability 直抽 body；有效字元 0 報權限錯誤；不產範本簽章 | html adapter 分支，capabilities 宣告無範本 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-19 | url Readability＋DOM 抽取、byline→meta、尾端延伸閱讀整段 noise、正文 <120 字報… | html adapter＋probe 產 URL 簽章 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-20 | docx：`.doc`/OLE2 簽章擋下；mammoth 語意 HTML；註腳參照移除改 XML 擷取；全粗體短段升標… | docx adapter 內部雙軌不動 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-21 | docx XML 增益：樣式繼承鏈、outlineLvl 優先、樣式名對應角色、段落樣式指紋 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-22 | docx 原生編號還原寫回文字：中文大小寫/天干/地支/羅馬/字母 numFmt | 同上 | 原 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-23 | docx 註腳/尾註→footnote、core.xml→meta（泛用作者過濾）、無文字報錯；未讀頁首頁尾/文字方塊/… | 同上，錯誤包裝見 C-151 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-24 | epub DRM 偵測（字型混淆豁免）、缺 container/OPF 友善錯誤 | epub adapter 內部 | 原 | B | `parsers.test.ts` | — |
| C-25 | epub spine 逐章 DOM 抽取、pageNumber＝章序、缺章靜默跳過、無可讀章節報錯、dc:title | epub adapter，unitKind=chapter | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-26 | epub 目錄 nav 優先 NCX 次之、巢狀深度→level、目錄章強制 toc、標題相符 body 升 headi… | epub adapter 內部 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-27 | epub 分段：150,000 字預算切章節區間、先解析首段其餘 pending、樣本只取首段 | Segment 模型，150K 預算不變 | 等 | A/C | corpus 黃金（13 public 案例 baseline＋硬斷言）；`parsers.test.ts` | — |
| C-28 | glyph 擷取＋operatorList 輔助訊號（Fake Bold、非黑填色、分隔線、大圖）、字體粗細推斷 | PdfAdapter 內部凍結 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-29 | Tagged PDF struct tree 角色映射、書籤 outline hints，失敗靜默略過 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-30 | 掃描版偵測（全書 <30 字或平均每頁 <15 報不支援 OCR）；無文字頁/大圖頁僅標記 | Probe/Extract 內部，門檻不變 | 封 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-31 | 方向三路投票、verticalRatio ≥0.6 且欄群聚勝出才直排、字數加權多數決、永不回 mixed | PdfAdapter 內部凍結 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-32 | Recursive XY-Cut 切區域、subPage 連續性重排 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-33 | 橫排雙欄還原：中央溝偵測＋多重防誤判、跨欄頂標→左→右→底標順序 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-34 | 直排還原：欄序右→左、欄內上→下、注音小字過濾、段首縮排判段落 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-35 | 頁眉頁腳除噪（一）：獨立頁碼/目錄導引線/導覽列→noise 區塊不刪除 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-36 | 頁眉頁腳除噪（二）：跨頁重複訊號（≥3 頁且 ≥40%）、running header、循序頁碼槽位 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-37 | 組塊斷行合併：連字號修復、CJK 不加空白、跨噪聲橋接、跨頁句末不合併 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-38 | PDF 標題/樣式判定：字級粗體、對齊、弱色行、置中表格列正規化、主體字級 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-39 | PDF 細節訊號：上標註腳、寬間距遮罩、類別專屬行型 regex 群 | 同上 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-40 | 類別版面政策逐頁套用（雙欄/歌譜短行/簡報不跨頁/綱目模式/academic 濾 DOI 等） | policy 表原樣，Classify decision 注入 | 封 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-41 | PDF parser 內已結構化，finalize 跳過重跑 structureBlocks | ExtractResult.kind='structured' 型別明示 | 等 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-42 | PDF 分段：>100 頁先解析 1–100、每 100 頁 pending、sourceSha256、buffer 記… | Segment 模型，100 頁門檻不變 | 等 | A/C | corpus 黃金（13 public 案例 baseline＋硬斷言）；`pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-43 | PDF 分類樣本（前 3 非空頁 glyph ≤1,500 字）＋首頁縮圖（≤480px，失敗改純文字） | Probe 產出，PDF 內部擷取不動 | 封 | D | `pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-44 | PDF 範本簽章擷取（頁尺寸/字級/邊距/頁眉頁腳 token/Producer/編號標記） | Probe fingerprint，擷取邏輯不動 | 封 | B | `pdf.test.ts`（程式化真實 PDF bytes）＋`s7-pdf-encapsulation.test.ts` | — |
| C-45 | 五類互斥＋可逐頁；無規則分類器，來源 ai/fingerprint/user/default（Q-09 定案新增 spe… | Classify 階段，類別集合不變；categorySource 新增 specified（Q-09） | 增 | D | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | AI 分類品質 |
| C-46 | 非 PDF 決策序：指定＞URL 範本＞AI 整份＞prose；AI 失敗靜默 | ClassificationService policy 複刻 | 等 | D | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | AI 分類品質 |
| C-47 | PDF 決策序（parser 內）：續載指定＞範本（長 PDF 首段現況不比對；Q-03 定案修正為可比對）＞直接逐頁＞… | 同一服務、adapter 內呼叫點不變；長 PDF 首段改可比對範本（Q-03） | 增 | D | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | AI 分類品質＋範本真實命中率 |
| C-48 | 整份 AI 分類交界與樣本（前 20 區塊 ≤1,500 字）、信心無門檻 | Classify 服務內，樣本/無門檻不變 | 等 | D | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | AI 分類品質 |
| C-49 | 逐頁分類（每頁 ≤350 字、每批 ≤12 頁）、信心 <0.72 自適應升級、多數決文件類別、逐頁信心不顯示 | 同上，0.72 與多數決不變 | 等 | D | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | 逐頁分類品質 |
| C-50 | 範本比對：同 kind 且 confirmed、PDF 幾何門檻＋三選一訊號、URL 同站同路徑段、多筆取 hitCou… | matcher registry，門檻逐字複刻 | 等 | B | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | 範本真實命中/誤套率 |
| C-51 | 範本學習：ai/fingerprint 來源才記錄、累計 2 次 confirmed、衝突重置、AI 關不學習但可沿用 | TemplateLearningPolicy 參數不變 | 等 | B/C | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | 範本學習真實命中率 |
| C-52 | 範本停用（手動改類別立即失效）、命中只跳過 AI、徽章、本機儲存可刪不可編輯 | 同上＋UI 不變 | 等 | B/E | `classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | 範本沿用體感 |
| C-53 | 特徵偵測 9 項（bible_refs 66 卷驗證、footnotes、code、tables、numeric/lat… | Finalize 單一來源，偵測邏輯原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | — |
| C-54 | 特徵不驅動清理規則（feature 規則槽位為零），只影響朗讀選項（未啟用能力；Q-06 定案：逐條提案、corpus … | RuleContext 傳入；feature 規則逐條提案驗證後新增（Q-06），初始零條 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | — |
| C-55 | 分類下游影響（版面政策/規則組/結構政策/特徵捷徑/旗標上限/朗讀選項）；手動改類別整份覆寫、不能逐頁改（負能力） | decision 注入各階段 policy，影響面不變 | 等 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`classifier.test.ts`（fake classifier）＋`contracts.test.ts`＋`features-templates.test.ts` | — |
| C-56 | common.toc-leader 目錄導引線→toc | Structure 規則表原樣 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-57 | common.web-nav-noise 導覽列→noise | Structure 規則表原樣 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-58 | common.decorative-and-empty 裝飾線/無可朗讀文字→noise | Structure 規則表原樣 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-59 | common.caption-role 短圖表說明→caption | Structure 規則表原樣 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-60 | sheet_music.notation-noise 和弦/調號/簡譜→noise | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-61 | sheet_music.collapse-cjk-spaces 壓 CJK 空白（改 text） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-62 | sheet_music.meta-role 詞曲作者→meta | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-63 | academic.metadata-noise DOI/arXiv/收稿/通訊→noise | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-64 | slides.dedup-progressive-pages 動畫重複頁去重（前綴或重疊 ≥85%） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-65 | slides.strip-bullet-prefix 去條列符號（改 text） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-66 | bible_outline.copyright-noise 版權行→noise | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-67 | bible_outline.verse-role 讀經行→verse | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-68 | bible_outline.split-sidenote 破折號旁註拆 sidenote（切分 text） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-69 | non-outline.demote-short-list-headings 短序號清單降 body | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-70 | 規則框架：14 條宣告式、套用序 common→類別→feature→markTocSections、濾空白、重編 id… | Structure 階段，宣告式表保留 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-71 | markTocSections 目錄區段掃描（條目 ≥2、可跨頁、停止條件） | Structure 內原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-72 | ensureBibleHeadingSpaces 結構化前後各一次；規則階段可改 text（原文不改寫只約束 AI） | Structure 前後呼叫點不變 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-73 | 角色三層來源覆寫、13 種 role | Raw→Structured 型別承載，判定邏輯原模組 | 等 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-74 | 原生角色保護不參與編號辨認；預設跳過集合、noise 永不救回 | Structure＋Segment 政策不變 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-75 | 編號辨認 14 種 token＋前後文防誤判 | structure/numbering 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-76 | 編號層級推論（遞增重置/ilvl/數字深度建圖 DAG＋先驗權重、類別政策差異、群組抽樣） | structure 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-77 | 原生標題層級壓縮連續 1..K（上限 L6） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-78 | 視覺標題分層（樣式鍵分群 DAG 最長路徑）、樣式指紋合併/相容 | 同上，hints 配對化不改判定 | 等 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-79 | 假標題降級（無字母/裝飾/字級 <0.95 倍） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-80 | 定稿：anchor、品質旗標、styleState、layoutHints 整併進 style、UUID/初始欄位/pi… | Finalize 階段，anchor/旗標/styleState 不變；pipelineVersion 新版從 1 重起 | 等 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`cleaner-rules.test.ts`＋`structure.test.ts` | — |
| C-81 | 三端點同次依序 ai-clean→merge→hierarchy，無工作跳過 | Enrich job 三 step 順序不變 | 等 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | AI 整理品質 |
| C-82 | 觸發：開啟後自動一次、靠近未整理區段續跑、chunk 載入續跑、冷卻、手動按鈕、起始位置繞回、防重入/中止 | orchestrator 觸發器複刻現況 | 等 | D/E | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-83 | ai-clean 候選篩選（排除已檢查/使用者/規則確定者零 token、可疑散文啟發式） | Enrich step 內原邏輯 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | AI 整理品質 |
| C-84 | ai-clean 視窗（EPUB 1 章/PDF 20 頁/其他 60 區塊 5,000 字/候選 ≤120）、去重、短… | EnrichmentWindow capability 複刻 | 等 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-85 | ai-clean 交界（預覽 50＋前文尾 25 字）與 0.72 門檻套用矩陣（含信心缺失視同有信心） | step 內原邏輯，門檻不變 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | AI 整理品質 |
| C-86 | merge 候選（未句末結尾、相鄰頁、樣式相容、排除角色、未評估；接縫各 40 字） | 同上 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-87 | merge 套用（≥0.72 才合併、確定性拼接、刪 next、鏈式、異角色清 aiChecked、mergeCheck… | 同上；拆分由區塊編輯補上（C-162） | 增 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | AI 合併品質 |
| C-88 | hierarchy 候選與抽樣（heading 60/numbered 80 上限、群組信心加權多數決過半） | 同上 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-89 | hierarchy 交界（前 50 字＋styleHint）與套用、heading/numbered 分兩次存檔 | 同上 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | AI 層級品質 |
| C-90 | AI 全域序列化佇列（分類同佇列、PUA 除外）、token 估計分批（≤40 筆/≤4,500 tokens）、40K… | api 層不變，enrichment 共用 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-91 | 僅 RATE_LIMITED 重試 2 次（15s/30s 與 Retry-After 取大、夾限 1–120 秒）、倒… | 同上 | 原 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-92 | 原文不改寫落實：決策型別無 text、只改角色/層級/旗標、預覽截斷、merge 前端拼接、user 指定跳過、非法值過… | 決策型別形式化，套用邏輯原樣 | 增 | D/B | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-93 | 漸進保存與降級分層（clean 失敗停後續、merge 失敗續 hierarchy、hierarchy 失敗保留規則、無… | job step outcome 語意複刻 | 等 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-94 | restoreRuleRoles 回規則角色、清 AI 欄位、aiAutoPaused；覆寫 user 角色不清 ove… | Rebuild 路徑；有 user 修正時提示二選一（C-168） | 增 | D | `ai-pipeline.test.ts`＋`s4-enrichment.test.tsx`（fake API） | — |
| C-95 | 句子納入政策（只含朗讀句、政策救回 code/footnote/toc/meta、user 跳過與 noise 永不納入… | Segment 階段原邏輯 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-96 | 終止符切分（中英標點含分號、連續合併、閉合引號黏著） | sentences 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-97 | span 標註區間保護不切 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-98 | 英文句點保護（小數/版本/清單/縮寫/單字母/domain） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-99 | 長句再切（CJK 220/英文 450/UTF-8 4,500 bytes、不切 span/surrogate） | 同上，門檻不變 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-100 | 語言判定（主語言 CJK ≥20%、逐句 auto/document_primary 兩模式） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-101 | 預估時長、空句丟棄、歌譜副歌重複插入 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-102 | 四段管線政策→標註→渲染→聲線/tier/SSML；prepareSentenceSpeech 入口與 null 跳句；… | 下游維持不變 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-103 | 政策解析 ReadingProfile（逐頁類別、特徵、設定、詞典；聖經啟用條件、出處略過預設、URL/註腳永遠略過） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-104 | 角色政策 preset full/focused/skim、單角色覆寫、announce 提示語、skip 空 spok… | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-105 | 朗讀選項註冊表 15 項（適用條件與放置位置） | 同上 | 原 | B/E | `sentences-speech.test.ts`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-106 | 韻律表（標題停頓/速度/音高、段末、類別覆寫、對白/報頁碼微調） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-107 | span 7 種與 priority、先濾 keep 再貪婪解重疊 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-108 | 渲染前綴（報頁碼/副歌/讀經/綱目序號展開）、SpanEdit 差異、billableChars 計費口徑 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-109 | 聖經展開冒號式（66 卷、詩篇用「篇」、跨章、章數上限） | cleaner 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-110 | 聖經展開中文章節串＋左邊界防誤判、全名式辨識 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-111 | 出處略過智慧保留標點；破折號出處寫死 keep 照唸（掃描器未啟用） | 政策不變（啟用需確認） | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-112 | 長 URL 與註腳標記永遠略過無設定可關 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-113 | 口語正規化（NT$/電話/版本/耗時/比分/評分/羅馬序數/2000 年/單位/代碼/千分位/參→三）；無日期/百分比/… | normalizer 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-114 | 發音詞典內建 5 條＋使用者 replace/phoneme/sub、scope、優先序；無注音（負能力） | lexicon 原模組 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-115 | 詞典三 action 分流、聖經展開後補套 replace | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-116 | PUA 偵測（BMP 私用區、rawText 統計、上下文組裝） | Enrich pua job 內原邏輯 | 原 | A/D | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-117 | PUA AI 辨識（自動觸發、先套建議、每批 ≤20、接觸圖 PNG、glyphMap 可逆套用、user 確認不覆蓋、… | 同上，觸發與批次不變 | 等 | D | `sentences-speech.test.ts` | PUA 字形辨識品質 |
| C-118 | PUA 未對映降級（空白/300ms break、整句 PUA 跳句、橫幅提示） | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | — |
| C-119 | 聲線切換（整句單位、announce/對白/語言優先序、languageCode 回退、對白判定） | speech 維持不變 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | 聲線切換聽感 |
| C-120 | tier 推斷與 SSML 能力（Chirp 剝 pitch/volume）、節點樹/跳脫/良構驗證、純文字模式省字元 | 同上 | 原 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`sentences-speech.test.ts` | TTS 聽感/SSML 韻律 |
| C-121 | 播放狀態機（布林組合）、null 跳句、高亮先行、靜音 WAV 解鎖 audio、ended 自動下一句 | player 維持不變 | 原 | B/E | `player.test.ts`（adapters 注入假件）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | 真實裝置播放 |
| C-122 | generation 競態守衛 | 同上 | 原 | B | `player.test.ts`（adapters 注入假件） | — |
| C-123 | inFlight 去重＋AbortController、adapters 全注入 | 同上 | 原 | B | `player.test.ts`（adapters 注入假件） | — |
| C-124 | 預取（預設 2、上限 3、不可唸跳過不遞補、錯誤延後浮現） | 同上，參數不變 | 原 | B | `player.test.ts`（adapters 注入假件） | — |
| C-125 | 音訊快取鍵 SHA-256（voice／ssmlEnabled／content）跨文件共用、倍速不重合成、先寫快取才播放 | 同上，鍵公式不變；重合成清理依 C-170 | 原 | B/C | `player.test.ts`（adapters 注入假件） | — |
| C-126 | LRU 200 MiB、命中更新 lastAccessedAt、刪文件連帶清音訊、用量統計/全清 | storage 門面後原邏輯 | 等 | C | `player.test.ts`（adapters 注入假件） | — |
| C-127 | 進度/高亮同步、開始播放即寫進度、暫停續播不重合成、跳句往後找 | 同上；進度改語意錨點、index 僅快取（C-165） | 增 | C/E | `player.test.ts`（adapters 注入假件）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-128 | 睡眠定時（15/30/45/60/本章結束）、Media Session、倍速即時調整 | player 維持不變 | 原 | E | `player.test.ts`（adapters 注入假件）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | 鎖屏/Media Session 裝置行為 |
| C-129 | 播放錯誤矩陣（配額/401/合成/解碼/自動播放被擋各自呈現與停留行為、TTS 不重試） | 同上 | 原 | D/E | `player.test.ts`（adapters 注入假件）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-130 | IDB reader-db v3 七 store（現況；Q-14 定案乾淨重設新 schema）＋通行碼 localSt… | 新 schema 乾淨重設（Q-14），store 依 §6 設計 | 等 | C | `storage.test.ts`（fake-indexeddb） | — |
| C-131 | 儲存分塊（>120、PDF 10 頁/EPUB 1 章/其他 60、句子分配、inline 互轉；Q-07 定案取消，改… | 取消，改摘要＋完整文件兩層（Q-07）；書架效能由摘要層保留 | 增 | C | `storage.test.ts`（fake-indexeddb） | — |
| C-132 | 書架摘要與 hydrate、防摘要覆寫 throw（只驗空；新設計摘要/完整文件分 store，防呆由型別與 store… | Summary/Full 分 store＋型別分離，防呆 throw 消滅 | 增 | B/C | `storage.test.ts`（fake-indexeddb） | — |
| C-133 | 分段解析與儲存分塊兩套機制、pending 回寫 id 前綴、mergeChunk、自動續載（新設計只剩分段解析一套分段… | 只剩 Segment 分段解析，顯式引用；續載邏輯原樣 | 等 | A/C | corpus 黃金（13 public 案例 baseline＋硬斷言）；`storage.test.ts`（fake-indexeddb） | — |
| C-134 | 原始檔保存/清除、三種 SHA 語意、持久化儲存請求 | Persist 階段原樣 | 原 | C | `storage.test.ts`（fake-indexeddb） | — |
| C-135 | 局部寫入防誤刪（commitLoadedChunk、updateDocumentProgress） | 進度只寫摘要層、segment commit 專用路徑保留 | 等 | C | `storage.test.ts`（fake-indexeddb） | — |
| C-136 | settings v3 遷移（現況；新 schema settingsVersion 從 1 重起，未來遷移只補缺省永不… | 新 schema 直接設計；設定遷移只補缺省（Q-19） | 等 | B/C | `storage.test.ts`（fake-indexeddb） | — |
| C-137 | 匯入保存順序與中途失敗無補償（推論） | Persist 順序不變；失敗顯示提示（C-167），補償機制未確認維持不做 | 原 | C | `storage.test.ts`（fake-indexeddb） | — |
| C-138 | await vs fire-and-forget 分工、無統一儲存錯誤 UI（Q-04 定案：分類與儲存失敗顯示非阻斷提… | 先複刻，錯誤通道統一；儲存失敗可見（C-167） | 等 | C/E | `storage.test.ts`（fake-indexeddb）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-139 | pipelineVersion=6 寫入/比對/badge 語意、舊 role 遷移（現況；新版 pipelineVer… | freshness 衍生；寫入點不變、編輯不升版（Q-08）、版號從 1 重起 | 等 | B | `storage.test.ts`（fake-indexeddb） | — |
| C-140 | full 重新分析（重解析、現況不重跑 AI 且遺失 glyph/AI 資產；Q-12/Q-17 定案資產保全＋AI 決… | Reanalyze 重入新流程，資產保全補全（§6.3，Q-17）；區塊編輯消失二次確認（Q-10） | 增 | A/C | corpus 黃金（13 public 案例 baseline＋硬斷言）；`document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx` | — |
| C-141 | overrides anchor 轉移（精準/前綴/未命中現況靜默丟失；Q-17 定案未命中全進 unmatched 不… | anchor 模糊比對原樣（Q-12）；未命中全進 unmatched 不靜默（Q-17） | 增 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx` | — |
| C-142 | rules_only 重新分析、兩入口、刪除競態丟棄、同 id 覆寫 | Reanalyze 兩模式保留 | 等 | A | corpus 黃金（13 public 案例 baseline＋硬斷言）；`document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx` | — |
| C-143 | 使用者編輯操作清單；無改標題/增刪拆合 block/調序（負能力；Q-10 定案新增/刪除/拆分納入規劃，見 C-160… | 既有操作集保留＋區塊新增/刪除/拆分（C-160…C-162）；改標題/調序維持不做 | 增 | E | `document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-144 | 編輯收斂路徑（anchor 固定、patch 清理、overrides upsert、rebuild、先 UI 後 sa… | Rebuild/Commit 原路徑 | 等 | B/E | `document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-145 | rebuildDocument 唯一收斂點及其不重算範圍 | 階段 9 實作保留 | 原 | A/B | corpus 黃金（13 public 案例 baseline＋硬斷言）；`document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx` | — |
| C-146 | 刪除（確認 dialog、deletedDocIdsRef session 防寫回（Q-08 定案改 tombstone… | 原樣＋tombstone 持久化（C-166） | 增 | C | `document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx` | — |
| C-147 | 再次開啟（啟動載入、開書競態防護、句子重建回寫、進度 index 語意（Q-15 定案改語意錨點，見 C-165）、re… | 摘要書架＋開書載完整文件；進度錨點恢復（C-165） | 等 | C/E | `document-lifecycle.test.ts`＋`s6-asset-preservation.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-148 | 分類失敗降級矩陣（四種路徑各異、現況全程無提示；Q-04 定案分類失敗顯示非阻斷提示） | 降級政策表逐項複刻；分類失敗改提示（C-167） | 增 | D | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-149 | 靜默降級（縮圖、缺章、輔助資訊、範本不阻擋主流程） | 同上，記錄 degradations；次要降級維持靜默（Q-04） | 等 | D | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-150 | AI 整理失敗降級（重試、已存保留、冷卻、三端點分層） | job step outcome 複刻 | 等 | D | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-151 | 匯入錯誤分級（友善錯誤 vs 函式庫原始錯誤；Q-11 定案全格式友善訊息、原始錯誤保留 console） | PipelineError 包裝；全格式友善訊息（C-171） | 增 | B/E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-152 | 儲存/開書靜默失敗（現況無提示不 rollback；Q-04 定案儲存失敗顯示非阻斷提示；chunk 缺失問題隨儲存分塊… | 儲存失敗改提示（C-167）；開書載入失敗明確報錯 | 增 | C | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-153 | 播放失敗停在該句（見 C-129） | player 不變 | 原 | D | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-154 | PUA 失敗降級（橫幅、停頓帶過、手動填、不重試） | enrich job 不變 | 原 | D | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice） | — |
| C-155 | 解鎖/啟動降級（失效回解鎖、離線放行、無通行碼卡住） | 啟動流程不變 | 原 | E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-156 | Service Worker App Shell 快取、navigateFallback 排除 /api/、autoUp… | 建置設定不變 | 原 | E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-157 | Manifest（名稱/standalone/theme/lang/icons；無 share_target/file_… | 不變 | 原 | E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-158 | 離線邊界（讀書庫/聽快取；新合成與 AI 需連線；無背景同步/推播；本機檔案不上傳） | 不變 | 原 | E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-159 | 持久化請求、離線可聽 badge 語意（至少一筆快取） | 不變 | 原 | E | `s3-nonpdf.test.ts`/`s4-enrichment.test.tsx`/`quickwins.test.tsx`（降級/notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-160 | 區塊新增：使用者可在任意位置新增句子區塊（角色/文字自訂） | Rebuild/Commit＋origin 標記；重新分析消失二次確認 | 增 | B/E | `s8-block-edit-export.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-161 | 區塊刪除：使用者可刪除區塊（與「跳過」並存，刪除即移除） | 同上 | 增 | B/E | `s8-block-edit-export.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-162 | 區塊拆分：含 AI 合併區塊拆回；拆分點由使用者指定 | 同上，含 AI 合併拆回 | 增 | B/E | `s8-block-edit-export.test.tsx`；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-163 | 書架匯出：文件內容與結構、進度、設定、詞典、範本匯出為單一檔案（原始檔/音訊快取原則不含） | Persist 讀取＋序列化，附格式版本 | 增 | C | `s8-block-edit-export.test.tsx` | — |
| C-164 | 書架匯入：匯出檔還原書架（備份/換裝置） | 驗證版本/形狀後寫入 | 增 | C | `s8-block-edit-export.test.tsx` | — |
| C-165 | 進度語意錨點：block anchor＋句序＋句子 hash，index 僅快取 | 摘要層儲存，恢復映射 | 增 | B/C | `storage.test.ts`＋`document-lifecycle.test.ts` | — |
| C-166 | 刪除 tombstone 持久化：背景寫入前查 tombstone，防刪除後復活 | 獨立 store，背景寫入前查 | 增 | C | `storage.test.ts`＋`document-lifecycle.test.ts` | — |
| C-167 | 降級提示：分類與儲存失敗顯示非阻斷提示，其他次要降級維持靜默 | degradations[] 驅動非阻斷提示 | 增 | D/E | `s3-nonpdf.test.ts`＋`s7-pdf-encapsulation.test.ts`（notice）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-168 | 還原二選一：有 user 修正時提示「完全覆蓋／保留 user 修正」（預設保留，顯示修正處數）；套不回去者進 unma… | 還原前偵測 user 修正處數 | 增 | B/E | `s4-enrichment.test.tsx`（還原二選一）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |
| C-169 | AI 決策完全一致保留：重新分析後位置（頁/章）＋正規化全文＋重複出現序號三者全同才套用舊 AI 決策；合併需組成序列整… | Reanalyze 比對規格（§4.8） | 增 | A/D | corpus 黃金（13 public 案例 baseline＋硬斷言）；`s6-asset-preservation.test.tsx` | — |
| C-170 | speech 重合成原則：重新整理/分析後只依設定預跑朗讀定位後 N 句；定位前快取完全一致保留、不一致直接丟棄 | 預跑定位後 N 句＋快取清理 pass | 增 | B/C | `s6-asset-preservation.test.tsx`/`player.test.ts` | — |
| C-171 | 輸入邊界統一：空內容全格式報錯不建文件；txt/md/docx/網頁硬上限；PDF/EPUB 軟警告不硬擋（提示儲存佔用… | Acquire/adapter inputLimit policy | 增 | B/E | `s3-nonpdf.test.ts`＋`s7-pdf-encapsulation.test.ts`（輸入邊界）；手動：`docs/RELEASE-NOTES.md` smoke 清單 | — |

## F 類彙總（需使用者實際使用確認，自動測試不冒充）

- **AI 分類/整理品質**（C-45…C-49、C-81、C-83、C-85、C-87、C-89）：以真實文件匯入，
  檢查類別判定、AI 整理後角色/層級/合併是否合理；Vision 429 降級提示是否可理解（D-01）。
- **範本真實命中率**（C-47、C-50…C-52）：同來源文件重複匯入是否正確沿用、是否誤套。
- **PUA 字形辨識品質**（C-117）：造字文件辨識建議是否正確。
- **TTS 聽感**（C-119、C-120）：中英切換、對白聲線、標題停頓/韻律是否自然。
- **真實裝置行為**（C-121、C-128）：手機自動播放、鎖屏控制、Media Session、睡眠定時。

## 驗證指令（S10 實跑結果見 RELEASE-NOTES）

```bash
npm run typecheck && npm run lint && npm test && npm run corpus
```

baseline 更新紀律（Q-18）：先跑 corpus 產出差異報告逐項人審，未分類差異＝失敗，
禁止無腦更新；shadow 永不真打 AI/TTS、不寫 IDB。
