import { describe, expect, it } from 'vitest';
import { parseLocalFile } from '../src/core/pipeline';
import { parsePdfFile } from '../src/parsers/pdf';
import { buildPdfBytes, type PdfTextDrawOp } from './pdf-builder';

function makeFile(buffer: ArrayBuffer, name: string, type = 'application/pdf'): File {
  return new File([buffer], name, { type });
}

describe('PDF 智慧解析與中文直／橫排還原（真實 PDF 二進位測試）', () => {
  it('阻擋純圖片／空白掃描版 PDF 並提示不支援 OCR', async () => {
    const emptyPdf = buildPdfBytes([{ ops: [] }, { ops: [] }]);
    await expect(parsePdfFile(emptyPdf, 'scanned.pdf')).rejects.toThrow(/OCR|掃描/);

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
    expect(doc.blocks[0].role).toBe('h1');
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

    expect(doc.detectedLayout).toBe('mixed');
    const rolesByText = new Map(doc.blocks.map((b) => [b.text, b.role]));
    expect(rolesByText.get('Main Document Title')).toBe('h1');
    expect(rolesByText.get('Section Overview')).toBe('h2');
    expect(rolesByText.get('1.1 Core Architecture')).toBe('h3');
  });
});
