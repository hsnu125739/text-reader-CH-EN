import { describe, expect, it } from 'vitest';
import { parseLocalFile } from '../src/app/orchestrator';
import {
  analyzeRecursiveCut,
  detectFramedRegions,
  passesColumnGuards,
  type GraphicBlock,
} from '../src/parsers/pdf/recursive-cut';
import type { DividerLine, RawGlyph } from '../src/parsers/pdf/types';
import { buildPdfBytes, type PdfPageSpec, type PdfTextDrawOp } from './pdf-builder';

/**
 * 修法 C（2027-01-02 設計）：線框原子化＋遞迴最大溝切分＋護欄保留。
 * 合成案例：混合版面順序、圖說侵入欄溝、點線目錄、數據表、
 * 線框表格／圖片／側欄、部分高度雙欄帶、75/25 側欄（shadow 判定）。
 * 採用策略為保守式：僅超出 restore 四段模型的版面才採用遞迴結果，
 * 單一雙欄帶仍走既有路徑（shadow 未採用）。
 */

function makeFile(buffer: ArrayBuffer, name: string): File {
  return new File([buffer], name, { type: 'application/pdf' });
}

async function parseOps(
  pages: PdfPageSpec[],
  includeSkipped = false,
  category: 'prose' | 'sheet_music' = 'prose'
): Promise<string> {
  const doc = await parseLocalFile(makeFile(buildPdfBytes(pages), 'case.pdf'), undefined, {
    category,
  });
  return doc.blocks
    .filter((b) => includeSkipped || !b.skipped)
    .map((b) => b.text)
    .join('\n');
}

function expectOrder(fullText: string, markers: string[]): void {
  let prev = -1;
  for (const marker of markers) {
    const idx = fullText.indexOf(marker);
    expect(idx, `找不到標記：${marker}`).toBeGreaterThan(prev);
    prev = idx;
  }
}

/** CJK 單字寬 = 字級；以標記開頭、填充至指定字數 */
function line(marker: string, len: number, x: number, y: number, fontSize = 12): PdfTextDrawOp {
  const text = marker + '文'.repeat(Math.max(0, len - marker.length));
  return { text, x, y, fontSize, font: 'cjk' };
}
const full = (marker: string, y: number) => line(marker, 36, 72, y);
const leftCol = (marker: string, y: number) => line(marker, 15, 72, y);
const rightCol = (marker: string, y: number) => line(marker, 15, 300, y);

function bandOps(prefix: string, topY: number, rows = 5): PdfTextDrawOp[] {
  const ops: PdfTextDrawOp[] = [];
  for (let i = 0; i < rows; i++) {
    ops.push(leftCol(`${prefix}左第${i + 1}行`, topY - i * 22));
    ops.push(rightCol(`${prefix}右第${i + 1}行`, topY - i * 22));
  }
  return ops;
}

