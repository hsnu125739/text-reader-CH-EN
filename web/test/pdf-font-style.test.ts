import { describe, expect, it } from 'vitest';
import { parsePdfFile } from '../src/parsers/pdf';
import { buildPdfBytes, type PdfTextDrawOp } from './pdf-builder';

/**
 * pdf.ts 解構階段 2（D）前置 characterization：operator list 填色擷取路徑。
 * 階段 0 coverage 顯示 D 區僅 75.1%——非黑色填色（rgbArgsToHex／
 * toHexByte／setFillRGBColor 分支）從未被觸發（pdf-builder 原不支援
 * 填色指令）。本檔以 builder 新增的 fillRgb 合成彩色文字 PDF，
 * 鎖定搬移前現況行為，供 font-style.ts 純搬移後以同一測試驗證零差異。
 */
describe('PDF 文字填色擷取（D 區 characterization）', () => {
  it('非黑色填色進入區塊 style.color，黑色內文不帶 color', async () => {
    const ops: PdfTextDrawOp[] = [
      // 深紅標題（0.8, 0, 0 → #cc0000）
      {
        text: 'Colored Heading In Dark Red',
        x: 72,
        y: 720,
        fontSize: 16,
        font: 'bold',
        fillRgb: [0.8, 0, 0],
      },
      {
        text: 'Opening body paragraph in default black establishes the body text size.',
        x: 72,
        y: 684,
        fontSize: 12,
      },
      {
        text: 'Second body line continues the paragraph with ordinary black prose text.',
        x: 72,
        y: 666,
        fontSize: 12,
      },
      // 藍色小節標題（0, 0, 0.8 → #0000cc）
      {
        text: 'Blue Sub Heading',
        x: 72,
        y: 612,
        fontSize: 14,
        font: 'bold',
        fillRgb: [0, 0, 0.8],
      },
      {
        text: 'Body text after the blue heading returns to default black prose content.',
        x: 72,
        y: 576,
        fontSize: 12,
      },
      {
        text: 'Closing line wraps up the colored document with enough black body text.',
        x: 72,
        y: 558,
        fontSize: 12,
      },
    ];
    const result = await parsePdfFile(buildPdfBytes([{ ops }]), 'colored.pdf', undefined, {
      category: 'prose',
    });

    const red = result.blocks.find((b) => b.text.includes('Colored Heading'));
    expect(red?.style?.color).toBe('#cc0000');

    const blue = result.blocks.find((b) => b.text.includes('Blue Sub Heading'));
    expect(blue?.style?.color).toBe('#0000cc');

    const body = result.blocks.find((b) => b.text.includes('Opening body paragraph'));
    expect(body?.style?.color).toBeUndefined();
  });

  it('近黑填色（印刷墨色）視為預設黑，不產生 color', async () => {
    const ops: PdfTextDrawOp[] = [
      {
        text: 'Near Black Heading Text Here',
        x: 72,
        y: 720,
        fontSize: 16,
        font: 'bold',
        // rgbArgsToHex 門檻：r/g/b 皆 <= 8（0–255 制）視為預設黑；
        // 0.02 * 255 ≈ 5，屬近黑
        fillRgb: [0.02, 0.02, 0.02],
      },
      {
        text: 'Body paragraph follows with enough ordinary prose for the scanned check.',
        x: 72,
        y: 684,
        fontSize: 12,
      },
      {
        text: 'Second body line keeps the paragraph going in the same twelve point size.',
        x: 72,
        y: 666,
        fontSize: 12,
      },
    ];
    const result = await parsePdfFile(buildPdfBytes([{ ops }]), 'near-black.pdf', undefined, {
      category: 'prose',
    });
    const heading = result.blocks.find((b) => b.text.includes('Near Black Heading'));
    expect(heading).toBeDefined();
    expect(heading?.style?.color).toBeUndefined();
  });

  it('頁面 cm 變換下填色與分隔線仍正確（transform／矩陣運算分支）', async () => {
    // 0.5 縮放：座標與字級皆以 2 倍撰寫，變換後與一般頁面等效；
    // 水平分隔線在變換空間長 936，變換後 468，仍應被辨識為 divider
    // 而不干擾文字還原（mulMatrix／applyMatrix 非單位矩陣路徑）。
    const ops: PdfTextDrawOp[] = [
      {
        text: 'Scaled Colored Heading',
        x: 144,
        y: 1440,
        fontSize: 32,
        font: 'bold',
        fillRgb: [0.8, 0, 0],
      },
      {
        text: 'Scaled body paragraph in default black establishes the body text size.',
        x: 144,
        y: 1368,
        fontSize: 24,
      },
      {
        text: 'Second scaled body line continues the paragraph with ordinary prose.',
        x: 144,
        y: 1332,
        fontSize: 24,
      },
    ];
    const result = await parsePdfFile(
      buildPdfBytes([
        {
          ops,
          transform: [0.5, 0, 0, 0.5, 0, 0],
          lines: [{ x1: 144, y1: 1404, x2: 1080, y2: 1404 }],
        },
      ]),
      'scaled.pdf',
      undefined,
      { category: 'prose' }
    );
    const heading = result.blocks.find((b) => b.text.includes('Scaled Colored Heading'));
    expect(heading?.style?.color).toBe('#cc0000');
    expect(
      result.blocks.find((b) => b.text.includes('Scaled body paragraph'))?.role
    ).toBe('body');
  });
});
