import { describe, expect, it } from 'vitest';
import { parsePdfFile } from '../src/parsers/pdf';
import { buildPdfBytes, type PdfTextDrawOp } from './pdf-builder';

/**
 * pdf.ts 解構階段 2（B）前置 characterization：tagged PDF 結構樹提示路徑。
 * 階段 0 coverage 顯示 B 區僅 47.7%——extractPageStructHints／
 * mapStructRole／applyPdfStructureHints 的結構樹分支從未被觸發
 * （既有 corpus 與合成 PDF 皆無 StructTreeRoot，僅書籤樹有覆蓋）。
 * 本檔以 pdf-builder 合成帶結構樹的 PDF，鎖定搬移前現況行為，
 * 供 structure-hints.ts 純搬移後以同一測試驗證零差異。
 */
describe('tagged PDF 結構樹提示（B 區 characterization）', () => {
  it('H1／H2 結構角色鎖定標題層級，Caption／Note／Artifact 對應角色與 skipped', async () => {
    const ops: PdfTextDrawOp[] = [
      // 與內文同字級、無粗體：若無結構樹提示，不應被判為標題
      { text: 'Tagged Main Heading From Structure Tree', x: 72, y: 720, fontSize: 12, structRole: 'H1' },
      {
        text: 'Opening body paragraph establishes the normal twelve point body text size here.',
        x: 72,
        y: 684,
        fontSize: 12,
      },
      {
        text: 'Second body line keeps the paragraph going with ordinary prose content.',
        x: 72,
        y: 666,
        fontSize: 12,
      },
      { text: 'Tagged Sub Heading', x: 72, y: 612, fontSize: 12, structRole: 'H2' },
      {
        text: 'Body text after the sub heading continues the document with more prose lines.',
        x: 72,
        y: 576,
        fontSize: 12,
      },
      {
        text: 'Another ordinary line so the paragraph has enough weight as body content.',
        x: 72,
        y: 558,
        fontSize: 12,
      },
      { text: 'Figure caption from structure tree', x: 72, y: 504, fontSize: 12, structRole: 'Caption' },
      { text: 'Footnote note from structure tree', x: 72, y: 468, fontSize: 12, structRole: 'Note' },
      { text: 'Artifact watermark from structure', x: 72, y: 432, fontSize: 12, structRole: 'Artifact' },
      {
        text: 'Closing body paragraph wraps up the tagged document with final prose text.',
        x: 72,
        y: 396,
        fontSize: 12,
      },
    ];
    const result = await parsePdfFile(buildPdfBytes([{ ops }]), 'tagged.pdf', undefined, {
      category: 'prose',
    });
    const byText = new Map(result.blocks.map((b) => [b.text, b]));

    const h1 = byText.get('Tagged Main Heading From Structure Tree');
    expect(h1?.role).toBe('heading');
    expect(h1?.level).toBe(1);
    expect(h1?.skipped).toBe(false);

    const h2 = byText.get('Tagged Sub Heading');
    expect(h2?.role).toBe('heading');
    expect(h2?.level).toBe(2);

    const caption = byText.get('Figure caption from structure tree');
    expect(caption?.role).toBe('caption');
    expect(caption?.skipped).toBe(false);

    const note = byText.get('Footnote note from structure tree');
    expect(note?.role).toBe('footnote');
    expect(note?.skipped).toBe(true);

    const artifact = byText.get('Artifact watermark from structure');
    expect(artifact?.role).toBe('noise');
    expect(artifact?.skipped).toBe(true);

    // 未標記的內文不受結構樹影響
    expect(
      result.blocks.find((b) => b.text.includes('Opening body paragraph'))?.role
    ).toBe('body');
  });

  it('無結構樹的一般 PDF 不受影響（structHints 為空時原樣通過）', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: 'Plain Heading Sized Text', x: 72, y: 720, fontSize: 12 },
      {
        text: 'Plain body paragraph with enough ordinary prose to pass the scanned check easily.',
        x: 72,
        y: 684,
        fontSize: 12,
      },
      {
        text: 'Second plain line continues the paragraph in the same twelve point size.',
        x: 72,
        y: 666,
        fontSize: 12,
      },
    ];
    const result = await parsePdfFile(buildPdfBytes([{ ops }]), 'plain.pdf', undefined, {
      category: 'prose',
    });
    expect(result.blocks.length).toBeGreaterThan(0);
    expect(result.blocks.every((b) => b.role !== 'caption' && b.role !== 'footnote')).toBe(true);
  });
});