describe('修法 C：遞迴切分混合版面', () => {
  it('混合版面：全寬段夾兩個雙欄帶，逐帶左欄讀完才接右欄', async () => {
    const ops: PdfTextDrawOp[] = [
      full('頂段第一行', 700),
      full('頂段第二行', 678),
      full('頂段第三行', 656),
      ...bandOps('甲帶', 610),
      full('中段第一行', 480),
      full('中段第二行', 458),
      full('中段第三行', 436),
      ...bandOps('乙帶', 390),
      full('底段第一行', 260),
      full('底段第二行', 238),
      full('底段第三行', 216),
    ];
    const fullText = await parseOps([{ ops }]);
    expectOrder(fullText, [
      '頂段第一行',
      '甲帶左第1行',
      '甲帶左第5行',
      '甲帶右第1行',
      '甲帶右第5行',
      '中段第一行',
      '乙帶左第1行',
      '乙帶左第5行',
      '乙帶右第1行',
      '乙帶右第5行',
      '底段第一行',
    ]);
  });

  it('圖說侵入欄溝：圖說全寬行分隔上下雙欄帶，順序不錯位', async () => {
    const ops: PdfTextDrawOp[] = [
      ...bandOps('上帶', 680),
      full('圖說文字說明', 556),
      ...bandOps('下帶', 520),
      full('結尾第一行', 380),
      full('結尾第二行', 358),
    ];
    const fullText = await parseOps([{ ops }]);
    expectOrder(fullText, [
      '上帶左第1行',
      '上帶左第5行',
      '上帶右第1行',
      '上帶右第5行',
      '圖說文字說明',
      '下帶左第1行',
      '下帶左第5行',
      '下帶右第1行',
      '下帶右第5行',
      '結尾第一行',
    ]);
  });

  it('部分高度雙欄帶：跨度未達 restore 單溝門檻仍切分', async () => {
    const ops: PdfTextDrawOp[] = [];
    for (let i = 0; i < 6; i++) ops.push(full(`前段第${i + 1}行`, 700 - i * 18));
    ops.push(...bandOps('小帶', 580, 4));
    for (let i = 0; i < 6; i++) ops.push(full(`後段第${i + 1}行`, 470 - i * 18));
    const fullText = await parseOps([{ ops }]);
    expectOrder(fullText, [
      '前段第1行',
      '小帶左第1行',
      '小帶左第4行',
      '小帶右第1行',
      '小帶右第4行',
      '後段第1行',
    ]);
  });

  it('護欄 點線目錄（兩節）：標題、點線、頁碼維持同列順序不誤切', async () => {
    const ops: PdfTextDrawOp[] = [full('目錄上節標題', 720)];
    const titles = ['第一章緒論', '第二章文獻', '第三章方法', '第四章結果'];
    titles.forEach((t, i) => {
      const y = 680 - i * 28;
      ops.push(line(t, 12, 72, y));
      ops.push({ text: '. . . . . . . .', x: 300, y, fontSize: 12 });
      ops.push({ text: `${(i + 1) * 10}`, x: 505, y, fontSize: 12 });
    });
    ops.push(full('目錄下節標題', 560));
    const titles2 = ['第五章結論', '第六章附錄', '第七章索引', '第八章後記'];
    titles2.forEach((t, i) => {
      const y = 520 - i * 28;
      ops.push(line(t, 12, 72, y));
      ops.push({ text: '. . . . . . . .', x: 300, y, fontSize: 12 });
      ops.push({ text: `${(i + 5) * 10}`, x: 505, y, fontSize: 12 });
    });
    const fullText = await parseOps([{ ops }], true);
    expectOrder(fullText, ['第一章緒論', '10', '第二章文獻', '20', '第五章結論', '50', '第八章後記', '80']);
  });

  it('護欄 數據表（無線框短欄位）：欄內字距護欄擋下，維持逐列順序', async () => {
    const ops: PdfTextDrawOp[] = [full('數據表前段', 720), full('數據表前段續', 698)];
    for (let r = 0; r < 8; r++) {
      const y = 650 - r * 28;
      ops.push(line(`表列${r + 1}甲`, 8, 72, y));
      ops.push(line(`表列${r + 1}乙`, 8, 240, y));
      ops.push(line(`表列${r + 1}丙`, 8, 408, y));
    }
    ops.push(full('數據表後段', 400), full('數據表後段續', 378));
    const fullText = await parseOps([{ ops }]);
    expectOrder(fullText, [
      '數據表前段',
      '表列1甲',
      '表列1乙',
      '表列1丙',
      '表列2甲',
      '表列8丙',
      '數據表後段',
    ]);
  });
});

