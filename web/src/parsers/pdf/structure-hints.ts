// pdf.ts 解構階段 2（B）：PDF 書籤樹／結構樹提示擷取與套用。
// 自 parsers/pdf.ts B 區逐字搬移（僅加上 export，註解隨程式搬），
// 演算法／分支零改變。與主流程僅以 PdfOutlineHint[]／PdfStructHint[]
// 交接。搬移前已補 tagged PDF characterization 測試
// （web/test/pdf-structure-hints.test.ts）鎖定結構樹路徑行為。
import type {
  BlockRole,
  DocCategory,
  StyleFingerprint,
  TextBlock,
} from '@reader/shared';
import type * as PdfjsType from 'pdfjs-dist';
import type { BlockLayoutHint } from '../../core/structure/numbering';

export interface PdfOutlineHint {
  pageNumber: number;
  titleNorm: string;
  level: number;
}

export interface PdfStructHint {
  pageNumber: number;
  textNorm: string;
  role: BlockRole;
  level?: number;
}

function normalizeStructureText(text: string): string {
  return text.replace(/[\s\u00A0\u3000.,;:!?，。；：！？、（）()「」『』《》—–-]+/g, '').toLowerCase();
}

function mapStructRole(structRole: string): { role: BlockRole; level?: number } | null {
  const r = structRole.toUpperCase();
  const hMatch = r.match(/^H([1-6])$/);
  if (hMatch) return { role: 'heading', level: Number.parseInt(hMatch[1], 10) };
  if (r === 'CAPTION') return { role: 'caption' };
  if (r === 'NOTE') return { role: 'footnote' };
  if (r === 'TOC' || r === 'TOCI') return { role: 'toc' };
  if (r === 'ARTIFACT') return { role: 'noise' };
  return null;
}

export async function extractPdfOutlineHints(
  pdfDoc: PdfjsType.PDFDocumentProxy
): Promise<PdfOutlineHint[]> {
  let outline: Awaited<ReturnType<PdfjsType.PDFDocumentProxy['getOutline']>>;
  try {
    outline = await pdfDoc.getOutline();
  } catch {
    return [];
  }
  if (!outline || outline.length === 0) return [];

  const hints: PdfOutlineHint[] = [];
  const walk = async (nodes: typeof outline, depth: number) => {
    const level = Math.max(1, depth + 1);
    for (const item of nodes) {
      try {
        const titleNorm = normalizeStructureText(item.title ?? '');
        if (titleNorm && item.dest) {
          const dest =
            typeof item.dest === 'string'
              ? await pdfDoc.getDestination(item.dest)
              : item.dest;
          if (Array.isArray(dest) && dest[0]) {
            const pageIndex = await pdfDoc.getPageIndex(dest[0] as never);
            if (Number.isInteger(pageIndex) && pageIndex >= 0) {
              hints.push({ pageNumber: pageIndex + 1, titleNorm, level });
            }
          }
        }
      } catch {
        // 單一書籤目標解析失敗時安全忽略
      }
      if (item.items && item.items.length > 0) {
        await walk(item.items, depth + 1);
      }
    }
  };
  await walk(outline, 0);
  return hints;
}

export type PdfStructNode = Awaited<ReturnType<PdfjsType.PDFPageProxy['getStructTree']>>;
export type PdfStructChild = PdfStructNode['children'][number];

