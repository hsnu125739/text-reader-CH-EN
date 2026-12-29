import type {
  BlockRole,
  DocCategory,
  DocumentRecord,
  FeatureId,
  TextBlock,
} from '@reader/shared';
import {
  cleanTextForSpeech,
  collapseCjkSpaces,
  isAcademicMetadataNoise,
  isCopyrightLineNoise,
  isDecorativeSeparator,
  isMusicalNotationNoise,
  isTocLeaderLine,
  stripBulletPrefix,
} from './cleaner';

export type RuleAppliesTo = 'common' | readonly DocCategory[] | { feature: FeatureId };

export interface BlockRule {
  id: string;
  description: string;
  /** 'common' 套用至所有文件；陣列套用至指定互斥類別；{ feature } 套用至具備該特徵的文件 */
  appliesTo: RuleAppliesTo;
  apply(blocks: TextBlock[]): TextBlock[];
}

export interface PdfLayoutPolicy {
  enableTwoColumnSplit: boolean;
  mergeAcrossNoise: boolean;
  splitOnSectionMarkers: boolean;
  preserveShortLines: boolean;
  /** 逐頁計算字級眾數以判定標題（避免其他頁超大字體稀釋） */
  perPageHeadingScale?: boolean;
  /** 允許標題以全形／半形問號結尾 */
  allowQuestionHeading?: boolean;
  /** 將表格左欄垂直置中短標籤歸回行首並合併右欄折行 */
  fixCenteredTableLabels?: boolean;
  /** 啟用基督徒經文綱目階層識別與附經文獨立分塊 */
  bibleOutlineMode?: boolean;
  isExtraNoiseLine?: (lineText: string) => boolean;
}

/**
 * 各互斥類別的 PDF 排版與行級雜訊政策。
 * 新增類別時，僅需在 shared/types.ts 的 DOC_CATEGORIES 與此表／BLOCK_RULES 各補一筆。
 */
export const PDF_LAYOUT_POLICIES: Record<DocCategory, PdfLayoutPolicy> = {
  prose: {
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
  },
  academic: {
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    isExtraNoiseLine: isAcademicMetadataNoise,
  },
  sheet_music: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: true,
    preserveShortLines: false,
    isExtraNoiseLine: isMusicalNotationNoise,
  },
  slides: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: false,
    splitOnSectionMarkers: false,
    preserveShortLines: true,
    perPageHeadingScale: true,
    allowQuestionHeading: true,
    fixCenteredTableLabels: true,
  },
  bible_outline: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    bibleOutlineMode: true,
    isExtraNoiseLine: isCopyrightLineNoise,
  },
};

function markNoiseWhere(blocks: TextBlock[], predicate: (text: string) => boolean): TextBlock[] {
  return blocks.map((block) => {
    if (block.role === 'noise' || !predicate(block.text.trim())) return block;
    return {
      ...block,
      role: 'noise' as BlockRole,
      ruleRole: 'noise' as BlockRole,
      skipped: true,
    };
  });
}

/**
 * 宣告式區塊規則註冊表：先套用全部 'common' 規則，再依類別套用專屬規則。
 */
export const BLOCK_RULES: readonly BlockRule[] = [
  {
    id: 'common.decorative-and-empty',
    description: '過濾裝飾分隔線、目錄導引線與清理長網址／註腳後無可朗讀文字的區塊',
    appliesTo: 'common',
    apply: (blocks) =>
      markNoiseWhere(
        blocks,
        (trimmed) =>
          isDecorativeSeparator(trimmed) ||
          isTocLeaderLine(trimmed) ||
          cleanTextForSpeech(trimmed).length === 0
      ),
  },
  {
    id: 'sheet_music.notation-noise',
    description: '濾除純和弦行、調號／拍號行與簡譜記號行',
    appliesTo: ['sheet_music'],
    apply: (blocks) => markNoiseWhere(blocks, isMusicalNotationNoise),
  },
  {
    id: 'sheet_music.collapse-cjk-spaces',
    description: '壓縮歌譜歌詞中文字與中文標點間的對齊空白，保留英文空白',
    appliesTo: ['sheet_music'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise') return block;
        const text = collapseCjkSpaces(block.text);
        return text === block.text ? block : { ...block, text };
      }),
  },
  {
    id: 'academic.metadata-noise',
    description: '濾除獨立 DOI、arXiv、收稿日期與通訊作者資訊行',
    appliesTo: ['academic'],
    apply: (blocks) => markNoiseWhere(blocks, isAcademicMetadataNoise),
  },
  {
    id: 'slides.strip-bullet-prefix',
    description: '移除簡報條列開頭的裝飾性項目符號以利自然朗讀',
    appliesTo: ['slides'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise') return block;
        const text = stripBulletPrefix(block.text);
        return text && text !== block.text ? { ...block, text } : block;
      }),
  },
  {
    id: 'bible_outline.copyright-noise',
    description: '濾除經文綱目頁尾版權聲明行',
    appliesTo: ['bible_outline'],
    apply: (blocks) => markNoiseWhere(blocks, isCopyrightLineNoise),
  },
  {
    id: 'bible_outline.heading-space',
    description: '確保大點與中點標題序號與內文間保留單一空白',
    appliesTo: ['bible_outline'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role !== 'h1' && block.role !== 'h2') return block;
        const text =
          block.role === 'h1'
            ? block.text.replace(/^([壹貳參叁肆伍陸柒捌玖拾]+)(?=[\u4E00-\u9FFF「『（(])/, '$1 ')
            : block.text.replace(/^([一二三四五六七八九十]+)(?=[\u4E00-\u9FFF「『（(])/, '$1 ');
        return text === block.text ? block : { ...block, text };
      }),
  },
];