describe('修法 C：線框原子化', () => {
  const frameLines = (x0: number, y0: number, x1: number, y1: number) => [
    { x1: x0, y1: y1, x2: x1, y2: y1 },
    { x1: x0, y1: y0, x2: x1, y2: y0 },
    { x1: x0, y1: y0, x2: x0, y2: y1 },
    { x1: x1, y1: y0, x2: x1, y2: y1 },
  ];

  it('線框表格：整表原子化逐列還原，不被欄溝切成欄序', async () => {
    const ops: PdfTextDrawOp[] = [
      full('表格前段第一行', 700),
      full('表格前段第二行', 678),
      full('表格前段第三行', 656),
    ];
    for (let r = 0; r < 10; r++) {
      const y = 585 - r * 30;
      ops.push(line(`框表${r + 1}甲`, 8, 84, y));
      ops.push(line(`框表${r + 1}乙`, 8, 240, y));
      ops.push(line(`框表${r + 1}丙`, 8, 396, y));
    }
    ops.push(full('表格後段第一行', 240), full('表格後段第二行', 218), full('表格後段第三行', 196));
    const lines = [
      ...frameLines(72, 300, 540, 600),
      { x1: 228, y1: 300, x2: 228, y2: 600 },
      { x1: 384, y1: 300, x2: 384, y2: 600 },
      ...Array.from({ length: 9 }, (_, i) => ({
        x1: 72,
        y1: 330 + i * 30,
        x2: 540,
        y2: 330 + i * 30,
      })),
    ];
    const fullText = await parseOps([{ ops, lines }]);
    expectOrder(fullText, [
      '表格前段第一行',
      '框表1甲',
      '框表1乙',
      '框表1丙',
      '框表2甲',
      '框表10丙',
      '表格後段第一行',
    ]);
  });

  it('線框圖片：極少文字框不干擾切分，圖說維持原位順序', async () => {
    const ops: PdfTextDrawOp[] = [
      full('圖片前段第一行', 720),
      full('圖片前段第二行', 698),
      full('圖片前段第三行', 676),
      { text: '圖', x: 300, y: 470, fontSize: 12, font: 'cjk' },
      line('圖說文字說明圖片', 25, 156, 350),
      full('圖片後段第一行', 300),
      full('圖片後段第二行', 278),
      full('圖片後段第三行', 256),
    ];
    const fullText = await parseOps([{ ops, lines: frameLines(156, 380, 456, 580) }]);
    expectOrder(fullText, ['圖片前段第一行', '圖說文字說明圖片', '圖片後段第一行']);
  });

  it('混合版面：右上問題＋線框經文表＋右註解＋下全寬，順序正確（prose／歌譜誤判皆然）', async () => {
    // 幾何仿 Google 文件真實檔：標題／問題只在右半，經文在左線框
    // 表格、註解在右，下半全寬段跨過表格右緣分隔線的 x。
    const ops: PdfTextDrawOp[] = [
      line('標題文字在右上方', 14, 330, 790, 14),
      line('問題第一行內容在這裡', 13, 360, 740),
      line('問題第二行內容在這裡', 13, 360, 716),
      line('問題第三行內容在這裡', 13, 360, 660),
    ];
    for (let r = 0; r < 6; r++) {
      ops.push(line(`經文第${r + 1}行內容文字`, 16, 60, 575 - r * 32));
      ops.push(line(`註解第${r + 1}行內容文字說明`, 17, 345, 570 - r * 32));
    }
    ops.push(line('下段標題：', 5, 24, 336));
    for (let r = 0; r < 6; r++) ops.push(full(`下全寬第${r + 1}行`, 312 - r * 24));
    const lines = [
      ...frameLines(24, 380, 326, 592),
      { x1: 52, y1: 380, x2: 52, y2: 592 },
      ...Array.from({ length: 5 }, (_, i) => ({
        x1: 24,
        y1: 412 + i * 32,
        x2: 326,
        y2: 412 + i * 32,
      })),
    ];
    const markers = [
      '標題文字在右上方',
      '問題第一行',
      '問題第三行',
      '經文第1行',
      '經文第6行',
      '註解第1行',
      '註解第6行',
      '下段標題',
      '下全寬第1行',
      '下全寬第6行',
    ];
    expectOrder(await parseOps([{ ops, lines }]), markers);
    // 歌譜誤判：線框表格強證據覆寫類別排除，仍切欄不交錯
    expectOrder(await parseOps([{ ops, lines }], false, 'sheet_music'), markers);
  });

  it('線框側欄：框內長段落原子化，主欄讀完才接側欄', async () => {
    const ops: PdfTextDrawOp[] = [];
    for (let i = 0; i < 12; i++) ops.push(line(`主欄第${i + 1}行`, 20, 72, 680 - i * 24));
    for (let i = 0; i < 10; i++) ops.push(line(`側欄第${i + 1}行`, 13, 372, 660 - i * 24));
    const fullText = await parseOps([{ ops, lines: frameLines(360, 380, 540, 700) }]);
    expectOrder(fullText, ['主欄第1行', '主欄第12行', '側欄第1行', '側欄第10行']);
  });
});

