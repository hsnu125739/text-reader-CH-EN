import { describe, expect, it } from 'vitest';
import { parseLocalFile } from '../src/app/orchestrator';
import {
  analyzePatternRects,
  tagMarginNoise,
  violatesTextHardVeto,
} from '../src/parsers/pdf/pattern-rects';
import { analyzeRecursiveCut } from '../src/parsers/pdf/recursive-cut';
import type { PatternPath, RawGlyph } from '../src/parsers/pdf/types';
import { buildPdfBytes, type PdfTextDrawOp } from './pdf-builder';

/**
 * 圖樣矩形強邊界 v3.1（2027-01-02 定案）合成測試：
 * 圓角框、相鄰框不合併、裝飾線捨棄、divider 防呆、包含樹框中框，
 * 加頁碼標記、文字硬否決、超時降級與整頁整合順序。
 */

const PAGE_W = 612;
const PAGE_H = 792;

function glyph(text: string, x: number, y: number, fontSize = 12): RawGlyph {
  return {
    str: text,
    x,
    y,
    width: text.length * fontSize,
    height: fontSize,
    fontSize,
    fontFamily: 'cjk',
    isRotatedVertical: false,
    isBold: false,
  };
}

/** 一行 CJK glyph（逐字 item，同真實 PDF 擷取形狀） */
function lineGlyphs(text: string, x: number, y: number, fontSize = 12): RawGlyph[] {
  return [...text].map((ch, i) => glyph(ch, x + i * fontSize, y, fontSize));
}

function path(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  extra?: Partial<PatternPath>
): PatternPath {
  return {
    x0,
    y0,
    x1,
    y1,
    source: 'vector',
    closed: true,
    paint: 'stroke',
    segmentCount: 10,
    ...extra,
  };
}

