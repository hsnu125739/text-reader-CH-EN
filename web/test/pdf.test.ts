import { describe, expect, it } from 'vitest';
import { isTocLeaderLine } from '../src/core/clean/predicates';
import { cleanTextForSpeech } from '../src/core/speech/speech-text';
import {
  parseLocalFile,
} from '../src/app/orchestrator';
import { selectCrossPageMergePairs } from '../src/core/ai-decisions';
import { PipelineError } from '../src/domain/errors';
import { parsePdfFile } from '../src/parsers/pdf';
import { buildPdfBytes, type PdfPageSpec, type PdfTextDrawOp } from './pdf-builder';

function makeFile(buffer: ArrayBuffer, name: string, type = 'application/pdf'): File {
  return new File([buffer], name, { type });
}

describe('PDF 智慧解析與中文直／橫排還原（真實 PDF 二進位測試）', () => {
  it('阻擋純圖片／空白掃描版 PDF 並提示不支援 OCR', async () => {
    const emptyPdf = buildPdfBytes([{ ops: [] }, { ops: [] }]);
    // D-P4：掃描偵測拋 PipelineError（友善訊息＋錯誤碼），不再是裸 Error
    const err = await parsePdfFile(emptyPdf, 'scanned.pdf').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect(err).toMatchObject({ code: 'EMPTY_CONTENT', stage: 'extract' });
    expect((err as Error).message).toMatch(/OCR|掃描/);

    // 總字數 < 30（僅少量雜訊字元）亦應阻擋
    const sparsePdf = buildPdfBytes([
      {
        ops: [{ text: 'Page 1', x: 280, y: 40, fontSize: 10 }],
      },
      {
        ops: [{ text: 'Page 2', x: 280, y: 40, fontSize: 10 }],
      },
    ]);
    await expect(parsePdfFile(sparsePdf, 'almost-empty.pdf')).rejects.toThrow(/OCR|掃描/);
  });

  it('橫排雙欄英文 PDF：跨欄頂標最前、左欄完整讀完再接右欄，且修復行尾連字號', async () => {
    const ops: PdfTextDrawOp[] = [
      // 跨欄頁頂標題（橫跨中央空白溝）
      {
        text: 'Annual Technical Review of Distributed Systems',
        x: 72,
        y: 740,
        fontSize: 18,
        font: 'bold',
      },
      // 左欄（x = 72，寬度約 180pt，y 由 680 往下到 200）
      { text: 'Left column opens with infor-', x: 72, y: 680, fontSize: 11 },
      { text: 'mation about the first system', x: 72, y: 662, fontSize: 11 },
      { text: 'architecture and design goals.', x: 72, y: 644, fontSize: 11 },
      { text: 'Left paragraph two continues', x: 72, y: 580, fontSize: 11 },
      { text: 'down the left side steadily.', x: 72, y: 562, fontSize: 11 },
      { text: 'Left column bottom line ends', x: 72, y: 260, fontSize: 11 },
      { text: 'before moving to the right.', x: 72, y: 242, fontSize: 11 },
      // 右欄（x = 340，中間空白溝約 80pt >> 2.2 * 11 = 24.2pt）
      { text: 'Right column begins after all', x: 340, y: 680, fontSize: 11 },
      { text: 'left column text has finished.', x: 340, y: 662, fontSize: 11 },
      { text: 'Right side also tests commu-', x: 340, y: 580, fontSize: 11 },
      { text: 'nication reliability at scale.', x: 340, y: 562, fontSize: 11 },
      { text: 'Right column final concluding', x: 340, y: 260, fontSize: 11 },
      { text: 'remark closes this document.', x: 340, y: 242, fontSize: 11 },
    ];

    const pdfBytes = buildPdfBytes([{ ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'two-col.pdf'));

    expect(doc.detectedLayout).toBe('horizontal');

    const activeTexts = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    const fullText = activeTexts.join('\n');

    // 確認頂標最前，左欄完整出現在右欄之前
    expect(doc.blocks[0].role).toBe('heading');
    expect(doc.blocks[0].level).toBe(1);
    expect(doc.blocks[0].text).toContain('Annual Technical Review');

    const idxLeftStart = fullText.indexOf('Left column opens');
    const idxLeftEnd = fullText.indexOf('before moving to the right');
    const idxRightStart = fullText.indexOf('Right column begins');
    const idxRightEnd = fullText.indexOf('remark closes this document');

    expect(idxLeftStart).toBeGreaterThan(-1);
    expect(idxLeftEnd).toBeGreaterThan(idxLeftStart);
    expect(idxRightStart).toBeGreaterThan(idxLeftEnd);
    expect(idxRightEnd).toBeGreaterThan(idxRightStart);

    // 確認英文行尾連字號修復
    expect(fullText).toContain('information');
    expect(fullText).not.toContain('infor-');
    expect(fullText).toContain('communication');
    expect(fullText).not.toContain('commu-');
  });

  it('跨頁重複頁首／頁尾與獨立頁碼標記為 noise 且 skipped: true', async () => {
    const pages = [1, 2, 3, 4].map((p) => ({
      ops: [
        // 頂部 10%（y = 750 / 792 = 94.7%）重複頁首
        { text: `Engineering Handbook - Chapter ${p}`, x: 72, y: 750, fontSize: 10 },
        // 中間正文
        {
          text: `Page ${p} main body discusses reliable audio caching and clean layout parsing.`,
          x: 72,
          y: 620,
          fontSize: 12,
        },
        {
          text: `Additional narrative sentence number ${p} ensures enough text per page.`,
          x: 72,
          y: 590,
          fontSize: 12,
        },
        // 底部 10%（y = 40 / 792 = 5.0%）各式頁碼與重複頁尾
        {
          text:
            p === 1
              ? '- 1 -'
              : p === 2
                ? '2 / 4'
                : p === 3
                  ? 'Page 3'
                  : '4',
          x: 280,
          y: 40,
          fontSize: 10,
        },
      ],
    }));

    const pdfBytes = buildPdfBytes(pages);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'headers-footers.pdf'));

    const noiseBlocks = doc.blocks.filter((b) => b.role === 'noise');
    expect(noiseBlocks.length).toBeGreaterThanOrEqual(8);
    expect(noiseBlocks.every((b) => b.skipped)).toBe(true);

    const activeJoined = doc.sentences.map((s) => s.text).join(' ');
    expect(activeJoined).not.toContain('Engineering Handbook');
    expect(activeJoined).not.toContain('- 1 -');
    expect(activeJoined).not.toContain('2 / 4');
    expect(activeJoined).toContain('reliable audio caching');
  });

  it('中文直排 PDF：自動判定 vertical 並依右至左、上至下精確還原閱讀順序', async () => {
    // 兩首絕句共 4 欄直排，刻意在兩首間留大欄距（分段）且串流以左→右寫入以證明還原依賴真實座標而非串流順序
    const columnDefs = [
      { x: 500, text: '春眠不覺曉處處聞啼鳥' },
      { x: 465, text: '夜來風雨聲花落知多少' },
      // 大欄距（465 - 375 = 90 >> 1.8 * 35 = 63）→ 插入段落邊界
      { x: 375, text: '床前明月光疑是地上霜' },
      { x: 340, text: '舉頭望明月低頭思故鄉' },
    ];

    const ops: PdfTextDrawOp[] = [];
    // 刻意以由左至右的順序寫入串流，檢驗右至左排序還原
    for (const col of [...columnDefs].reverse()) {
      Array.from(col.text).forEach((ch, rowIdx) => {
        ops.push({
          text: ch,
          x: col.x,
          y: 700 - rowIdx * 22,
          fontSize: 16,
          font: 'cjk',
        });
      });
    }

    const pdfBytes = buildPdfBytes([{ ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'vertical-poem.pdf'));

    expect(doc.detectedLayout).toBe('vertical');
    expect(doc.primaryLang).toBe('zh');

    const activeTexts = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    expect(activeTexts).toEqual([
      '春眠不覺曉處處聞啼鳥夜來風雨聲花落知多少',
      '床前明月光疑是地上霜舉頭望明月低頭思故鄉',
    ]);
  });

  it('字級眾數標題偵測（h1 / h2 / h3）與混排偵測（mixed）', async () => {
    // Page 1: 橫排含字級眾數 12pt 正文 + 18pt h1 + 15pt h2 + 13.5pt 章節樣式 h3
    const page1Ops: PdfTextDrawOp[] = [
      { text: 'Main Document Title', x: 72, y: 720, fontSize: 18, font: 'bold' },
      { text: 'Section Overview', x: 72, y: 680, fontSize: 15, font: 'bold' },
      { text: '1.1 Core Architecture', x: 72, y: 645, fontSize: 13.5, font: 'bold' },
      {
        text: 'This is the main body paragraph written at the standard twelve point font size.',
        x: 72,
        y: 610,
        fontSize: 12,
      },
      {
        text: 'It contains plenty of normal body characters so twelve point clearly wins the mode.',
        x: 72,
        y: 590,
        fontSize: 12,
      },
      {
        text: 'Another body sentence confirms that headings stand out cleanly by relative font ratio.',
        x: 72,
        y: 570,
        fontSize: 12,
      },
    ];

    // Page 2: 直排中文頁
    const verticalCols = ['山重水複疑無路柳暗花明', '又一村莊風景秀麗迷人'];
    const page2Ops: PdfTextDrawOp[] = [];
    [480, 440].forEach((colX, idx) => {
      Array.from(verticalCols[idx]).forEach((ch, r) => {
        page2Ops.push({
          text: ch,
          x: colX,
          y: 700 - r * 22,
          fontSize: 12,
          font: 'cjk',
        });
      });
    });

    const pdfBytes = buildPdfBytes([{ ops: page1Ops }, { ops: page2Ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'mixed-headings.pdf'));

    expect(doc.detectedLayout).toBe('horizontal');
    const rolesByText = new Map(doc.blocks.map((b) => [b.text, [b.role, b.level]]));
    expect(rolesByText.get('Main Document Title')).toEqual(['heading', 1]);
    expect(rolesByText.get('Section Overview')).toEqual(['heading', 2]);
    expect(rolesByText.get('1.1 Core Architecture')).toEqual(['heading', 3]);
  });

  it('歌譜 PDF：寬字距不誤判雙欄、濾除和弦與調號、跨和弦接回斷詞且段首標記分段', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: 'Song Title', x: 180, y: 780, fontSize: 20, font: 'bold' },
      { text: 'G 大調 3/4', x: 46, y: 748, fontSize: 12, font: 'cjk' },
      // 第一行和弦 + 歌詞（刻意在兩側留空白並加中文延續逗號）
      { text: 'G', x: 61, y: 720, fontSize: 11 },
      { text: 'D', x: 181, y: 720, fontSize: 11 },
      { text: 'Em', x: 301, y: 720, fontSize: 11 },
      { text: 'Bm', x: 421, y: 720, fontSize: 11 },
      { text: '（一）神 渴 望，', x: 40, y: 695, fontSize: 12, font: 'cjk' },
      { text: '神 人 聯 結 豐 無', x: 300, y: 695, fontSize: 12, font: 'cjk' },
      // 第二行和弦 + 延續歌詞
      { text: 'C', x: 61, y: 665, fontSize: 11 },
      { text: 'Am', x: 301, y: 665, fontSize: 11 },
      { text: '比。', x: 40, y: 640, fontSize: 12, font: 'cjk' },
      // 第二段段首標記強制分段
      { text: '（副）脫世界，', x: 40, y: 590, fontSize: 12, font: 'cjk' },
      { text: '進美地。', x: 300, y: 590, fontSize: 12, font: 'cjk' },
    ];

    const pdfBytes = buildPdfBytes([{ ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'song.pdf'), undefined, {
      category: 'sheet_music',
    });

    expect(doc.category).toBe('sheet_music');
    expect(doc.detectedLayout).toBe('horizontal');
    const active = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    const noise = doc.blocks.filter((b) => b.skipped && b.role === 'noise').map((b) => b.text);

    expect(active).toEqual([
      'Song Title',
      '（一）神渴望，神人聯結豐無比。',
      '（副）脫世界，進美地。',
    ]);
    expect(noise.some((t) => t.includes('G 大調'))).toBe(true);
    expect(noise.some((t) => t === 'G D Em Bm')).toBe(true);
    expect(noise.some((t) => t === 'C Am')).toBe(true);

    // 關閉 AI（prose 通用規則）時不套用樂譜專屬規則，不濾除和弦、不壓縮字間空白
    const proseDoc = await parseLocalFile(makeFile(pdfBytes, 'song.pdf'), undefined, {
      category: 'prose',
    });
    expect(proseDoc.category).toBe('prose');
    expect(proseDoc.blocks.some((b) => !b.skipped && b.text.includes('G 大調'))).toBe(true);
  });

  it('簡報講義（slides）：保留短條列行不硬合併，並移除行首孤立符號', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: 'Project Roadmap', x: 72, y: 740, fontSize: 20, font: 'bold' },
      { text: '• Milestone one core setup', x: 72, y: 690, fontSize: 12, font: 'cjk' },
      { text: '• Milestone two PDF parser', x: 72, y: 670, fontSize: 12, font: 'cjk' },
      { text: '• Milestone three PWA release', x: 72, y: 650, fontSize: 12, font: 'cjk' },
    ];
    const pdfBytes = buildPdfBytes([{ ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'slides.pdf'), undefined, {
      category: 'slides',
    });
    expect(doc.category).toBe('slides');
    const active = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    expect(active).toEqual([
      'Project Roadmap',
      'Milestone one core setup',
      'Milestone two PDF parser',
      'Milestone three PWA release',
    ]);
  });

  it('簡報講義（slides）：逐頁字級標題、問句標題、表格置中標籤歸位與純圖片頁紀錄', async () => {
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: 'Slide One Title', x: 72, y: 740, fontSize: 30, font: 'bold' },
          { text: 'Why is this heading a question?', x: 72, y: 690, fontSize: 22, font: 'bold' },
          { text: 'Body row one explains context without', x: 160, y: 620, fontSize: 14 },
          { text: '2:7', x: 60, y: 608, fontSize: 14 },
          { text: 'ending yet on the first wrapped line.', x: 160, y: 596, fontSize: 14 },
          { text: '2:8 Next row stays intact on one line.', x: 60, y: 560, fontSize: 14 },
        ],
      },
      // 第 2 頁為純圖片空白頁（無文字層）
      { ops: [] },
      // 第 3 頁全頁超大字體（不得稀釋第 1 頁標題字級）
      {
        ops: [
          { text: 'Huge hymn text line one dominates global mode', x: 72, y: 700, fontSize: 48 },
          { text: 'Huge hymn text line two dominates global mode', x: 72, y: 630, fontSize: 48 },
          { text: 'Huge hymn text line three dominates global mode', x: 72, y: 560, fontSize: 48 },
        ],
      },
    ]);

    const doc = await parseLocalFile(makeFile(pdfBytes, 'deck.pdf'), undefined, {
      category: 'slides',
    });

    expect(doc.title).toBe('Slide One Title');
    expect(doc.skippedImagePages).toEqual([2]);
    const rolesByText = new Map(doc.blocks.map((b) => [b.text, b.role]));
    expect(rolesByText.get('Slide One Title')).toBe('heading');
    expect(rolesByText.get('Why is this heading a question?')).toBe('heading');
    expect(
      doc.blocks.some(
        (b) => b.text === '2:7 Body row one explains context without ending yet on the first wrapped line.'
      )
    ).toBe(true);
  });

  it('經文綱目（bible_outline）：封面獨立、階層大中點合併、附經文獨立分塊且過濾版權行', async () => {
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: '二○二六年訓練信息綱目', x: 180, y: 720, fontSize: 16, font: 'cjk' },
          { text: '第七篇', x: 260, y: 695, fontSize: 16, font: 'cjk' },
          { text: '讀經：帖前二 1～12', x: 65, y: 660, fontSize: 11, font: 'cjk' },
          { text: '帖前 2:1 第一節經文內容。', x: 90, y: 640, fontSize: 11, font: 'cjk' },
          { text: '帖前 2:2 第二節經文前半；', x: 90, y: 620, fontSize: 11, font: 'cjk' },
          { text: '帖前 2:3 第三節經文內容。', x: 90, y: 600, fontSize: 11, font: 'cjk' },
          { text: '壹 牧養人第一行內容很長，我們需要將自己', x: 65, y: 570, fontSize: 13, font: 'cjk' },
          { text: '奉獻給主作信徒榜樣—帖後三 9：', x: 90, y: 550, fontSize: 13, font: 'cjk' },
          { text: '一 主耶穌是榜樣，祂享受父最豐富的恩典，', x: 90, y: 520, fontSize: 13, font: 'cjk' },
          { text: '而因父活著使父得榮耀─約六 57。', x: 115, y: 500, fontSize: 13, font: 'cjk' },
          { text: '1 使徒一面爭戰一面放膽講說—2 節。', x: 115, y: 470, fontSize: 13, font: 'cjk' },
          { text: '© 2026 Living Stream Ministry', x: 200, y: 120, fontSize: 10, font: 'cjk' },
        ],
      },
    ]);

    const doc = await parseLocalFile(makeFile(pdfBytes, 'outline.pdf'), undefined, {
      category: 'bible_outline',
    });

    expect(doc.category).toBe('bible_outline');
    expect(doc.title).toBe('二○二六年訓練信息綱目');

    const active = doc.blocks.filter((b) => !b.skipped);
    const noise = doc.blocks.filter((b) => b.skipped && b.role === 'noise');
    expect(noise.some((b) => b.text.includes('Living Stream Ministry'))).toBe(true);

    // 封面獨立不黏成一行
    expect(active[0].role).toBe('heading');
    expect(active[0].level).toBe(1);
    expect(active[0].text).toBe('二○二六年訓練信息綱目');
    expect(active[1].role).toBe('heading');
    expect(active[1].level).toBe(1);
    expect(active[1].text).toBe('第七篇');

    // 附經文各自獨立分塊且標記為 verse 角色（即使前一節以分號結尾也不併入）
    expect(active.some((b) => b.role === 'verse' && b.text === '帖前 2:2 第二節經文前半；')).toBe(true);
    expect(active.some((b) => b.role === 'verse' && b.text === '帖前 2:3 第三節經文內容。')).toBe(true);

    // 大點／中點／小點正確分級（level 1 / 2 / 3）且多行完整合併
    expect(
      active.some((b) => b.role === 'numbered' && b.level === 1 && b.text.includes('奉獻給主作信徒榜樣—帖後三 9：'))
    ).toBe(true);
    expect(
      active.some((b) => b.role === 'numbered' && b.level === 2 && b.text.includes('而因父活著使父得榮耀─約六 57。'))
    ).toBe(true);
    expect(
      active.some((b) => b.role === 'numbered' && b.level === 3 && b.text === '1 使徒一面爭戰一面放膽講說—2 節。')
    ).toBe(true);
  });

  it('多類別合併 PDF（逐頁判定）：sheet_music / slides / bible_outline 各自套用規則且不跨頁污染', async () => {
    const pdfBytes = buildPdfBytes([
      // 第 1 頁：歌譜
      {
        ops: [
          { text: 'G 大調 3/4', x: 46, y: 748, fontSize: 12, font: 'cjk' },
          { text: 'G', x: 61, y: 720, fontSize: 11 },
          { text: 'D', x: 181, y: 720, fontSize: 11 },
          { text: 'Em', x: 301, y: 720, fontSize: 11 },
          { text: '（一）神 渴 望 進 美 地。', x: 40, y: 695, fontSize: 12, font: 'cjk' },
        ],
      },
      // 第 2 頁：簡報（含超大字級，不應稀釋第 3 頁 bible_outline）
      {
        ops: [
          { text: 'Workshop Slides', x: 72, y: 720, fontSize: 36, font: 'bold' },
          { text: '• First bullet point', x: 72, y: 650, fontSize: 14, font: 'cjk' },
          { text: '• Second bullet point', x: 72, y: 620, fontSize: 14, font: 'cjk' },
        ],
      },
      // 第 3 頁：經文綱目
      {
        ops: [
          { text: '讀經：帖前二 1～12', x: 65, y: 700, fontSize: 11, font: 'cjk' },
          { text: '帖前 2:1 弟兄們親自曉得。', x: 90, y: 675, fontSize: 11, font: 'cjk' },
          { text: '壹 牧養人作榜樣—帖後三 9：', x: 65, y: 645, fontSize: 13, font: 'cjk' },
          { text: '© 2026 Living Stream Ministry', x: 200, y: 120, fontSize: 10, font: 'cjk' },
        ],
      },
    ]);

    const doc = await parseLocalFile(makeFile(pdfBytes, 'combined.pdf'), undefined, {
      classifyPages: async (samples) => {
        expect(samples.map((s) => s.pageNumber)).toEqual([1, 2, 3]);
        return {
          categories: {
            1: 'sheet_music',
            2: 'slides',
            3: 'bible_outline',
          },
          confidences: {
            1: 0.95,
            2: 0.88,
            3: 0.97,
          },
        };
      },
    });

    expect(doc.categorySource).toBe('ai');
    expect(doc.pageCategories).toEqual({
      1: 'sheet_music',
      2: 'slides',
      3: 'bible_outline',
    });
    expect(doc.pageCategoryConfidences).toEqual({
      1: 0.95,
      2: 0.88,
      3: 0.97,
    });

    const p1 = doc.blocks.filter((b) => b.pageNumber === 1);
    const p2 = doc.blocks.filter((b) => b.pageNumber === 2);
    const p3 = doc.blocks.filter((b) => b.pageNumber === 3);

    // 第 1 頁：和弦與調號濾除、空白壓縮
    expect(p1.some((b) => b.skipped && b.role === 'noise' && b.text.includes('G 大調'))).toBe(true);
    expect(p1.some((b) => b.skipped && b.role === 'noise' && b.text === 'G D Em')).toBe(true);
    expect(p1.some((b) => !b.skipped && b.text === '（一）神渴望進美地。')).toBe(true);

    // 第 2 頁：保留短條列並移除 bullet 前綴、標題辨識不受影響
    expect(p2.filter((b) => !b.skipped).map((b) => b.text)).toEqual([
      'Workshop Slides',
      'First bullet point',
      'Second bullet point',
    ]);
    expect(p2.find((b) => b.text === 'Workshop Slides')?.role).toBe('heading');

    // 第 3 頁：版權行濾除、附經文（verse）與大點 numbered L1 獨立保留
    expect(p3.some((b) => b.skipped && b.role === 'noise' && b.text.includes('Living Stream Ministry'))).toBe(true);
    expect(p3.some((b) => !b.skipped && b.role === 'verse' && b.text === '帖前 2:1 弟兄們親自曉得。')).toBe(true);
    expect(p3.some((b) => !b.skipped && b.role === 'numbered' && b.level === 1 && b.text === '壹 牧養人作榜樣—帖後三 9：')).toBe(true);
  });

  it('窄間距（~16pt）雙欄論文與左側 90° 旋轉 arXiv 浮水印隔離不誤殺正文', async () => {
    const ops: PdfTextDrawOp[] = [
      // 跨欄頂標
      { text: 'Deep Bidirectional Pre-training Paper', x: 100, y: 740, fontSize: 16, font: 'bold' },
      // 左欄（x=72, 寬度約 215 → 右緣約 287）
      { text: 'Left line one starts abstract cleanly.', x: 72, y: 660, fontSize: 11 },
      { text: 'Left line two continues left column.', x: 72, y: 642, fontSize: 11 },
      { text: 'Left line three reaches middle area.', x: 72, y: 624, fontSize: 11 },
      { text: 'Left line four finishes left side.', x: 72, y: 606, fontSize: 11 },
      // 右欄（x=305 → 欄間距約 18pt ≈ 1.6×，小於原本 2.2× 門檻）
      { text: 'Right line one begins after left.', x: 305, y: 660, fontSize: 11 },
      { text: 'Right line two continues right column.', x: 305, y: 642, fontSize: 11 },
      { text: 'Right line three keeps proper order.', x: 305, y: 624, fontSize: 11 },
      { text: 'Right line four ends right side.', x: 305, y: 606, fontSize: 11 },
    ];
    // 手動加入左側 90° 旋轉浮水印（pdfjs 讀到 isRotatedVertical: true）
    const bytes = buildPdfBytes([{ ops }]);
    const raw = Buffer.from(bytes).toString('latin1');
    const watermarkOp = '0 1 -1 0 32 232 Tm (arXiv:1810.04805v2 [cs.CL] 24 May 2019) Tj';
    const injected = raw.replace(
      'ET\nendstream',
      `${watermarkOp}\nET\nendstream`
    );
    const patchedBytes = Buffer.from(injected, 'latin1');
    const ab = patchedBytes.buffer.slice(
      patchedBytes.byteOffset,
      patchedBytes.byteOffset + patchedBytes.byteLength
    );

    const doc = await parseLocalFile(makeFile(ab, 'arxiv.pdf'), undefined, {
      category: 'academic',
    });

    const active = doc.blocks.filter((b) => !b.skipped).map((b) => b.text).join('\n');
    expect(active).not.toContain('arXiv:1810.04805v2');
    expect(active).toContain('Left line four finishes left side.');
    expect(active).toContain('Right line one begins after left.');
    expect(active.indexOf('Left line four finishes left side.')).toBeLessThan(
      active.indexOf('Right line one begins after left.')
    );
    expect(
      doc.blocks.some((b) => b.skipped && b.role === 'noise' && b.text.includes('arXiv:1810.04805v2'))
    ).toBe(true);
  });

  it('教科書交替章節帶頁碼頁首與目錄點狀導引線除噪', async () => {
    const pages: PdfPageSpec[] = [
      // p1: 目錄頁含點狀導引線
      {
        ops: [
          { text: 'Contents', x: 72, y: 740, fontSize: 18, font: 'bold' },
          { text: '1.1 The Python language . . . . . . . . 1', x: 72, y: 690, fontSize: 11 },
          { text: '1.2 What is a program . . . . . . . . 3', x: 72, y: 670, fontSize: 11 },
          { text: '1.3 Running Python . . . . . . . . . 5', x: 72, y: 650, fontSize: 11 },
        ],
      },
      // p2–p5: 每章標題皆不同但帶交替頁碼的頁頂頁首
      ...[2, 3, 4, 5].map((p) => ({
        ops: [
          {
            text:
              p % 2 === 0
                ? `${p} Chapter ${p}. Alternating header title`
                : `${p}.1 Section heading ${p}`,
            x: 72,
            y: 740,
            fontSize: 10,
          },
          {
            text: `Body content on page ${p} explains programming concepts clearly without noise.`,
            x: 72,
            y: 620,
            fontSize: 12,
          },
          {
            text: `Second sentence on page ${p} ensures enough characters for valid PDF detection.`,
            x: 72,
            y: 590,
            fontSize: 12,
          },
        ],
      })),
    ];

    const pdfBytes = buildPdfBytes(pages);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'textbook.pdf'), undefined, {
      category: 'prose',
    });

    const active = doc.blocks.filter((b) => !b.skipped).map((b) => b.text).join('\n');
    expect(active).not.toContain('1.1 The Python language');
    expect(active).not.toContain('Alternating header title');
    expect(active).not.toContain('Section heading 3');
    expect(active).toContain('Body content on page 2');
    // 含 Contents 標題行 + 3 筆點狀導引線條目
    expect(doc.blocks.filter((b) => b.role === 'toc' && b.skipped).length).toBe(4);
    expect(active).not.toContain('Contents');
  });

  it('跨頁無點線／無頁碼目錄頁正確標記為 toc，並過濾網頁導覽列而保留正文第一章', async () => {
    const pages = [
      {
        ops: [
          { text: '目录', x: 260, y: 740, fontSize: 18, font: 'cjk-bold' as const },
          { text: '南加州长老同工聚会', x: 180, y: 700, fontSize: 18, font: 'cjk-bold' as const },
          { text: '第一章 留在生命里并看见神经纶的异象', x: 72, y: 650, fontSize: 12, font: 'cjk-bold' as const },
          { text: '第二章 活力排的兴起以及众召会的相调', x: 72, y: 620, fontSize: 12, font: 'cjk-bold' as const },
        ],
      },
      {
        ops: [
          { text: '第三章 从大学校园得扩增并且有活力', x: 72, y: 720, fontSize: 12, font: 'cjk-bold' as const },
          { text: '第四章 鉴于世界局势顾到主的工作', x: 72, y: 690, fontSize: 12, font: 'cjk-bold' as const },
        ],
      },
      {
        ops: [
          { text: '第一章 留在生命里并看见神经纶的异象', x: 120, y: 720, fontSize: 16, font: 'cjk-bold' as const },
          { text: '回目錄 下一篇', x: 220, y: 685, fontSize: 11, font: 'cjk' as const },
          { text: '最近几个月，我在我的职事里有一个大的转弯，就是强调生命与一。', x: 72, y: 640, fontSize: 12, font: 'cjk' as const },
          { text: '基督的身体是不可分的。我们若制造分裂就不是在生命里的人。', x: 72, y: 615, fontSize: 12, font: 'cjk' as const },
        ],
      },
    ];

    const pdfBytes = buildPdfBytes(pages);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'no-leader-toc.pdf'), undefined, {
      category: 'prose',
    });

    const p12 = doc.blocks.filter((b) => b.pageNumber === 1 || b.pageNumber === 2);
    expect(p12.length).toBeGreaterThanOrEqual(6);
    expect(p12.every((b) => b.role === 'toc' && b.skipped)).toBe(true);

    const p3Active = doc.blocks.filter((b) => b.pageNumber === 3 && !b.skipped);
    expect(p3Active.some((b) => b.text.includes('第一章') && (b.role === 'heading' || b.role === 'numbered'))).toBe(true);
    // F2：簡體文件轉繁呈現（原文保留於 sourceText）
    expect(p3Active.some((b) => b.text.includes('強調生命與一'))).toBe(true);
    expect(p3Active.some((b) => b.text.includes('回目錄'))).toBe(false);
    expect(doc.blocks.some((b) => b.pageNumber === 3 && b.role === 'noise' && b.skipped && b.text.includes('回目錄'))).toBe(true);
  });

  it('同字級無粗體章標題、內文導覽列與短行副標各自獨立切塊且不跨頁誤黏不滿行短行', async () => {
    const pages = [
      {
        ops: [
          { text: '第一章 留在生命里并看见神经纶的异象，以蒙保守在主的恢复中', x: 102, y: 706, fontSize: 14, font: 'cjk' as const },
          { text: '回目錄 下一篇', x: 243, y: 664, fontSize: 11, font: 'cjk' as const },
          { text: '强调生命与一', x: 72, y: 634, fontSize: 14, font: 'cjk' as const },
          { text: '最近几个月，我在我的职事里有一个大的转弯，就是强调生命与一。圣经启示', x: 72, y: 603, fontSize: 14, font: 'cjk' as const },
          { text: '一位神、一位基督、一个成为肉体，以及一个基督的身体和神的召会。', x: 72, y: 582, fontSize: 14, font: 'cjk' as const },
          { text: '里的人。', x: 72, y: 561, fontSize: 14, font: 'cjk' as const },
          { text: '相反的，我们若是在生命里的人，就不可能制造任何一种分裂。', x: 72, y: 530, fontSize: 14, font: 'cjk' as const },
        ],
      },
      // 跨頁不滿行短行 + 頁尾頁碼：應切開而非黏進下一頁
      {
        ops: [
          { text: '第二章 活力排的实行与相调', x: 180, y: 706, fontSize: 14, font: 'cjk' as const },
          { text: '最近几个月，我在我的职事里有一个大的转弯，就是强调生命与一。圣经启示', x: 72, y: 660, fontSize: 14, font: 'cjk' as const },
          { text: '一位神、一位基督、一个成为肉体，以及一个基督的身体和神的召会。', x: 72, y: 639, fontSize: 14, font: 'cjk' as const },
          { text: '神在生命里的救恩', x: 72, y: 120, fontSize: 14, font: 'cjk' as const },
          { text: '2', x: 300, y: 36, fontSize: 10 },
        ],
      },
      {
        ops: [
          { text: '新约圣经启示，神的救恩有两方面：救赎和在生命里的救恩。', x: 72, y: 706, fontSize: 14, font: 'cjk' as const },
          { text: '3', x: 300, y: 36, fontSize: 10 },
        ],
      },
    ];

    const pdfBytes = buildPdfBytes(pages);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'same-size-chapter.pdf'), undefined, {
      category: 'prose',
    });

    const p1 = doc.blocks.filter((b) => b.pageNumber === 1);
    expect(p1.map((b) => ({ role: b.role, skipped: b.skipped, text: b.text.slice(0, 6) }))).toEqual([
      // F2：章名升 heading、簡體正文轉繁呈現
      { role: 'heading', skipped: false, text: '第一章 留在' },
      { role: 'noise', skipped: true, text: '回目錄 下一' },
      { role: 'body', skipped: false, text: '強調生命與一' },
      { role: 'body', skipped: false, text: '最近幾個月，' },
      { role: 'body', skipped: false, text: '相反的，我們' },
    ]);

    const p23Active = doc.blocks.filter((b) => (b.pageNumber === 2 || b.pageNumber === 3) && !b.skipped);
    expect(p23Active.map((b) => b.text)).toEqual([
      '第二章 活力排的實行與相調',
      '最近幾個月，我在我的職事裡有一個大的轉彎，就是強調生命與一。聖經啟示一位神、一位基督、一個成為肉體，以及一個基督的身體和神的召會。',
      '神在生命裡的救恩',
      '新約聖經啟示，神的救恩有兩方面：救贖和在生命裡的救恩。',
    ]);
    expect(['heading', 'numbered']).toContain(p23Active[0].role);
  });

  it('條列項首強制分段、h3 書名 fallback、中文段首縮排與標點跨行不插空白', async () => {
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: '2025 行前須知', x: 220, y: 740, fontSize: 14, font: 'cjk' },
          { text: '一 入境簽證：', x: 54, y: 700, fontSize: 12, font: 'cjk' },
          { text: '1 電子入境卡說明如下', x: 78, y: 682, fontSize: 12, font: 'cjk' },
          { text: 'a 準備護照與地址', x: 78, y: 664, fontSize: 12, font: 'cjk' },
          { text: 'b 上傳資料頁照片', x: 78, y: 646, fontSize: 12, font: 'cjk' },
          { text: '2 紙本入境卡說明', x: 78, y: 628, fontSize: 12, font: 'cjk' },
          // 段首縮排＋中文標點跨行
          { text: '這是一段測試文字', x: 78, y: 590, fontSize: 12, font: 'cjk' },
          { text: '，確保跨行不插空白。', x: 54, y: 572, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'notice.pdf'), undefined, {
      category: 'prose',
    });
    expect(doc.title).toBe('2025 行前須知');
    const texts = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    expect(texts).toEqual([
      '2025 行前須知',
      '一 入境簽證：',
      '1 電子入境卡說明如下',
      'a 準備護照與地址',
      'b 上傳資料頁照片',
      '2 紙本入境卡說明',
      '這是一段測試文字，確保跨行不插空白。',
    ]);
  });

  it('bible_outline 聽抄混合模式：置中封面、叁、週 一、段落間距與年份防誤判 h3', async () => {
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: '2025 夏季訓練（聽抄）', x: 215, y: 740, fontSize: 12, font: 'cjk' },
          { text: '週 一', x: 54, y: 700, fontSize: 12, font: 'cjk' },
          { text: '叁 聖經中有五大奧祕：', x: 54, y: 676, fontSize: 12, font: 'cjk' },
          { text: '一 宇宙的奧祕就是神——創一 1。神格的奧秘', x: 65, y: 646, fontSize: 12, font: 'cjk' },
          { text: '啟示錄四章說到一切受造之物', x: 78, y: 620, fontSize: 12, font: 'cjk' },
          { text: '都是出於神心裏的奧祕。', x: 54, y: 604, fontSize: 12, font: 'cjk' },
          { text: '2004 夏季訓練標語', x: 54, y: 560, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'transcript.pdf'), undefined, {
      category: 'bible_outline',
    });
    expect(doc.title).toBe('2025 夏季訓練（聽抄）');
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => [b.role, b.text])).toEqual([
      ['heading', '2025 夏季訓練（聽抄）'],
      ['heading', '週 一'],
      ['numbered', '叁 聖經中有五大奧祕：'],
      ['numbered', '一 宇宙的奧祕就是神——創一 1。'],
      ['sidenote', '神格的奧秘'],
      ['body', '啟示錄四章說到一切受造之物都是出於神心裏的奧祕。'],
      ['body', '2004 夏季訓練標語'],
    ]);
  });

  it('滿行行尾遇句號／分號不誤切段；短行結尾或接段首縮排仍正確換段', async () => {
    const ops: PdfTextDrawOp[] = [
      // 三條排滿整行（前兩行尾分別為「。」與「；」），無段距／無縮排 → 應合併為同一段
      { text: 'This is a full first line ending cleanly with period.', x: 72, y: 700, fontSize: 12 },
      { text: 'This second line also fills width and ends with colon;', x: 72, y: 682, fontSize: 12 },
      { text: 'Short third line ends paragraph.', x: 72, y: 664, fontSize: 12 },
      // 上一行明顯未排滿且以句號結尾 → 即使行距相同也應切開新段
      { text: 'Fourth line starts a new paragraph after short line end.', x: 72, y: 646, fontSize: 12 },
      // 下一行段首縮排 → 即使上一行滿行也應切開新段
      { text: 'Fifth line indents and starts the third paragraph.', x: 96, y: 628, fontSize: 12 },
      { text: 'Sixth line returns to left margin cleanly.', x: 72, y: 610, fontSize: 12 },
    ];
    const pdfBytes = buildPdfBytes([{ ops }]);

    for (const category of ['prose', 'bible_outline'] as const) {
      const doc = await parseLocalFile(makeFile(pdfBytes, `wrap-${category}.pdf`), undefined, {
        category,
      });
      const texts = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
      expect(texts).toEqual([
        'This is a full first line ending cleanly with period. This second line also fills width and ends with colon; Short third line ends paragraph.',
        'Fourth line starts a new paragraph after short line end.',
        'Fifth line indents and starts the third paragraph. Sixth line returns to left margin cleanly.',
      ]);
    }
  });

  it('bible_outline：正文末行後接向左凸排大點不誤切殘句；短行括號經文後接帶視覺間距中點正確切為 h2', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: '壹 羅馬書啟示在創造裏的神：', x: 36, y: 720, fontSize: 12, font: 'cjk' },
      { text: '一 有神具體的創造給人確鑿的啟示。', x: 48, y: 700, fontSize: 12, font: 'cjk' },
      { text: '第三中點說，有神具體的創造給人這樣確鑿的啟示，人就沒有藉口說他不', x: 96, y: 684, fontSize: 12, font: 'cjk' },
      { text: '能曉得神。', x: 72, y: 668, fontSize: 12, font: 'cjk' },
      { text: '貳 羅馬書啟示在定罪裏的神：', x: 36, y: 646, fontSize: 12, font: 'cjk' },
      { text: '第三中點說，', x: 96, y: 620, fontSize: 12, font: 'cjk' },
      { text: '審判之下。（羅三19）', x: 72, y: 604, fontSize: 12, font: 'cjk' },
      // 模擬真實 PDF 中點序號與內文 0.75×fontSize 視覺間距（如 9pt / 12pt）
      { text: '四', x: 48, y: 588, fontSize: 12, font: 'cjk' },
      { text: '『沒有義人，連一個也沒有；』——10節。', x: 69, y: 588, fontSize: 12, font: 'cjk' },
    ];
    const doc = await parseLocalFile(makeFile(buildPdfBytes([{ ops }]), 'outline-edge.pdf'), undefined, {
      category: 'bible_outline',
    });
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => [b.role, b.text])).toEqual([
      ['numbered', '壹 羅馬書啟示在創造裏的神：'],
      ['numbered', '一 有神具體的創造給人確鑿的啟示。'],
      ['body', '第三中點說，有神具體的創造給人這樣確鑿的啟示，人就沒有藉口說他不能曉得神。'],
      ['numbered', '貳 羅馬書啟示在定罪裏的神：'],
      ['body', '第三中點說，審判之下。（羅三19）'],
      ['numbered', '四 『沒有義人，連一個也沒有；』——10節。'],
    ]);
  });

  it('bible_outline：正文段首縮排回歸折行的一／二／三不誤判標題；切割標點僅於句末／換段後判為編號且雙字大點不誤插空白', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: '拾壹 羅馬書啟示在身體生活裏的神：', x: 36, y: 760, fontSize: 12, font: 'cjk' },
      // 段首縮排 2 字，第 2 行回歸左緣且以「一切點」開頭 → 必須維持同一正文段且不得插入空白
      { text: '所以在這裏我們能看見，我們正朝著一個點前進，就是生機的救恩。我們現在所講的這', x: 96, y: 740, fontSize: 12, font: 'cjk' },
      { text: '一切點，都是我們法理救贖的一部分，作神救恩的根基。我們要持守這身體的', x: 72, y: 724, fontSize: 12, font: 'cjk' },
      // 句中軟換行接「一，…」→ 前一個字非分隔符號，不誤切為標題
      { text: '一，就必須接納所有在基督裏的眾信徒。', x: 72, y: 708, fontSize: 12, font: 'cjk' },
      // 前一行短行句號結尾後接頓號／逗點／點號中點 → 正確切為 h2
      { text: '一、以頓號切割的中點標題。', x: 48, y: 692, fontSize: 12, font: 'cjk' },
      { text: '二，以全形逗點切割的中點標題。', x: 48, y: 676, fontSize: 12, font: 'cjk' },
      { text: '三,以半形逗點切割的中點標題。', x: 48, y: 660, fontSize: 12, font: 'cjk' },
      { text: '四.以英文點切割的中點標題。', x: 48, y: 644, fontSize: 12, font: 'cjk' },
      // 序號與中文字之間為 0.75×fontSize 視覺間距 → 補單一空白並判為 h2
      { text: '五', x: 48, y: 628, fontSize: 12, font: 'cjk' },
      { text: '主耶穌是榜樣，祂享受父最豐富的恩典。', x: 69, y: 628, fontSize: 12, font: 'cjk' },
    ];
    const doc = await parseLocalFile(
      makeFile(buildPdfBytes([{ ops }]), 'outline-false-mid-guard.pdf'),
      undefined,
      { category: 'bible_outline' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => [b.role, b.text])).toEqual([
      ['numbered', '拾壹 羅馬書啟示在身體生活裏的神：'],
      [
        'body',
        '所以在這裏我們能看見，我們正朝著一個點前進，就是生機的救恩。我們現在所講的這一切點，都是我們法理救贖的一部分，作神救恩的根基。我們要持守這身體的一，就必須接納所有在基督裏的眾信徒。',
      ],
      ['numbered', '一、以頓號切割的中點標題。'],
      ['numbered', '二，以全形逗點切割的中點標題。'],
      ['numbered', '三,以半形逗點切割的中點標題。'],
      ['numbered', '四.以英文點切割的中點標題。'],
      ['numbered', '五 主耶穌是榜樣，祂享受父最豐富的恩典。'],
    ]);
  });

  it('bible_outline：整頁唯一最左緣短標題（參）不誤判滿行而與下一行合併，且前段末行維持同段', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: '壹 羅馬書啟示在創造裏的神：', x: 36, y: 780, fontSize: 12, font: 'cjk' },
      { text: '感謝神給我們永遠的歷史，也感謝神給我們永遠的定命。這永遠是真實的，這是永遠有', x: 96, y: 760, fontSize: 12, font: 'cjk' },
      { text: '的可以感謝的事。甚至一早醒來就說：『神，謝謝你賜給我新的一天。謝謝你，今天我還有', x: 72, y: 744, fontSize: 12, font: 'cjk' },
      { text: '氣息。』這就是約束的路。我就是被這一小點感動。就是在論定罪的這一段裏，神也呈現約', x: 72, y: 728, fontSize: 12, font: 'cjk' },
      { text: '束的路。', x: 72, y: 712, fontSize: 12, font: 'cjk' },
      { text: '參 羅馬書啟示在救贖裏的神：', x: 36, y: 690, fontSize: 12, font: 'cjk' },
      { text: '第叄大點，羅馬書啓示在救贖裏的神。救贖裏的神。', x: 88, y: 674, fontSize: 12, font: 'cjk' },
      { text: '一 神的定罪暴露人需要救恩；公義的神要拯救有罪的人，就需要救贖。', x: 48, y: 658, fontSize: 12, font: 'cjk' },
    ];
    const doc = await parseLocalFile(makeFile(buildPdfBytes([{ ops }]), 'outline-page5.pdf'), undefined, {
      category: 'bible_outline',
    });
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => [b.role, b.text])).toEqual([
      ['numbered', '壹 羅馬書啟示在創造裏的神：'],
      [
        'body',
        '感謝神給我們永遠的歷史，也感謝神給我們永遠的定命。這永遠是真實的，這是永遠有的可以感謝的事。甚至一早醒來就說：『神，謝謝你賜給我新的一天。謝謝你，今天我還有氣息。』這就是約束的路。我就是被這一小點感動。就是在論定罪的這一段裏，神也呈現約束的路。',
      ],
      ['numbered', '參 羅馬書啟示在救贖裏的神：'],
      ['body', '第叄大點，羅馬書啓示在救贖裏的神。救贖裏的神。'],
      ['numbered', '一 神的定罪暴露人需要救恩；公義的神要拯救有罪的人，就需要救贖。'],
    ]);
  });

  it('bible_outline（第十篇／邊界）：2.與a.無空白正確切塊分層，且 3.14 / 1,000 / a.m. 不誤切塊', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: '壹 大點標題：', x: 36, y: 760, fontSize: 12, font: 'cjk' },
      { text: '一 中點標題：', x: 48, y: 740, fontSize: 12, font: 'cjk' },
      { text: '1.第一小點說明。', x: 60, y: 720, fontSize: 12, font: 'cjk' },
      { text: '2.彼前一章二十節說，基督被豫先知道：', x: 60, y: 700, fontSize: 12, font: 'cjk' },
      { text: 'a.基督在創立世界以前豫先被神知道。', x: 72, y: 680, fontSize: 12, font: 'cjk' },
      { text: '二 另一中點標題：', x: 48, y: 660, fontSize: 12, font: 'cjk' },
      { text: '1.另一小點說明。', x: 60, y: 640, fontSize: 12, font: 'cjk' },
      { text: '2.第二小點說明：', x: 60, y: 620, fontSize: 12, font: 'cjk' },
      { text: 'a.另一組次小點。', x: 72, y: 600, fontSize: 12, font: 'cjk' },
      { text: '貳 第二大點：', x: 36, y: 580, fontSize: 12, font: 'cjk' },
      { text: '一 再次重置中點。', x: 48, y: 560, fontSize: 12, font: 'cjk' },
      { text: '3.14 is pi and 1,000 people met at a.m. sharp', x: 72, y: 540, fontSize: 12 },
      { text: '1,000 個聖徒聚集。', x: 72, y: 520, fontSize: 12, font: 'cjk' },
      { text: 'a.m. 是上午時間標記。', x: 72, y: 500, fontSize: 12, font: 'cjk' },
    ];
    const doc = await parseLocalFile(makeFile(buildPdfBytes([{ ops }]), 'outline-lesson10.pdf'), undefined, {
      category: 'bible_outline',
    });
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.slice(0, 5).map((b) => [b.role, b.level, b.text])).toEqual([
      ['numbered', 1, '壹 大點標題：'],
      ['numbered', 2, '一 中點標題：'],
      ['numbered', 3, '1.第一小點說明。'],
      ['numbered', 3, '2.彼前一章二十節說，基督被豫先知道：'],
      ['numbered', 4, 'a.基督在創立世界以前豫先被神知道。'],
    ]);
    // 小數點／千分位／英文縮寫不應被誤判為編號
    const tail = active.slice(11);
    expect(tail.every((b) => b.role === 'body')).toBe(true);
    expect(tail.some((b) => b.text.includes('3.14'))).toBe(true);
    expect(tail.some((b) => b.text.includes('1,000'))).toBe(true);
    expect(tail.some((b) => b.text.includes('a.m.'))).toBe(true);
  });

  it('P7 PDF 書籤樹鎖定 h1/h2（不受小字體與 60 字上限降級）且過濾直排注音小字', async () => {
    const longOutlineTitle =
      'A comprehensive architectural heading exceeding sixty characters intentionally for outline truth test';
    const outlinePdf = buildPdfBytes(
      [
        {
          ops: [
            { text: longOutlineTitle, x: 72, y: 740, fontSize: 12 },
            { text: 'Subsection From Bookmark', x: 72, y: 680, fontSize: 12 },
            {
              text: 'Normal body paragraph keeps body role at twelve point font size without bookmark match.',
              x: 72,
              y: 620,
              fontSize: 12,
            },
            {
              text: 'Second body line establishes normal eighteen point line spacing inside a paragraph.',
              x: 72,
              y: 602,
              fontSize: 12,
            },
            {
              text: 'Third body line keeps median line spacing at eighteen points reliably.',
              x: 72,
              y: 584,
              fontSize: 12,
            },
          ],
        },
      ],
      {
        outlines: [
          {
            title: longOutlineTitle,
            pageNumber: 1,
            children: [{ title: 'Subsection From Bookmark', pageNumber: 1 }],
          },
        ],
      }
    );
    const outlineDoc = await parseLocalFile(makeFile(outlinePdf, 'bookmarked.pdf'), undefined, {
      category: 'prose',
    });
    const byText = new Map(outlineDoc.blocks.map((b) => [b.text, [b.role, b.level]]));
    expect(byText.get(longOutlineTitle)).toEqual(['heading', 1]);
    expect(byText.get('Subsection From Bookmark')).toEqual(['heading', 2]);
    expect(
      outlineDoc.blocks.find((b) => b.text.includes('Normal body paragraph'))?.role
    ).toBe('body');

    // 直排注音小字（fontSize <= 16 * 0.58 = 9.28）過濾不重複唸
    const rubyOps: PdfTextDrawOp[] = [];
    Array.from('春眠不覺曉處處聞啼鳥').forEach((ch, idx) => {
      rubyOps.push({ text: ch, x: 480, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    Array.from('夜來風雨聲花落知多少').forEach((ch, idx) => {
      rubyOps.push({ text: ch, x: 430, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    Array.from('床前明月光疑是地上霜').forEach((ch, idx) => {
      rubyOps.push({ text: ch, x: 380, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    // 獨立注音小欄（真實直排 PDF 通常分批繪製注音）
    Array.from('ㄔㄨㄣˊㄇㄧㄢˊ').forEach((ch, idx) => {
      rubyOps.push({ text: ch, x: 496, y: 700 - idx * 10, fontSize: 7, font: 'cjk' });
    });
    const rubyDoc = await parseLocalFile(
      makeFile(buildPdfBytes([{ ops: rubyOps }]), 'vertical-ruby.pdf')
    );
    expect(rubyDoc.detectedLayout).toBe('vertical');
    const joined = rubyDoc.blocks.filter((b) => !b.skipped).map((b) => b.text).join('');
    expect(joined).toContain('春眠不覺曉處處聞啼鳥');
    expect(joined).not.toContain('ㄔ');
    expect(joined).not.toContain('ㄇ');
  });

  it('P8 歌譜逐行保留短歌詞不硬黏、簡報漸進動畫重複頁自動去重', async () => {
    // 1. 歌譜無和弦夾雜的兩行短歌詞各自保留獨立區塊
    const lyricPdf = buildPdfBytes([
      {
        ops: [
          { text: '（一）主啊我愛你', x: 72, y: 700, fontSize: 12, font: 'cjk' },
          { text: '全心歸向你', x: 72, y: 682, fontSize: 12, font: 'cjk' },
          { text: '永遠讚美你名直到永遠', x: 72, y: 664, fontSize: 12, font: 'cjk' },
          { text: '阿們讚美主名直到永遠長存', x: 72, y: 646, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);
    const lyricDoc = await parseLocalFile(makeFile(lyricPdf, 'lyrics.pdf'), undefined, {
      category: 'sheet_music',
    });
    expect(lyricDoc.blocks.filter((b) => !b.skipped).map((b) => b.text)).toEqual([
      '（一）主啊我愛你',
      '全心歸向你',
      '永遠讚美你名直到永遠',
      '阿們讚美主名直到永遠長存',
    ]);

    // 2. 簡報逐步動畫 2 頁：第 1 頁為第 2 頁前綴 → 第 1 頁去重為 noise，只保留完整第 2 頁
    const animSlidesPdf = buildPdfBytes([
      {
        ops: [
          { text: 'Quarterly Engineering Review', x: 72, y: 720, fontSize: 22, font: 'bold' },
          { text: '• Completed local PDF parsing', x: 72, y: 660, fontSize: 14, font: 'cjk' },
        ],
      },
      {
        ops: [
          { text: 'Quarterly Engineering Review', x: 72, y: 720, fontSize: 22, font: 'bold' },
          { text: '• Completed local PDF parsing', x: 72, y: 660, fontSize: 14, font: 'cjk' },
          { text: '• Shipped adaptive speech prosody', x: 72, y: 630, fontSize: 14, font: 'cjk' },
        ],
      },
    ]);
    const animDoc = await parseLocalFile(makeFile(animSlidesPdf, 'anim-slides.pdf'), undefined, {
      category: 'slides',
    });
    expect(animDoc.blocks.filter((b) => b.pageNumber === 1).every((b) => b.skipped && b.role === 'noise')).toBe(true);
    expect(animDoc.blocks.filter((b) => !b.skipped).map((b) => b.text)).toEqual([
      'Quarterly Engineering Review',
      'Completed local PDF parsing',
      'Shipped adaptive speech prosody',
    ]);
  });

  it('簡報字體樣式感知合併：同樣式折行與置中段落合併、異字族／Fake Bold／鍵值對／右對齊出處與超短置中行切分，粗體短行≤25字升h3', async () => {
    const pdfBytes = buildPdfBytes([
      // 第 1 頁：不同字族（黑體標題 → 楷體經文折行 → 細黑體散文折行＋右對齊出處）與超過 25 字粗體不升 h3
      {
        width: 960,
        height: 540,
        ops: [
          // 粗體短標（13 字 <= 25 → h3）
          { text: '脫去舊人觀念，活出新人實際', x: 60, y: 470, fontSize: 24, font: 'cjk-bold' },
          // 楷體經文（異字族 cjk-serif，2 行折行應合併且不與上下段黏連）
          { text: '弗四22 在從前的生活樣式上，脫去了舊人，', x: 60, y: 420, fontSize: 24, font: 'cjk-serif' },
          { text: '而在你們心思的靈裏得以更新。', x: 180, y: 386, fontSize: 24, font: 'cjk-serif' },
          // 細黑體散文（2 行滿行折行遇詞中斷裂應合併）
          { text: '我們天然的人和老舊的觀念都需要得更新。惟有神的', x: 84, y: 330, fontSize: 24, font: 'cjk' },
          { text: '話能更新我們的心思，活出團體的新人生活。', x: 60, y: 296, fontSize: 24, font: 'cjk' },
          // 同字體右對齊出處（對齊突變應切開）
          { text: '（以弗所書生命讀經，第九十三篇。）', x: 390, y: 262, fontSize: 24, font: 'cjk' },
          // 超過 25 字的粗體長句（28 字 > 25 → 維持 body）
          {
            text: '含示祂要我們日常的行事為人長得更深，從外面的元素長到裏面的元素',
            x: 60,
            y: 200,
            fontSize: 24,
            font: 'cjk-bold',
          },
        ],
      },
      // 第 2 頁：Fake Bold（Tr=2）標題與鍵值對切分、懸掛縮排折行合併
      {
        width: 960,
        height: 540,
        ops: [
          { text: '特點', x: 60, y: 450, fontSize: 24, font: 'cjk-serif', fakeBold: true },
          { text: '羅馬書：從罪人的光景。', x: 60, y: 416, fontSize: 24, font: 'cjk' },
          { text: '以弗所書：從永遠裏，從諸天界裏，從神的心，', x: 60, y: 382, fontSize: 24, font: 'cjk' },
          { text: '從神永遠的定旨寫的。', x: 180, y: 348, fontSize: 24, font: 'cjk' },
          { text: '位置', x: 60, y: 290, fontSize: 24, font: 'cjk-serif', fakeBold: true },
          { text: '加拉太書：基督與宗教及其律法相對。', x: 60, y: 256, fontSize: 24, font: 'cjk' },
        ],
      },
      // 第 3 頁：置中超短獨立行（≤4 字不合併）、同 Y 遠距異樣式拆行（4a）與置中多行合併（2a 選項 A + 3a 空白串接）
      {
        width: 960,
        height: 540,
        ops: [
          // 同 Y 軸中央大字節數「一」與右上小字出處（gap > 3x 且字級差 > 20% → 拆成不同行）
          { text: '一', x: 462, y: 430, fontSize: 36, font: 'cjk' },
          { text: '詩歌補充本', x: 740, y: 430, fontSize: 20, font: 'cjk-serif' },
          // 四行置中詩歌（同字體、非句末強標點 → 合併為 1 塊，不與上方「一」黏連）
          { text: '從前我們在罪中死了，', x: 300, y: 360, fontSize: 36, font: 'cjk' },
          { text: '這世界全然一團糟；', x: 318, y: 310, fontSize: 36, font: 'cjk' },
          { text: '但神使我們一起復活，', x: 300, y: 260, fontSize: 36, font: 'cjk' },
          { text: '一起與基督升天同坐。', x: 300, y: 210, fontSize: 36, font: 'cjk' },
          // 置中未滿行無標點短行（大行距切開後，兩行以空白串接）
          { text: '嘉南藥理大學', x: 372, y: 120, fontSize: 36, font: 'cjk' },
          { text: '光鹽唱詩社', x: 390, y: 70, fontSize: 36, font: 'cjk' },
        ],
      },
    ]);

    const doc = await parseLocalFile(makeFile(pdfBytes, 'slide-style-merge.pdf'), undefined, {
      category: 'slides',
    });

    const p1 = doc.blocks.filter((b) => b.pageNumber === 1 && !b.skipped);
    expect(p1.map((b) => [b.role, b.text])).toEqual([
      ['heading', '脫去舊人觀念，活出新人實際'],
      ['body', '弗四22 在從前的生活樣式上，脫去了舊人，而在你們心思的靈裏得以更新。'],
      ['body', '我們天然的人和老舊的觀念都需要得更新。惟有神的話能更新我們的心思，活出團體的新人生活。'],
      ['body', '（以弗所書生命讀經，第九十三篇。）'],
      ['body', '含示祂要我們日常的行事為人長得更深，從外面的元素長到裏面的元素'],
    ]);

    const p2 = doc.blocks.filter((b) => b.pageNumber === 2 && !b.skipped);
    expect(p2.map((b) => [b.role, b.text])).toEqual([
      ['heading', '特點'],
      ['body', '羅馬書：從罪人的光景。'],
      ['body', '以弗所書：從永遠裏，從諸天界裏，從神的心，從神永遠的定旨寫的。'],
      ['heading', '位置'],
      ['body', '加拉太書：基督與宗教及其律法相對。'],
    ]);

    const p3 = doc.blocks.filter((b) => b.pageNumber === 3 && !b.skipped);
    expect(p3.map((b) => b.text)).toEqual([
      '一',
      '詩歌補充本',
      '從前我們在罪中死了，這世界全然一團糟；但神使我們一起復活，一起與基督升天同坐。',
      '嘉南藥理大學 光鹽唱詩社',
    ]);
  });

  it('全類別 PDF 共用 Fake Bold（Tr=2）偵測：一般文章以描邊模擬粗體亦可辨識為 h3', async () => {
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: 'Fake Bold Subheading', x: 72, y: 700, fontSize: 13.5, font: 'regular', fakeBold: true },
          { text: 'Regular body text line one defines the twelve point mode clearly.', x: 72, y: 660, fontSize: 12 },
          { text: 'Regular body text line two keeps twelve point as dominant body size.', x: 72, y: 642, fontSize: 12 },
        ],
      },
    ]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'fake-bold-prose.pdf'), undefined, {
      category: 'prose',
    });
    expect(doc.blocks.find((b) => b.text === 'Fake Bold Subheading')?.role).toBe('heading');
  });

  it('整份 PDF 依字數加權統一判定直／橫排，且 body 區塊持久化段落指紋 style 與 styleState', async () => {
    const p1Ops: PdfTextDrawOp[] = [];
    Array.from('春眠不覺曉處處聞啼鳥').forEach((ch, idx) => {
      p1Ops.push({ text: ch, x: 480, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    Array.from('夜來風雨聲花落知多少').forEach((ch, idx) => {
      p1Ops.push({ text: ch, x: 430, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    Array.from('床前明月光疑是地上霜').forEach((ch, idx) => {
      p1Ops.push({ text: ch, x: 380, y: 700 - idx * 24, fontSize: 16, font: 'cjk' });
    });
    // 第二頁僅有少量橫向字串，字數權重小於第一頁直排 → 整份仍應統一判為 vertical
    const p2Ops: PdfTextDrawOp[] = [
      { text: '短註解文字', x: 100, y: 700, fontSize: 16, font: 'cjk' },
    ];
    const pdfBytes = buildPdfBytes([{ ops: p1Ops }, { ops: p2Ops }]);
    const doc = await parseLocalFile(makeFile(pdfBytes, 'unified-vertical.pdf'));
    expect(doc.detectedLayout).toBe('vertical');
    const bodyBlock = doc.blocks.find((b) => b.role === 'body');
    expect(bodyBlock?.style?.fontSize).toBe(16);
    expect(bodyBlock?.style?.indentStep).toBe(2);
    expect(bodyBlock?.style?.weight).toBeGreaterThan(0);
    expect(doc.styleState?.bodyFontSize).toBe(16);
  });

  it('直排 Y 軸對齊與縮排、兩行章標題續接、prose 通用壹/貳與懸掛續行不誤切', async () => {
    const addCol = (ops: PdfTextDrawOp[], text: string, x: number, startY: number, step: number, fontSize: number, font: 'cjk' | 'cjk-bold' = 'cjk') => {
      Array.from(text).forEach((ch, idx) => {
        ops.push({ text: ch, x, y: startY - idx * step, fontSize, font });
      });
    };

    // 第 1 頁：兩行同字級章標題 + 靠上長標題 + 通用 壹/一/二（含懸掛續行）/貳
    const p1Ops: PdfTextDrawOp[] = [];
    // 兩行折行章標題（20pt）
    addCol(p1Ops, '第一篇 關於在神命定之路', 520, 720, 22, 20, 'cjk-bold');
    addCol(p1Ops, '的交通', 490, 720, 22, 20, 'cjk-bold');
    // 壹（天頭退格較小，y=730）
    addCol(p1Ops, '壹 成為有活力：', 440, 730, 14, 13);
    // 一（退格 y=715）
    addCol(p1Ops, '一 不斷與主交通。', 415, 715, 14, 13);
    // 二（滿欄未完句，無句末標點，y=715 一路排到底）
    addCol(p1Ops, '二 徹底承認罪過犯失敗缺點錯誤不管隱藏顯出或是在神面前或在人面前每一件事都完全徹底的承認並不斷向主敞開求主赦免與洗淨好使我們得著生命供應', 390, 715, 10, 13);
    // 二的懸掛續行（退格 28pt，y=687）
    addCol(p1Ops, '的，在人面前的。', 365, 687, 14, 13);
    // 貳（退回 y=730，不得黏進上一項）
    addCol(p1Ops, '貳 接觸另一位聖徒：', 340, 730, 14, 13);
    addCol(p1Ops, '一 按以上程序交通。', 315, 715, 14, 13);
    addCol(p1Ops, '二 與你聯在一起。', 290, 715, 14, 13);

    const doc = await parseLocalFile(
      makeFile(buildPdfBytes([{ ops: p1Ops }]), 'vertical-scheme-b.pdf'),
      undefined,
      { category: 'prose' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => [b.role, b.text.slice(0, 10)])).toEqual([
      ['heading', '第一篇 關於在神命定'], // F2 篇章編號升 heading
      ['numbered', '壹 成為有活力：'],
      ['numbered', '一 不斷與主交通。'],
      ['numbered', '二 徹底承認罪過犯失'],
      ['numbered', '貳 接觸另一位聖徒：'],
      ['numbered', '一 按以上程序交通。'],
      ['numbered', '二 與你聯在一起。'],
    ]);
    // 兩行折行章標題已合併
    expect(active[0].text).toBe('第一篇 關於在神命定之路的交通');
    // 懸掛續行已併回「二」
    expect(active[3].text.endsWith('的，在人面前的。')).toBe(true);
    // 壹/貳 同層、一/二 同層且深於壹/貳
    expect(active[1].level).toBe(active[4].level);
    expect(active[2].level).toBe(active[3].level);
    expect(active[2].level).toBe(active[5].level);
    expect(active[2].level!).toBeGreaterThan(active[1].level!);
  });

  it('寬空白 \\t 保留與無點線目錄辨識（單筆不誤殺、雙筆辨識為 toc、朗讀壓縮單一 \\t）', async () => {
    expect(isTocLeaderLine('基督的榮耀\t六')).toBe(true);
    expect(isTocLeaderLine('第一章 介言\t12')).toBe(true);
    expect(isTocLeaderLine('這是一句有句號的內文。\t12')).toBe(false);
    expect(cleanTextForSpeech('基督的榮耀\t六')).toBe('基督的榮耀 六');

    // 第 1 頁：2 筆無點線目錄（寬空白 + 頁碼）→ 皆標為 toc
    // 第 2 頁：僅 1 筆「真實的禱告，乃是主發起   575」（詩歌頁）→ 不得誤標 toc，且 \t 還原為空白
    const pdf = buildPdfBytes([
      {
        ops: [
          { text: '基督的榮耀', x: 80, y: 700, fontSize: 14, font: 'cjk' },
          { text: '六', x: 460, y: 700, fontSize: 14, font: 'cjk' },
          { text: '道理成為真理', x: 80, y: 670, fontSize: 14, font: 'cjk' },
          { text: '一四', x: 450, y: 670, fontSize: 14, font: 'cjk' },
          { text: '神話語的執事', x: 80, y: 640, fontSize: 14, font: 'cjk' },
          { text: '三一', x: 450, y: 640, fontSize: 14, font: 'cjk' },
        ],
      },
      {
        ops: [
          { text: '真實的禱告乃是主發起', x: 80, y: 720, fontSize: 16, font: 'cjk-bold' },
          { text: '575', x: 470, y: 720, fontSize: 16, font: 'cjk' },
          { text: '這是一首詩歌的完整介紹文字，用來確認單獨出現的曲號不會被誤判成目錄條目。', x: 80, y: 670, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);

    const doc = await parsePdfFile(pdf, 'tab-toc.pdf', undefined, {
      category: 'prose',
      layoutDirection: 'horizontal',
    });
    const p1 = doc.blocks.filter((b) => b.pageNumber === 1);
    expect(p1.map((b) => [b.role, b.text])).toEqual([
      ['toc', '基督的榮耀\t六'],
      ['toc', '道理成為真理\t一四'],
      ['toc', '神話語的執事\t三一'],
    ]);
    const p2Heading = doc.blocks.find((b) => b.pageNumber === 2 && !b.skipped);
    expect(p2Heading?.role).not.toBe('toc');
    expect(p2Heading?.text).toBe('真實的禱告乃是主發起 575');
  });

  it('虛擬切頁：雙層直排頁、上橫下直混排頁與跨子頁 AI 合併配對', async () => {
    const addCol = (
      ops: PdfTextDrawOp[],
      text: string,
      x: number,
      startY: number,
      step: number,
      fontSize: number
    ) => {
      Array.from(text).forEach((ch, idx) => {
        ops.push({ text: ch, x, y: startY - idx * step, fontSize, font: 'cjk' });
      });
    };

    // 第 1 頁：兩層直排（上半 y=760..500、下半 y=380..120），中間寬空白溝 120pt
    const p1Ops: PdfTextDrawOp[] = [
      { text: '1', x: 290, y: 40, fontSize: 10 },
    ];
    addCol(p1Ops, '上半第一欄開始講述基督的榮耀', 500, 760, 18, 16);
    addCol(p1Ops, '上半第二欄接著說明神的屬性。', 470, 760, 18, 16);
    addCol(p1Ops, '下半第一欄繼續講述光輝彰顯', 500, 380, 18, 16);
    addCol(p1Ops, '下半第二欄說明生命中的經歷。', 470, 380, 18, 16);

    // 第 2 頁：上橫下直混排（上半橫排引言 >= 30 字、下半直排正文）
    const p2Ops: PdfTextDrawOp[] = [
      { text: '2', x: 290, y: 40, fontSize: 10 },
      { text: '許多人認為成大業發大財就是榮耀然而聖經所啟示的榮耀', x: 90, y: 720, fontSize: 16, font: 'cjk' },
      { text: '乃是指神的屬性與神的彰顯就是輝煌彰顯出來的神自己。', x: 90, y: 690, fontSize: 16, font: 'cjk' },
      { text: '這一段引言文字用來驗證混排頁面上半橫排與下半直排。', x: 90, y: 660, fontSize: 16, font: 'cjk' },
    ];
    addCol(p2Ops, '直排第一欄開始進入信息本文', 500, 380, 18, 16);
    addCol(p2Ops, '直排第二欄繼續說明聖經真理。', 470, 380, 18, 16);

    const doc = await parsePdfFile(
      buildPdfBytes([{ ops: p1Ops }, { ops: p2Ops }]),
      'virtual-split.pdf',
      undefined,
      { category: 'prose', layoutDirection: 'vertical' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    const p1Text = active.filter((b) => b.pageNumber === 1).map((b) => b.text).join('');
    expect(p1Text.indexOf('上半第一欄')).toBeLessThan(p1Text.indexOf('上半第二欄'));
    expect(p1Text.indexOf('上半第二欄')).toBeLessThan(p1Text.indexOf('下半第一欄'));
    expect(p1Text.indexOf('下半第一欄')).toBeLessThan(p1Text.indexOf('下半第二欄'));

    const p2Blocks = active.filter((b) => b.pageNumber === 2);
    expect(p2Blocks.length).toBeGreaterThanOrEqual(2);
    expect(p2Blocks[0].text).toContain('許多人認為成大業');
    expect(p2Blocks[p2Blocks.length - 1].text).toContain('直排第一欄');
    expect(p2Blocks[0].subPage).toBe(0);
    expect(p2Blocks[p2Blocks.length - 1].subPage).toBe(1);

    // AI 跨頁合併：允許同實體頁相鄰子頁（subPage 0 → 1），不誤配一般同頁（皆 undefined）
    const style = { fontSize: 16, bodyFontSize: 16, isBold: false, indentStep: 2 };
    const pairs = selectCrossPageMergePairs([
      {
        id: 's0',
        order: 0,
        role: 'body',
        ruleRole: 'body',
        text: '上半頁末尾尚未結束',
        pageNumber: 9,
        subPage: 0,
        skipped: false,
        style,
      },
      {
        id: 's1',
        order: 1,
        role: 'body',
        ruleRole: 'body',
        text: '下半頁開頭接著續寫。',
        pageNumber: 9,
        subPage: 1,
        skipped: false,
        style,
      },
      {
        id: 'n0',
        order: 2,
        role: 'body',
        ruleRole: 'body',
        text: '一般同頁第一段無句號',
        pageNumber: 10,
        skipped: false,
        style,
      },
      {
        id: 'n1',
        order: 3,
        role: 'body',
        ruleRole: 'body',
        text: '一般同頁第二段不應配對。',
        pageNumber: 10,
        skipped: false,
        style,
      },
    ]);
    expect(pairs.map((p) => p.id)).toEqual(['s0|s1']);
  });

  it('橫版雙欄虛擬切頁：正規化欄寬置中、純數字軸標籤不誤判 toc、跨欄未完句可由規則與 AI 銜接', async () => {
    expect(isTocLeaderLine('20\t20')).toBe(false);
    expect(isTocLeaderLine('10\t10')).toBe(false);

    const pdf = buildPdfBytes([
      {
        ops: [
          // 跨欄標題 (sp0)
          // 'helvetica-bold' is a legacy fixture value: pdf-builder falls back to regular
          // Helvetica for it, and the alignment expectations below were tuned to that.
          // Keep the generated bytes unchanged; assert the type instead of 'fixing' it.
          { text: 'Two-Column Layout Study', x: 180, y: 760, fontSize: 18, font: 'helvetica-bold' as PdfTextDrawOp['font'] },
          // 左欄 (sp1)：含置中小標 Abstract、一般內文與末尾未完句
          { text: 'Abstract', x: 132, y: 710, fontSize: 13, font: 'helvetica-bold' as PdfTextDrawOp['font'] },
          { text: 'We study reliable layout parsing for', x: 60, y: 685, fontSize: 10 },
          { text: 'multi-column academic papers using', x: 60, y: 670, fontSize: 10 },
          { text: 'simple deterministic rules without', x: 60, y: 655, fontSize: 10 },
          { text: 'overfitting to any single journal.', x: 60, y: 640, fontSize: 10 },
          // 右欄 (sp2)：含句間較大間距模擬 LaTeX 左右對齊 + 結尾
          { text: '1 Introduction', x: 320, y: 710, fontSize: 12, font: 'helvetica-bold' as PdfTextDrawOp['font'] },
          { text: 'Modern papers mix figures, tables,', x: 320, y: 685, fontSize: 10 },
          { text: 'and running headers.', x: 320, y: 670, fontSize: 10 },
          { text: 'We verify both', x: 425, y: 670, fontSize: 10 },
          { text: 'reading order and column center.', x: 320, y: 655, fontSize: 10 },
          { text: 'Results stay consistent across runs.', x: 320, y: 640, fontSize: 10 },
        ],
      },
    ]);

    const doc = await parsePdfFile(pdf, 'two-col.pdf', undefined, {
      category: 'academic',
    });
    const active = doc.blocks.filter((b) => !b.skipped);
    const title = active.find((b) => b.text.includes('Two-Column Layout Study'));
    const abs = active.find((b) => b.text === 'Abstract');
    const intro = active.find((b) => b.text.includes('1 Introduction'));
    expect(title?.subPage).toBe(0);
    expect(abs?.subPage).toBe(1);
    expect(abs?.style?.alignment).toBe('center');
    expect(intro?.subPage).toBe(2);
    // 左欄正文不得與右欄標題誤合併
    const leftBody = active.find((b) => b.text.includes('overfitting'));
    expect(leftBody?.text).not.toContain('Introduction');
  });

  it('Recursive XY-Cut：垂直分隔線切開右導言與左雙層直排，並維持右→左、上→下順序', async () => {
    const addCol = (
      ops: PdfTextDrawOp[],
      text: string,
      x: number,
      startY: number,
      step: number,
      fontSize: number
    ) => {
      Array.from(text).forEach((ch, idx) => {
        ops.push({ text: ch, x, y: startY - idx * step, fontSize, font: 'cjk' });
      });
    };

    const ops: PdfTextDrawOp[] = [];
    // 右欄導言（跨全高，位於垂直分隔線 x=360 右側）
    addCol(ops, '右欄導言總述本期信息主旨與背景', 500, 760, 20, 16);
    addCol(ops, '幫助讀者進入基督之豐富的異象。', 470, 760, 20, 16);
    // 左側上半直排
    addCol(ops, '左上第一欄講述美地的豫表意義', 310, 760, 18, 16);
    addCol(ops, '左上第二欄說明流奶與蜜之地。', 280, 760, 18, 16);
    // 左側下半直排
    addCol(ops, '左下第一欄接著論到應許之祝福', 310, 380, 18, 16);
    addCol(ops, '左下第二欄解釋那靈作我們享受。', 280, 380, 18, 16);

    const doc = await parsePdfFile(
      buildPdfBytes([
        {
          ops,
          lines: [{ x1: 360, y1: 80, x2: 360, y2: 780 }],
        },
      ]),
      'xy-cut-divider.pdf',
      undefined,
      { category: 'prose', layoutDirection: 'vertical' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    const joined = active.map((b) => b.text).join('');
    expect(joined.indexOf('右欄導言')).toBeGreaterThanOrEqual(0);
    expect(joined.indexOf('右欄導言')).toBeLessThan(joined.indexOf('左上第一欄'));
    expect(joined.indexOf('左上第二欄')).toBeLessThan(joined.indexOf('左下第一欄'));
    expect([...new Set(active.map((b) => b.subPage))]).toEqual([0, 1, 2]);
  });

  it('直排多欄共同斷層：單欄小標凸起吃掉全寬空白溝時，仍能切開上下兩層直排', async () => {
    const addCol = (
      ops: PdfTextDrawOp[],
      text: string,
      x: number,
      startY: number,
      step: number,
      fontSize: number
    ) => {
      Array.from(text).forEach((ch, idx) => {
        ops.push({ text: ch, x, y: startY - idx * step, fontSize, font: 'cjk' });
      });
    };

    const ops: PdfTextDrawOp[] = [];
    // 四欄上下兩層直排，y=500..470 本有共同斷層，但第 2 欄凸起跨過該斷層
    addCol(ops, '上層甲欄講述第一個重要真理', 500, 760, 18, 16);
    addCol(ops, '上層乙欄小標凸起延伸跨進中段文字區', 470, 760, 18, 16);
    addCol(ops, '上層丙欄繼續說明生命的供應', 440, 760, 18, 16);
    addCol(ops, '上層丁欄總結上半頁信息重點。', 410, 760, 18, 16);

    addCol(ops, '下層甲欄開始第二段的交通。', 500, 420, 18, 16);
    addCol(ops, '下層丙欄接著闡明聖經啟示。', 440, 420, 18, 16);
    addCol(ops, '下層丁欄呼籲操練活在靈裏。', 410, 420, 18, 16);

    const doc = await parsePdfFile(
      buildPdfBytes([{ ops }]),
      'multi-col-gap.pdf',
      undefined,
      { category: 'prose', layoutDirection: 'vertical' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    const joined = active.map((b) => b.text).join('');
    expect(joined.indexOf('上層甲欄')).toBeLessThan(joined.indexOf('上層丁欄'));
    expect(joined.indexOf('上層丁欄')).toBeLessThan(joined.indexOf('下層甲欄'));
    expect(joined.indexOf('下層甲欄')).toBeLessThan(joined.indexOf('下層丁欄'));
    expect([...new Set(active.map((b) => b.subPage))]).toEqual([0, 1]);
  });

  it('跨頁延續性重排：僅在同實體頁內將樣式相容的延續子頁提前相接，並將不相關方框延後', async () => {
    const addCol = (
      ops: PdfTextDrawOp[],
      text: string,
      x: number,
      startY: number,
      step: number,
      fontSize: number
    ) => {
      Array.from(text).forEach((ch, idx) => {
        ops.push({ text: ch, x, y: startY - idx * step, fontSize, font: 'cjk' });
      });
    };

    // 第 1 頁末段未完句（無句號結尾），直排 16pt
    const p1Ops: PdfTextDrawOp[] = [];
    addCol(p1Ops, '前一頁結尾的句子尚未說完這裏先停在半途等待下頁', 500, 760, 18, 16);

    // 第 2 頁：上半為橫排獨立方框（3 行確保高度 >= 8%，預設位置在前），下半為直排 16pt 正文延續（應被提前至 sp=0）
    const p2Ops: PdfTextDrawOp[] = [
      { text: '這是一個獨立的橫排補充方框內容與前頁無關應延後。', x: 90, y: 720, fontSize: 16, font: 'cjk' },
      { text: '第二行補充說明文字用來確認跨頁延續性僅在頁內重排。', x: 90, y: 690, fontSize: 16, font: 'cjk' },
      { text: '第三行補充說明文字讓方框達到標準子頁高度門檻以上。', x: 90, y: 660, fontSize: 16, font: 'cjk' },
    ];
    addCol(p2Ops, '這一段直排正文承接前一頁尚未完成的長句繼續說明', 500, 420, 18, 16);
    addCol(p2Ops, '直排第二欄把整句真理清楚交代完畢。', 470, 420, 18, 16);

    const doc = await parsePdfFile(
      buildPdfBytes([{ ops: p1Ops }, { ops: p2Ops }]),
      'continuity-reorder.pdf',
      undefined,
      { category: 'prose', layoutDirection: 'vertical' }
    );
    const active = doc.blocks.filter((b) => !b.skipped);
    const fullText = active.map((b) => b.text).join('');
    // 跨頁延續子頁已被提前到獨立橫排方框之前
    expect(fullText.indexOf('承接前一頁')).toBeGreaterThanOrEqual(0);
    expect(fullText.indexOf('承接前一頁')).toBeLessThan(fullText.indexOf('獨立的橫排補充方框'));
    const boxBlock = active.find((b) => b.text.includes('獨立的橫排補充方框'));
    expect(boxBlock?.pageNumber).toBe(2);
    expect(boxBlock?.subPage).toBe(1);
  });

  it('忽略不可見 eoClip 裁切框、正規化康熙部首、濾除上標註號並跨類別歸位表格置中標籤', async () => {
    const doc = await parsePdfFile(
      buildPdfBytes([
        {
          width: 596,
          height: 842,
          clipRects: [
            { x: 0, y: 0, w: 298, h: 842 },
            { x: 298, y: 0, w: 298, h: 842 },
          ],
          ops: [
            { text: '神的話，來作\u2F63命與光，產\u2F63神的兒女', x: 184, y: 810, fontSize: 14, font: 'cjk-bold' },
            { text: '1:12', x: 34, y: 286.4, fontSize: 12, font: 'regular' },
            { text: '凡接受祂的，就是信入祂名的人，祂就賜', x: 65, y: 294.2, fontSize: 12, font: 'cjk' },
            { text: '他們權柄，成為', x: 65, y: 278.6, fontSize: 12, font: 'cjk' },
            { text: '2', x: 149, y: 283.7, fontSize: 7.2, font: 'regular' },
            { text: '神的兒女。', x: 153, y: 278.6, fontSize: 12, font: 'cjk' },
            { text: '話是神的解釋、說明和彰顯；(\u2F17\u2F0025)', x: 28, y: 120, fontSize: 12, font: 'cjk' },
          ],
        },
      ]),
      'gdocs-clip-and-superscript.pdf',
      undefined,
      { category: 'prose' }
    );
    const texts = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    expect(texts).toContain('神的話，來作生命與光，產生神的兒女');
    expect(texts).toContain('1:12 凡接受祂的，就是信入祂名的人，祂就賜他們權柄，成為神的兒女。');
    expect(texts).toContain('話是神的解釋、說明和彰顯；(十一25)');
  });
});