// ── 單元層：shadow 判定與線框偵測 ────────────────────────────────

function glyph(text: string, x: number, y: number, fontSize = 12): RawGlyph {
  return {
    str: text,
    x,
    y,
    width: text.length * fontSize,
    height: fontSize,
    fontSize,
    fontFamily: '',
    isRotatedVertical: false,
    isBold: false,
  };
}
const gFull = (marker: string, y: number) => glyph(marker + '文'.repeat(36 - marker.length), 72, y);
const gLeft = (marker: string, y: number) => glyph(marker + '文'.repeat(15 - marker.length), 72, y);
const gRight = (marker: string, y: number) => glyph(marker + '文'.repeat(15 - marker.length), 300, y);

describe('修法 C：shadow 採用判定', () => {
  it('單一雙欄帶 shadow 未採用（restore 四段模型已足夠，零回歸）', () => {
    const items: RawGlyph[] = [gFull('標題行', 720)];
    for (let i = 0; i < 8; i++) {
      items.push(gLeft(`左行${i}`, 680 - i * 22), gRight(`右行${i}`, 680 - i * 22));
    }
    const analysis = analyzeRecursiveCut(items, { pageWidth: 612, pageHeight: 792 });
    expect(analysis.adopted).toBe(false);
    expect(analysis.stats.bandCuts + analysis.stats.xCuts).toBeGreaterThan(0);
  });

  it('75/25 側欄 shadow 未採用（單帶走 restore 掃描）', () => {
    const items: RawGlyph[] = [];
    for (let i = 0; i < 10; i++) {
      items.push(glyph(`主欄第${i}行` + '文'.repeat(22), 54, 680 - i * 22));
    }
    for (let i = 0; i < 6; i++) {
      items.push(glyph(`側欄${i}提示` + '文'.repeat(4), 420, 680 - i * 22));
    }
    const analysis = analyzeRecursiveCut(items, { pageWidth: 612, pageHeight: 792 });
    expect(analysis.adopted).toBe(false);
    expect(analysis.leaves.length).toBe(2);
  });

  it('多雙欄帶 shadow 採用並記錄理由', () => {
    const items: RawGlyph[] = [gFull('頂段', 720), gFull('頂段續', 698)];
    for (let i = 0; i < 5; i++) {
      items.push(gLeft(`甲左${i}`, 650 - i * 22), gRight(`甲右${i}`, 650 - i * 22));
    }
    items.push(gFull('中段', 520), gFull('中段續', 498));
    for (let i = 0; i < 5; i++) {
      items.push(gLeft(`乙左${i}`, 450 - i * 22), gRight(`乙右${i}`, 450 - i * 22));
    }
    items.push(gFull('底段', 300), gFull('底段續', 278));
    const analysis = analyzeRecursiveCut(items, { pageWidth: 612, pageHeight: 792 });
    expect(analysis.adopted).toBe(true);
    expect(analysis.reasons.length).toBeGreaterThan(0);
  });

  it('歌譜排除：enableTwoColumnSplit=false 不切 X 刀；記譜內容啟發式亦擋', () => {
    const items: RawGlyph[] = [gFull('頂段', 720)];
    for (let i = 0; i < 5; i++) {
      items.push(gLeft(`甲左${i}`, 680 - i * 22), gRight(`甲右${i}`, 680 - i * 22));
    }
    items.push(gFull('中段', 540));
    for (let i = 0; i < 5; i++) {
      items.push(gLeft(`乙左${i}`, 500 - i * 22), gRight(`乙右${i}`, 500 - i * 22));
    }
    const disabled = analyzeRecursiveCut(items, {
      pageWidth: 612,
      pageHeight: 792,
      enableTwoColumnSplit: false,
    });
    expect(disabled.stats.xCuts).toBe(0);
    expect(disabled.adopted).toBe(false);

    const notation: RawGlyph[] = [];
    for (let i = 0; i < 8; i++) {
      notation.push(glyph('1 2 3 5', 72, 680 - i * 30));
      notation.push(glyph('6 5 3 2', 340, 680 - i * 30));
      notation.push(glyph('C', 72, 665 - i * 30));
      notation.push(glyph('G', 340, 665 - i * 30));
    }
    notation.push(gFull('中段分隔', 420));
    for (let i = 0; i < 8; i++) {
      notation.push(glyph('1 2 3 5', 72, 380 - i * 30));
      notation.push(glyph('6 5 3 2', 340, 380 - i * 30));
    }
    const sheet = analyzeRecursiveCut(notation, { pageWidth: 612, pageHeight: 792 });
    expect(sheet.stats.xCuts).toBe(0);
    expect(sheet.adopted).toBe(false);
  });

  it('線框偵測：閉合性把關（缺一邊不原子化）、表格／圖片／文字判定', () => {
    const frame: DividerLine[] = [
      { orientation: 'h', pos: 600, start: 72, end: 540 },
      { orientation: 'h', pos: 300, start: 72, end: 540 },
      { orientation: 'v', pos: 72, start: 300, end: 600 },
      { orientation: 'v', pos: 540, start: 300, end: 600 },
    ];
    const tableItems: RawGlyph[] = [];
    for (let r = 0; r < 6; r++) {
      tableItems.push(glyph(`欄位甲${r}資料`, 84, 560 - r * 40));
      tableItems.push(glyph(`欄位乙${r}資料`, 300, 560 - r * 40));
    }
    const table = detectFramedRegions(tableItems, frame, 612, 792);
    expect(table).toHaveLength(1);
    expect(table[0].kind).toBe('table');

    const image = detectFramedRegions([glyph('圖', 300, 450)], frame, 612, 792);
    expect(image).toHaveLength(1);
    expect(image[0].kind).toBe('image');

    const textItems: RawGlyph[] = [];
    for (let i = 0; i < 8; i++) textItems.push(gFull(`框內長段落第${i}行`, 560 - i * 24));
    const text = detectFramedRegions(textItems, frame, 612, 792);
    expect(text).toHaveLength(1);
    expect(text[0].kind).toBe('text');

    const open = detectFramedRegions(tableItems, frame.slice(0, 3), 612, 792);
    expect(open).toHaveLength(0);
  });
});

