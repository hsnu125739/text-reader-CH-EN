import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DocCategory } from '@reader/shared';
import { describe, expect, it } from 'vitest';
import { parsePdfFile, type PdfPageLineSnapshot } from '../../src/parsers/pdf';
import { preview, sha256 } from './baseline';

/**
 * pdf.ts 解構階段 0 黃金護欄 T3/T4：
 * - T3 中間層 PageLine 序列快照（assembleBlocks 前、除噪/重排後），
 *   使版面/建行/還原/除噪搬移的差異可定位到階段，而非只看最終 blocks。
 * - T4 FingerprintSignature 快照，護航範本指紋穩定性。
 * 快照存於各 corpus 案例旁 pdf-snapshot.json（public 合成案例，含文字預覽）。
 * 更新（須人審差異，紀律同 Q-18）：
 *   UPDATE_PDF_GOLDEN_SNAPSHOT=1 npm run test -w web -- test/corpus/pdf-golden.test.ts
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '../../../corpus/public');
const UPDATE_SNAPSHOT = process.env.UPDATE_PDF_GOLDEN_SNAPSHOT === '1';

/** 五類 × pdf 矩陣 + 直排 + 雙欄 A+B+D + 修法 C 合成案例（2027-01-02）完整清單 */
const EXPECTED_PDF_CASES = [
  'academic-pdf',
  'bible-outline-number-guard-pdf',
  'bible-outline-pdf',
  'bible-verse-label-column-pdf',
  'framed-table-pdf',
  'mixed-layout-multi-band-pdf',
  'prose-pdf',
  'sheet-music-pdf',
  'slides-pdf',
  'slides-two-column-pdf',
  'toc-leader-guard-pdf',
  'two-column-narrow-gutter-pdf',
  'two-column-partial-table-pdf',
  'two-column-sidebar-pdf',
  'vertical-pdf',
];

function discoverPdfCases(): string[] {
  return readdirSync(PUBLIC_DIR)
    .filter((name) => existsSync(path.join(PUBLIC_DIR, name, 'source.pdf')))
    .sort();
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function summarizeLine(line: PdfPageLineSnapshot) {
  return {
    page: line.pageNumber,
    ...(line.virtualPage !== undefined ? { virtualPage: line.virtualPage } : {}),
    ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
    band: line.band,
    colId: line.colId,
    layout: line.layout,
    category: line.category,
    isNoise: line.isNoise,
    isParagraphBreak: line.isParagraphBreak,
    fontSize: round(line.fontSize, 1),
    isBold: line.isBold,
    x: round(line.x, 1),
    y: round(line.y, 1),
    width: round(line.width, 1),
    ...(line.gapBeforeRatio !== undefined
      ? { gapBeforeRatio: round(line.gapBeforeRatio, 3) }
      : {}),
    textLength: line.text.length,
    textHash: sha256(line.text),
    textPreview: preview(line.text, 48),
  };
}

async function buildSnapshot(caseId: string) {
  const dir = path.join(PUBLIC_DIR, caseId);
  const caseData = JSON.parse(readFileSync(path.join(dir, 'case.json'), 'utf8')) as {
    category: DocCategory;
  };
  const raw = readFileSync(path.join(dir, 'source.pdf'));
  const buffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

  let observed: readonly PdfPageLineSnapshot[] | undefined;
  let observerCalls = 0;
  const result = await parsePdfFile(buffer, `${caseId}.pdf`, undefined, {
    category: caseData.category,
    onPageLinesForTest: (lines) => {
      observerCalls += 1;
      observed = lines;
    },
  });

  expect(observerCalls, `[${caseId}] observer 應恰呼叫一次`).toBe(1);
  expect(observed?.length, `[${caseId}] PageLine 序列不應為空`).toBeGreaterThan(0);
  expect(result.fingerprintSignature?.sourceKind).toBe('pdf');

  return {
    version: 1,
    caseId,
    fingerprintSignature: result.fingerprintSignature,
    pageLines: (observed ?? []).map(summarizeLine),
  };
}

describe('pdf.ts 階段 0 黃金快照（T3 PageLine / T4 指紋）', () => {
  it('corpus PDF 案例清單完整（五類 + 直排 + 雙欄 A+B+D）', () => {
    expect(discoverPdfCases()).toEqual(EXPECTED_PDF_CASES);
  });

  for (const caseId of EXPECTED_PDF_CASES) {
    it(`[${caseId}] PageLine 序列與指紋簽章快照`, async () => {
      const snapshot = await buildSnapshot(caseId);
      const snapshotPath = path.join(PUBLIC_DIR, caseId, 'pdf-snapshot.json');

      if (UPDATE_SNAPSHOT) {
        writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
        return;
      }

      expect(
        existsSync(snapshotPath),
        `[${caseId}] 缺少 pdf-snapshot.json，請先以 UPDATE_PDF_GOLDEN_SNAPSHOT=1 建立並人審`
      ).toBe(true);
      const stored = JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown;
      expect(
        snapshot,
        `[${caseId}] 中間層/指紋快照差異：解構搬移應為零差異；若屬預期行為變更，` +
          '須先人審差異再以 UPDATE_PDF_GOLDEN_SNAPSHOT=1 更新（紀律同 Q-18）'
      ).toEqual(stored);
    }, 30_000);
  }

  it('observer 收到摘要複本：回寫不影響解析結果', async () => {
    const dir = path.join(PUBLIC_DIR, 'prose-pdf');
    const raw = readFileSync(path.join(dir, 'source.pdf'));
    const buffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const result = await parsePdfFile(buffer, 'prose-pdf.pdf', undefined, {
      category: 'prose',
      onPageLinesForTest: (lines) => {
        for (const line of lines) {
          (line as { text: string }).text = 'OBSERVER-MUTATED';
        }
      },
    });
    expect(result.blocks.some((b) => b.text.includes('清晨的河畔'))).toBe(true);
    expect(result.blocks.some((b) => b.text.includes('OBSERVER-MUTATED'))).toBe(false);
  }, 30_000);
});