describe('pattern-rects v3.1：階段 1–3', () => {
  it('圓角框（fill+stroke 同 bbox）成 frame-text，框內文字歸屬正確', () => {
    const items = [
      ...lineGlyphs('框外標題文字內容', 72, 720),
      ...lineGlyphs('什麼是真正的自由', 360, 680),
      ...lineGlyphs('有沒有情況受轄制', 360, 658),
      ...lineGlyphs('想要得到自由嗎呢', 360, 636),
    ];
    const paths = [
      path(348, 620, 522, 700, { paint: 'fill', color: '#e8f0fe' }),
      path(348, 620, 522, 700),
    ];
    const result = analyzePatternRects(items, paths, PAGE_W, PAGE_H);
    expect(result.frames).toHaveLength(1);
    expect(result.frames[0].kind).toBe('frame-text');
    expect(result.frames[0].items.map((i) => i.str).join('')).toContain('什麼是真正的自由');
    expect(result.frames[0].chars).toBe(24);
  });

  it('相鄰框不合併（防呆 A：兩封閉大區重疊率 <0.05）', () => {
    const items = [
      ...lineGlyphs('第一個問題框內容文字', 360, 660),
      ...lineGlyphs('第一框第二行文字內容', 360, 638),
      ...lineGlyphs('第二個問題框內容文字', 360, 580),
      ...lineGlyphs('第二框第二行文字內容', 360, 558),
    ];
    // 兩框間距 12pt < 1.2 行高，鄰近合併本會吞併，防呆 A 擋下
    const paths = [path(348, 620, 522, 680), path(348, 540, 522, 608)];
    const result = analyzePatternRects(items, paths, PAGE_W, PAGE_H);
    expect(result.frames).toHaveLength(2);
    expect(result.frames.map((f) => f.chars).sort()).toEqual([20, 20]);
  });

  it('裝飾線捨棄：底線、行內高亮、全頁背景不形成框', () => {
    const items = [
      ...lineGlyphs('這是正文第一行內容文字啊', 72, 700),
      ...lineGlyphs('這是正文第二行內容文字啊', 72, 676),
      ...lineGlyphs('這是正文第三行內容文字啊', 72, 652),
    ];
    const paths = [
      path(0, 0, PAGE_W, PAGE_H, { paint: 'fill', color: '#ffffff' }), // 背景
      path(72, 697, 216, 698, { closed: false }), // 底線（貼文字底）
      path(70, 674, 218, 690, { paint: 'fill', color: '#fff59d' }), // 行內高亮
      path(72, 640, 80, 648), // 小裝飾塊
    ];
    const result = analyzePatternRects(items, paths, PAGE_W, PAGE_H);
    expect(result.frames).toHaveLength(0);
    expect(result.dividers).toHaveLength(0);
    expect(result.stats.filteredPaths).toBeGreaterThanOrEqual(3);
  });

  it('包含樹框中框：內框為子節點，文字歸最深框', () => {
    const items = [
      ...lineGlyphs('外框說明文字內容在這裡', 100, 720),
      ...lineGlyphs('內框重點文字內容在這裡', 140, 660),
      ...lineGlyphs('內框第二行文字內容在此', 140, 638),
    ];
    const paths = [path(84, 600, 500, 750), path(124, 620, 380, 690)];
    const result = analyzePatternRects(items, paths, PAGE_W, PAGE_H);
    expect(result.frames).toHaveLength(1);
    const outer = result.frames[0];
    expect(outer.children).toHaveLength(1);
    expect(outer.children[0].items.map((i) => i.str).join('')).toContain('內框重點');
    expect(outer.directItems.map((i) => i.str).join('')).toContain('外框說明');
    expect(outer.chars).toBe(11 + 22);
  });

  it('文字硬否決：合併吞入框間正文被拒（violatesTextHardVeto）', () => {
    const items = lineGlyphs('框與框之間的正文內容', 200, 500);
    const a = { x0: 72, y0: 560, x1: 240, y1: 640 };
    const b = { x0: 72, y0: 380, x1: 240, y1: 460 };
    const union = { x0: 72, y0: 380, x1: 240, y1: 640 };
    expect(violatesTextHardVeto(union, [a, b], items, 12)).toBe(true);
    // 無新增吞入文字時不否決
    expect(violatesTextHardVeto(union, [a, b], [], 12)).toBe(false);
  });

  it('階段 0 頁碼標記：單頁規則與跨頁重複', () => {
    const body = lineGlyphs('正文內容文字在這裡繼續寫', 72, 500);
    const pageNum = lineGlyphs('12', 300, 30, 10);
    const tagged = tagMarginNoise(
      [{ items: [...body, ...pageNum], width: PAGE_W, height: PAGE_H }],
      'horizontal'
    );
    expect(pageNum.every((g) => tagged.has(g))).toBe(true);
    expect(body.some((g) => tagged.has(g))).toBe(false);

    const pages = [1, 2, 3, 4].map((n) => ({
      items: [
        ...lineGlyphs('正文內容文字在這裡繼續寫', 72, 500),
        ...lineGlyphs(`期刊名稱第${n}期`, 72, 760, 10),
      ],
      width: PAGE_W,
      height: PAGE_H,
    }));
    const crossTagged = tagMarginNoise(pages, 'horizontal');
    const headerGlyphs = pages.flatMap((p) => p.items.slice(12));
    expect(headerGlyphs.every((g) => crossTagged.has(g))).toBe(true);
  });

  it('超時降級：保留圖片與含字框，捨棄小型無字圖表', () => {
    const items = lineGlyphs('框內文字內容在這裡啊', 100, 660);
    const paths = [
      path(84, 640, 300, 700),
      path(400, 600, 520, 720, { source: 'image', paint: 'fill' }),
      // 無字多路徑小圖表（pathCount 經合併累計）
      path(400, 300, 460, 360),
      path(400, 300, 460, 360),
      path(402, 302, 458, 358),
      path(404, 304, 456, 356),
    ];
    const result = analyzePatternRects(items, paths, PAGE_W, PAGE_H, {
      timeBudgetMs: -1,
    });
    expect(result.degraded).toBe(true);
    expect(result.frames.some((f) => f.kind === 'frame-text')).toBe(true);
    expect(result.frames.some((f) => f.source === 'image')).toBe(true);
    expect(
      result.frames.every((f) => f.chars > 0 || f.source === 'image')
    ).toBe(true);
  });
});