describe('圖表強邊界', () => {
  const frameLines = (x0: number, y0: number, x1: number, y1: number) => [
    { x1: x0, y1: y1, x2: x1, y2: y1 },
    { x1: x0, y1: y0, x2: x1, y2: y0 },
    { x1: x0, y1: y0, x2: x0, y2: y1 },
    { x1: x1, y1: y0, x2: x1, y2: y1 },
  ];
  const tableOps = (prefix: string, topY: number, rows = 6): PdfTextDrawOp[] => {
    const ops: PdfTextDrawOp[] = [];
    for (let r = 0; r < rows; r++) {
      const y = topY - r * 30;
      ops.push(line(`${prefix}${r + 1}甲`, 8, 84, y));
      ops.push(line(`${prefix}${r + 1}乙`, 8, 240, y));
      ops.push(line(`${prefix}${r + 1}丙`, 8, 396, y));
    }
    return ops;
  };
  const tableLines = (y0: number, y1: number) => [
    ...frameLines(72, y0, 540, y1),
    { x1: 228, y1: y0, x2: 228, y2: y1 },
    { x1: 384, y1: y0, x2: 384, y2: y1 },
  ];

  it('緊貼間距：框上下文字間距未達 Y 溝門檻仍沿強邊界分離', async () => {
    // 框頂 600、框底 380；上文基線 606（溝 6pt）、下文基線 356
    // （溝 12pt），皆未達 Y 溝門檻 max(1.2×12, 2.5%×792)=19.8pt
    const ops: PdfTextDrawOp[] = [
      full('緊貼上文第一行', 630),
      full('緊貼上文第二行', 606),
      ...tableOps('緊表', 570),
      full('緊貼下文第一行', 356),
      full('緊貼下文第二行', 332),
    ];
    const fullText = await parseOps([{ ops, lines: tableLines(380, 600) }]);
    expectOrder(fullText, [
      '緊貼上文第一行',
      '緊貼上文第二行',
      '緊表1甲',
      '緊表1乙',
      '緊表6丙',
      '緊貼下文第一行',
      '緊貼下文第二行',
    ]);
  });

  it('貼欄邊：左表格右註解同帶，強邊界隔離後左表先於右註解', async () => {
    const ops: PdfTextDrawOp[] = [full('貼邊上文第一行', 720), full('貼邊上文第二行', 698)];
    for (let r = 0; r < 6; r++) {
      ops.push(line(`左表${r + 1}甲`, 8, 36, 620 - r * 32));
      ops.push(line(`左表${r + 1}乙`, 8, 180, 620 - r * 32));
      ops.push(line(`右註第${r + 1}行內容文字說明`, 17, 345, 615 - r * 32));
    }
    ops.push(full('貼邊下文第一行', 380), full('貼邊下文第二行', 358));
    const lines = [
      ...frameLines(24, 420, 326, 640),
      { x1: 168, y1: 420, x2: 168, y2: 640 },
    ];
    const fullText = await parseOps([{ ops, lines }]);
    expectOrder(fullText, [
      '貼邊上文第一行',
      '左表1甲',
      '左表6乙',
      '右註第1行',
      '右註第6行',
      '貼邊下文第一行',
    ]);
  });

  it('雙圖表堆疊：兩表夾緊貼中段，逐表隔離順序正確', async () => {
    const ops: PdfTextDrawOp[] = [
      full('雙表上文第一行', 736),
      ...tableOps('上表', 676, 4),
      full('雙表中段文字行', 536),
      ...tableOps('下表', 496, 4),
      full('雙表下文第一行', 356),
    ];
    const lines = [...tableLines(560, 700), ...tableLines(380, 520)];
    const fullText = await parseOps([{ ops, lines }]);
    expectOrder(fullText, [
      '雙表上文第一行',
      '上表1甲',
      '上表4丙',
      '雙表中段文字行',
      '下表1甲',
      '下表4丙',
      '雙表下文第一行',
    ]);
  });

  it('裝飾框護欄：實質文字跨越框邊界時不被強切吞入表格葉', () => {
    const frame: DividerLine[] = [
      { orientation: 'h', pos: 600, start: 156, end: 456 },
      { orientation: 'h', pos: 380, start: 156, end: 456 },
      { orientation: 'v', pos: 156, start: 380, end: 600 },
      { orientation: 'v', pos: 456, start: 380, end: 600 },
      { orientation: 'v', pos: 306, start: 380, end: 600 },
    ];
    const items: RawGlyph[] = [gFull('框上正文行', 680), gFull('框上正文續', 656)];
    for (let r = 0; r < 5; r++) {
      items.push(glyph(`欄位甲${r}資料`, 180, 560 - r * 36));
      items.push(glyph(`欄位乙${r}資料`, 330, 560 - r * 36));
      // 中心在框外、bbox 跨入框內的正文行（裝飾框／假框形狀）
      items.push(glyph(`跨界正文第${r + 1}行內容文字`, 60, 545 - r * 36));
    }
    items.push(gFull('框下正文行', 330), gFull('框下正文續', 306));
    const analysis = analyzeRecursiveCut(items, {
      pageWidth: 612,
      pageHeight: 792,
      dividers: frame,
    });
    expect(analysis.stats.framed).toContain('table');
    // 跨界正文不併入表格葉、不遺失（強切被護欄擋下後由既有
    // 分隔線／空白溝邏輯分離，表格再與上下正文隔離）
    const tableLeaf = analysis.leaves.find((l) => l.framedKind === 'table');
    expect(tableLeaf).toBeDefined();
    expect(tableLeaf!.items.map((i) => i.str).join('')).not.toContain('跨界正文');
    const allText = analysis.leaves
      .flatMap((l) => l.items.map((i) => i.str))
      .join('');
    expect(allText).toContain('跨界正文第1行');
    expect(allText).toContain('跨界正文第5行');
  });

  it('強邊界計數：正常線框表格隔離記錄 strongCuts 且成獨立葉', () => {
    const frame: DividerLine[] = [
      { orientation: 'h', pos: 600, start: 72, end: 540 },
      { orientation: 'h', pos: 380, start: 72, end: 540 },
      { orientation: 'v', pos: 72, start: 380, end: 600 },
      { orientation: 'v', pos: 540, start: 380, end: 600 },
      { orientation: 'v', pos: 306, start: 380, end: 600 },
    ];
    const items: RawGlyph[] = [gFull('表上正文行', 612)];
    for (let r = 0; r < 5; r++) {
      items.push(glyph(`欄位甲${r}資料`, 96, 560 - r * 36));
      items.push(glyph(`欄位乙${r}資料`, 330, 560 - r * 36));
    }
    items.push(gFull('表下正文行', 356));
    const analysis = analyzeRecursiveCut(items, {
      pageWidth: 612,
      pageHeight: 792,
      dividers: frame,
    });
    expect(analysis.stats.strongCuts).toBe(1);
    expect(analysis.leaves.some((l) => l.framedKind === 'table')).toBe(true);
    expect(analysis.adopted).toBe(true);
  });
});