export function getPdfLayoutPolicy(category: DocCategory = 'prose'): PdfLayoutPolicy {
  return PDF_LAYOUT_POLICIES[category];
}

export function getRulesForCategory(
  category: DocCategory = 'prose',
  features: readonly FeatureId[] = [],
  rules: readonly BlockRule[] = BLOCK_RULES
): BlockRule[] {
  const featureSet = features.length > 0 ? new Set(features) : null;
  const common = rules.filter((r) => r.appliesTo === 'common');
  const specific = rules.filter(
    (r) => Array.isArray(r.appliesTo) && r.appliesTo.includes(category)
  );
  const byFeature = featureSet
    ? rules.filter(
        (r) =>
          typeof r.appliesTo === 'object' &&
          'feature' in r.appliesTo &&
          featureSet.has(r.appliesTo.feature)
      )
    : [];
  return [...common, ...specific, ...byFeature];
}

export function applyRulesForCategory(
  blocks: TextBlock[],
  category: DocCategory = 'prose',
  features: readonly FeatureId[] = []
): TextBlock[] {
  let current = blocks.filter((b) => b.text.trim().length > 0);
  for (const rule of getRulesForCategory(category, features)) {
    current = rule.apply(current);
  }
  return current.map((block, index) => ({
    ...block,
    id: block.id || `b-${String(index + 1).padStart(3, '0')}`,
    order: index,
    skipped: block.role === 'noise' ? true : block.skipped,
  }));
}

/**
 * 依各區塊的 pageNumber 套用對應頁面的互斥類別規則（通用規則 + 該頁專屬規則 + 特徵規則）。
 * 未提供 pageCategories 時直接退回 applyRulesForCategory。
 */
export function applyRulesForBlocksByPage(
  blocks: TextBlock[],
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  features: readonly FeatureId[] = []
): TextBlock[] {
  if (!pageCategories) {
    return applyRulesForCategory(blocks, fallbackCategory, features);
  }
  const out: TextBlock[] = [];
  for (const block of blocks) {
    if (block.text.trim().length === 0) continue;
    const category =
      (block.pageNumber !== undefined ? pageCategories[block.pageNumber] : undefined) ??
      fallbackCategory;
    let current = [block];
    for (const rule of getRulesForCategory(category, features)) {
      current = rule.apply(current);
    }
    out.push(...current);
  }
  return out.map((block, index) => ({
    ...block,
    id: block.id || `b-${String(index + 1).padStart(3, '0')}`,
    order: index,
    skipped: block.role === 'noise' ? true : block.skipped,
  }));
}

/** 取得文件（或指定區塊所屬頁碼）的有效互斥類別 */
export function getEffectiveCategory(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks'>,
  blockId?: string
): DocCategory {
  const fallback = doc.category ?? 'prose';
  if (!doc.pageCategories || !blockId) return fallback;
  const pageNumber = doc.blocks.find((b) => b.id === blockId)?.pageNumber;
  if (pageNumber === undefined) return fallback;
  return doc.pageCategories[pageNumber] ?? fallback;
}

/** 取得文件涵蓋的所有不重複類別（若有逐頁分類則依 pageCategories 彙整） */
export function getDistinctDocCategories(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories'>
): DocCategory[] {
  const values = doc.pageCategories ? Object.values(doc.pageCategories) : [];
  if (values.length > 0) {
    return Array.from(new Set(values));
  }
  return [doc.category ?? 'prose'];
}

/** 判斷文件（任一頁）是否屬於指定類別 */
export function docHasCategory(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories'>,
  target: DocCategory
): boolean {
  return doc.category === target || getDistinctDocCategories(doc).includes(target);
}