describe('pattern-rects v3.1：階段 4 divider 防呆與原子注入', () => {
  function bodyItems(): RawGlyph[] {
    const items: RawGlyph[] = [];
    for (let i = 0; i < 4; i++) {
      items.push(...lineGlyphs(`上段正文第${i + 1}行內容文字在這裡`, 72, 700 - i * 24));
    }
    for (let i = 0; i < 4; i++) {
      items.push(...lineGlyphs(`下段正文第${i + 1}行內容文字在這裡`, 72, 560 - i * 24));
    }
    return items;
  }

  it('全寬水平分隔線三條件全過 → divider 強切上下段', () => {
    const items = bodyItems();
    const paths = [path(72, 604, 540, 605, { closed: false })];
    const cut = analyzeRecursiveCut(items, {
      pageWidth: PAGE_W,
      pageHeight: PAGE_H,
      patternPaths: paths,
    });
    expect(cut.stats.dividerCuts).toBeGreaterThanOrEqual(1);
    expect(cut.leaves.length).toBeGreaterThanOrEqual(2);
    const firstText = cut.leaves[0].items.map((i) => i.str).join('');
    expect(firstText).toContain('上段');
    expect(firstText).not.toContain('下段');
  });

  it('短分隔線（寬 <0.25 區寬）不強切', () => {
    const items = bodyItems();
    const paths = [path(72, 604, 150, 605, { closed: false })];
    const cut = analyzeRecursiveCut(items, {
      pageWidth: PAGE_W,
      pageHeight: PAGE_H,
      patternPaths: paths,
    });
    expect(cut.stats.dividerCuts).toBe(0);
  });

  it('貫穿文字行的分隔線不強切（條件 1）', () => {
    const items = bodyItems();
    // 線位落在上段第二行文字帶內（y 676..688）
    const paths = [path(72, 681, 540, 682, { closed: false })];
    const cut = analyzeRecursiveCut(items, {
      pageWidth: PAGE_W,
      pageHeight: PAGE_H,
      patternPaths: paths,
    });
    expect(cut.stats.dividerCuts).toBe(0);
  });

  it('圓角問題框原子注入：獨立成葉、順序正確、採用 pattern-frame', () => {
    const items: RawGlyph[] = [
      ...lineGlyphs('頁面標題文字內容', 340, 760, 14),
      ...lineGlyphs('什麼是真正的自由呢', 360, 720),
      ...lineGlyphs('有沒有情況受轄制呢', 360, 698),
      ...lineGlyphs('左欄經文內容文字在這裡啊', 72, 640),
      ...lineGlyphs('左欄經文第二行內容文字啊', 72, 616),
      ...lineGlyphs('左欄經文第三行內容文字啊', 72, 592),
      ...lineGlyphs('左欄經文第四行內容文字啊', 72, 568),
      ...lineGlyphs('右欄註解內容文字在這裡啊', 340, 640),
      ...lineGlyphs('右欄註解第二行內容文字啊', 340, 616),
      ...lineGlyphs('右欄註解第三行內容文字啊', 340, 592),
      ...lineGlyphs('下半全寬段落內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 476),
      ...lineGlyphs('下半全寬第二行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 452),
      ...lineGlyphs('下半全寬第三行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 428),
      ...lineGlyphs('下半全寬第四行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 404),
    ];
    const paths = [
      path(348, 684, 522, 740, { paint: 'fill', color: '#e8f0fe' }),
      path(348, 684, 522, 740),
    ];
    const cut = analyzeRecursiveCut(items, {
      pageWidth: PAGE_W,
      pageHeight: PAGE_H,
      patternPaths: paths,
    });
    expect(cut.adopted).toBe(true);
    expect(cut.reasons).toContain('pattern-frame');
    const leafTexts = cut.leaves.map((l) => l.items.map((i) => i.str).join(''));
    const order = ['頁面標題', '什麼是真正的自由', '左欄經文', '右欄註解', '下半全寬'];
    let prev = -1;
    for (const marker of order) {
      const idx = leafTexts.findIndex((t) => t.includes(marker));
      expect(idx, `找不到葉：${marker}`).toBeGreaterThan(prev);
      prev = idx;
    }
    const boxLeaf = cut.leaves.find((l) =>
      l.items.some((i) => i.str === '什')
    );
    expect(boxLeaf?.framedKind).toBe('text');
    expect(boxLeaf?.fromPattern).toBe(true);
    // 框葉不含框外文字
    expect(boxLeaf?.items.map((i) => i.str).join('')).not.toContain('註解');
  });
});

describe('pattern-rects v3.1：整頁整合（圓角框 PDF）', () => {
  it('Google 文件形狀：標題→問題框→經文→註解→下半，框不切碎', async () => {
    // 逐字 op（同真實 PDF item 形狀；整行 op 會使 item 數 <20
    // 觸發 layout 單區回退）
    const line = (text: string, x: number, y: number, fontSize = 12): PdfTextDrawOp[] =>
      [...text].map((ch, i) => ({
        text: ch,
        x: x + i * fontSize,
        y,
        fontSize,
        font: 'cjk' as const,
      }));
    const ops: PdfTextDrawOp[] = [
      ...line('頁面標題文字內容在這裡', 340, 760, 14),
      ...line('什麼是真正的自由呢啊？', 360, 720),
      ...line('有沒有情況受轄制呢啊', 360, 698),
      ...line('想要得到自由嗎呢啊啊？', 360, 676),
      ...line('左欄經文內容文字在這裡啊啊', 72, 640),
      ...line('左欄經文第二行內容文字啊啊', 72, 616),
      ...line('左欄經文第三行內容文字啊啊', 72, 592),
      ...line('左欄經文第四行內容文字啊啊', 72, 568),
      ...line('左欄經文第五行內容文字啊啊', 72, 544),
      ...line('右欄註解內容文字在這裡啊啊', 340, 640),
      ...line('右欄註解第二行內容文字啊啊', 340, 616),
      ...line('右欄註解第三行內容文字啊啊', 340, 592),
      ...line('右欄註解第四行內容文字啊啊', 340, 568),
      ...line('下半全寬段落內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 476),
      ...line('下半全寬第二行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 452),
      ...line('下半全寬第三行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 428),
      ...line('下半全寬第四行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 404),
      ...line('下半全寬第五行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 380),
      ...line('下半全寬第六行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 356),
      ...line('下半全寬第七行內容文字在這裡繼續寫下去啊啊啊啊啊啊啊啊啊啊啊啊啊', 72, 332),
    ];
    const bytes = buildPdfBytes([
      {
        ops,
        roundedRects: [
          { x: 348, y: 662, w: 174, h: 82, r: 12, fillRgb: [0.91, 0.94, 0.99] },
        ],
      },
    ]);
    const doc = await parseLocalFile(
      new File([bytes], 'case.pdf', { type: 'application/pdf' }),
      undefined,
      { category: 'prose' }
    );
    const fullText = doc.blocks
      .filter((b) => !b.skipped)
      .map((b) => b.text)
      .join('\n');
    const order = ['頁面標題', '什麼是真正的自由', '左欄經文', '右欄註解', '下半全寬'];
    let prev = -1;
    for (const marker of order) {
      const idx = fullText.indexOf(marker);
      expect(idx, `找不到標記：${marker}`).toBeGreaterThan(prev);
      prev = idx;
    }
    // 問題框三行同屬一區塊（不逐行切碎）
    const boxBlock = doc.blocks.find((b) => b.text.includes('什麼是真正的自由'));
    expect(boxBlock?.text).toContain('有沒有情況受轄制');
    expect(boxBlock?.text).toContain('想要得到自由');
    expect(boxBlock?.text).not.toContain('右欄註解');
  });
});