describe('圖案佔位護欄計量', () => {
  const tableGraphic: GraphicBlock = {
    kind: 'graphic',
    framedKind: 'table',
    x0: 24,
    x1: 326,
    y0: 380,
    y1: 592,
    chars: 120,
  };
  const rightText = Array.from({ length: 6 }, (_, i) =>
    glyph(`註解第${i + 1}行內容文字說明`, 345, 570 - i * 32)
  );

  it('表格圖案以高度換算等效列數滿足 minRows，不造假文字', () => {
    expect(
      passesColumnGuards(
        { items: [], graphics: [tableGraphic] },
        { items: rightText, graphics: [] },
        19,
        12,
        3
      )
    ).toBe(true);
  });

  it('圖片圖案只計一列，單圖一側不滿足 minRows', () => {
    expect(
      passesColumnGuards(
        { items: [], graphics: [{ ...tableGraphic, framedKind: 'image' }] },
        { items: rightText, graphics: [] },
        19,
        12,
        3
      )
    ).toBe(false);
  });

  it('圖案不稀釋行尾逗號配對比例', () => {
    const leftText = Array.from({ length: 4 }, (_, i) =>
      glyph(`左欄句子第${i + 1}行，`, 72, 570 - i * 32)
    );
    const pairedRight = Array.from({ length: 4 }, (_, i) =>
      glyph(`右欄句子第${i + 1}行文字`, 345, 570 - i * 32)
    );
    expect(
      passesColumnGuards(
        { items: leftText, graphics: [tableGraphic] },
        { items: pairedRight, graphics: [] },
        19,
        12,
        3
      )
    ).toBe(false);
  });
});