export async function extractPageStructHints(
  page: PdfjsType.PDFPageProxy,
  pageNumber: number
): Promise<PdfStructHint[]> {
  // eslint-disable-next-line no-useless-assignment -- 逐字搬移保留原寫法（pdf.ts 原排除 lint）
  let tree: PdfStructNode | null = null;
  try {
    tree = await page.getStructTree();
  } catch {
    return [];
  }
  if (!tree || !tree.children || tree.children.length === 0) return [];

  const mcidText = new Map<string, string>();
  try {
    const mc = await page.getTextContent({ includeMarkedContent: true });
    let activeId: string | null = null;
    for (const item of mc.items) {
      if ('type' in item) {
        if (item.type === 'beginMarkedContentProps' || item.type === 'beginMarkedContent') {
          activeId = 'id' in item && typeof item.id === 'string' ? item.id : null;
        } else if (item.type === 'endMarkedContent') {
          activeId = null;
        }
      } else if (activeId && 'str' in item && item.str) {
        mcidText.set(activeId, (mcidText.get(activeId) ?? '') + item.str);
      }
    }
  } catch {
    return [];
  }

  const hints: PdfStructHint[] = [];
  const collectText = (node: PdfStructChild): string => {
    if ('type' in node) {
      return node.type === 'content' && node.id ? (mcidText.get(node.id) ?? '') : '';
    }
    return (node.children ?? []).map(collectText).join('');
  };

  const walk = (node: PdfStructChild) => {
    if ('type' in node) return;
    const mapped = mapStructRole(node.role ?? '');
    if (mapped) {
      const textNorm = normalizeStructureText(collectText(node));
      if (textNorm) {
        hints.push({
          pageNumber,
          textNorm,
          role: mapped.role,
          ...(mapped.level !== undefined ? { level: mapped.level } : {}),
        });
      }
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  walk(tree);
  return hints;
}

export function applyPdfStructureHints(
  blocks: TextBlock[],
  hintsById: Map<string, BlockLayoutHint>,
  outlineHints: readonly PdfOutlineHint[],
  structHints: readonly PdfStructHint[],
  category: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>
): TextBlock[] {
  if (outlineHints.length === 0 && structHints.length === 0) return blocks;

  const outlineByPage = new Map<number, Map<string, number>>();
  for (const h of outlineHints) {
    let map = outlineByPage.get(h.pageNumber);
    if (!map) {
      map = new Map();
      outlineByPage.set(h.pageNumber, map);
    }
    if (!map.has(h.titleNorm)) map.set(h.titleNorm, h.level);
  }

  const structByPage = new Map<number, Map<string, { role: BlockRole; level?: number }>>();
  for (const s of structHints) {
    let map = structByPage.get(s.pageNumber);
    if (!map) {
      map = new Map();
      structByPage.set(s.pageNumber, map);
    }
    if (!map.has(s.textNorm)) map.set(s.textNorm, { role: s.role, level: s.level });
  }

  return blocks.map((block) => {
    if (block.pageNumber === undefined) return block;
    const norm = normalizeStructureText(block.text);
    if (!norm) return block;

    // 書籤真值優先鎖定標題與明確層級（但不覆寫已辨識的 verse / noise / toc），並同步寫入 block.style
    const withExplicitLevel = (block: TextBlock, level: number): StyleFingerprint => {
      const prevHint = hintsById.get(block.id) ?? block.style ?? {};
      const nextHint = { ...prevHint, explicitHeadingLevel: level };
      hintsById.set(block.id, nextHint);
      return { ...(block.style ?? {}), explicitHeadingLevel: level };
    };
    const outlineLevel = outlineByPage.get(block.pageNumber)?.get(norm);
    if (outlineLevel !== undefined) {
      if (block.role === 'verse' || block.role === 'noise' || block.role === 'toc') {
        return block;
      }
      return {
        ...block,
        role: 'heading' as BlockRole,
        ruleRole: 'heading' as BlockRole,
        style: withExplicitLevel(block, outlineLevel),
        skipped: false,
      };
    }

    const structHit = structByPage.get(block.pageNumber)?.get(norm);
    if (structHit) {
      if (block.role === 'verse' || block.role === 'noise' || block.role === 'toc') {
        return block;
      }
      const isStructHeading = structHit.role === 'heading';
      const pageCat = pageCategories?.[block.pageNumber] ?? category;
      if (isStructHeading && (pageCat === 'bible_outline' || block.role === 'heading')) {
        if (block.role === 'heading' && structHit.level !== undefined) {
          const prevHint = hintsById.get(block.id);
          if (prevHint?.explicitHeadingLevel === undefined) {
            return { ...block, style: withExplicitLevel(block, structHit.level) };
          }
        }
        return block;
      }
      const style =
        isStructHeading && structHit.level !== undefined
          ? withExplicitLevel(block, structHit.level)
          : block.style;
      const skipped =
        structHit.role === 'noise' || structHit.role === 'toc' || structHit.role === 'footnote'
          ? true
          : block.skipped;
      return {
        ...block,
        role: structHit.role,
        ruleRole: structHit.role,
        ...(style ? { style } : {}),
        skipped,
      };
    }

    return block;
  });
}
