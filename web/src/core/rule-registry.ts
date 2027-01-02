import type {
  BlockRole,
  DocCategory,
  DocumentRecord,
  FeatureId,
  StyleFingerprint,
} from '@reader/shared';
import { isStyleCompatible } from './structure/style';
import {
  BIBLE_VERSE_LINE_RE,
  HAS_CITATION_CUE_RE,
  hasSpeakableContent,
  inlineDashCitationRe,
  isCopyrightLineNoise,
  isPureCitationList,
} from '../domain/bible';
import {
  CHAPTER_HEADING_RE,
  collapseCjkSpaces,
  collapseRepeatedCjkChars,
  collapseRepeatedPunctuation,
  isAcademicMetadataNoise,
  isCaptionLine,
  isDecorativeSeparator,
  isEmptyHeadingText,
  isGarbledScriptText,
  isKeySignatureLine,
  isMusicalNotationNoise,
  isNavLinkLine,
  isNotationDensityBlock,
  isSheetMusicMetaLine,
  isTocHeadingLine,
  isTocLeaderLine,
  parseChordLineTokens,
  stripBulletPrefix,
} from './clean/predicates';
import { cleanTextForSpeech } from './speech/speech-text';
import type { Degradation, StructuredBlock } from '../domain/types';
import { PipelineError } from '../domain/errors';

export type RuleAppliesTo = 'common' | readonly DocCategory[] | { feature: FeatureId };

/**
 * RuleContext（S3，架構書 v2 §7.1／P20）：規則套用上下文唯一傳遞方式，
 * 消除註冊表外硬編碼呼叫；features 為 Structure 階段偵測結果（單一來源）。
 */
export interface RuleContext {
  category: DocCategory;
  features: readonly FeatureId[];
  pageCategories?: Record<number, DocCategory>;
  /** 規則 throw 跳過時的降級事實回報（D-04，驅動非阻斷提示） */
  onDegradation?: (d: Degradation) => void;
}

export interface BlockRule {
  id: string;
  description: string;
  /** 'common' 套用至所有文件；陣列套用至指定互斥類別；{ feature } 套用至具備該特徵的文件 */
  appliesTo: RuleAppliesTo;
  apply(blocks: StructuredBlock[], ctx: RuleContext): StructuredBlock[];
}

/** 規則 id 唯一性檢查（重複 id 會使降級提示無法定位，視為程式錯誤） */
export function assertUniqueRuleIds(rules: readonly BlockRule[]): void {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new PipelineError('UNKNOWN', 'structure', `規則 id 重複：${rule.id}`);
    seen.add(rule.id);
  }
}

const CHORD_CONTEXT_WINDOW = 12;

/**
 * F 類 P1（common 兩層和弦濾噪）：
 * - Tier 1（單行自足）：整行全為合法和弦（>=2 token）且含 >=2 個無歧義修飾和弦。
 * - Tier 2（同頁或無頁碼 ±12 區塊窗脈絡）：該頁／窗已有明確音樂證據（>=1 條 Tier 1、
 *   或 >=2 條含修飾和弦的和弦行、或調號行）時，濾除同頁／窗內純三和弦行（如 C G F）
 *   與單修飾和弦行，排除連續字母序列（A B C / A B C D）與單字 Am。
 * 簡譜／調號行仍保留於 sheet_music 專屬規則，不進 common。
 */
function markCommonChordNoise(blocks: StructuredBlock[]): StructuredBlock[] {
  const parsed = blocks.map((b) =>
    b.role === 'noise' || b.role === 'toc' || b.role === 'code' || b.role === 'meta'
      ? null
      : parseChordLineTokens(b.text),
  );
  const isTier1 = parsed.map((p) => p !== null && p.tokenCount >= 2 && p.modifiedCount >= 2);
  const isModifiedChordLine = parsed.map(
    (p) => p !== null && p.tokenCount >= 2 && p.modifiedCount >= 1,
  );
  const isKeySig = blocks.map((b) =>
    b.role === 'noise' || b.role === 'toc' || b.role === 'code' ? false : isKeySignatureLine(b.text),
  );

  // 有頁碼者按同頁彙整音樂證據；無頁碼者改用 ±12 區塊滑動視窗
  const pageEvidence = new Map<number, { strong: boolean; modifiedLines: number }>();
  for (let i = 0; i < blocks.length; i++) {
    const page = blocks[i].pageNumber;
    if (page === undefined) continue;
    if (!isTier1[i] && !isModifiedChordLine[i] && !isKeySig[i]) continue;
    const entry = pageEvidence.get(page) ?? { strong: false, modifiedLines: 0 };
    if (isTier1[i] || isKeySig[i]) entry.strong = true;
    if (isModifiedChordLine[i]) entry.modifiedLines++;
    pageEvidence.set(page, entry);
  }

  const hasMusicContext = (index: number): boolean => {
    const page = blocks[index].pageNumber;
    if (page !== undefined) {
      const entry = pageEvidence.get(page);
      return Boolean(entry && (entry.strong || entry.modifiedLines >= 2));
    }
    const start = Math.max(0, index - CHORD_CONTEXT_WINDOW);
    const end = Math.min(blocks.length - 1, index + CHORD_CONTEXT_WINDOW);
    let modifiedLines = 0;
    for (let j = start; j <= end; j++) {
      if (blocks[j].pageNumber !== undefined) continue;
      if (isTier1[j] || isKeySig[j]) return true;
      if (isModifiedChordLine[j]) {
        modifiedLines++;
        if (modifiedLines >= 2) return true;
      }
    }
    return false;
  };

  return blocks.map((block, i) => {
    const p = parsed[i];
    if (!p) return block;
    const matchedTier1 = isTier1[i];
    const matchedTier2 =
      !matchedTier1 &&
      hasMusicContext(i) &&
      ((p.tokenCount >= 2 && !p.isAlphaSeq) ||
        (p.tokenCount === 1 && p.modifiedCount === 1 && p.firstToken !== 'Am'));
    if (!matchedTier1 && !matchedTier2) return block;
    return {
      ...block,
      role: 'noise' as BlockRole,
      ruleRole: 'noise' as BlockRole,
      skipped: true,
    };
  });
}

function markGarbledScriptNoise(blocks: StructuredBlock[], ctx: RuleContext): StructuredBlock[] {
  let skippedCount = 0;
  const next = blocks.map((block) => {
    if (block.role === 'noise' || block.role === 'toc' || block.role === 'code') {
      return block;
    }
    if (!isGarbledScriptText(block.text)) return block;
    skippedCount++;
    return {
      ...block,
      role: 'noise' as BlockRole,
      ruleRole: 'noise' as BlockRole,
      skipped: true,
    };
  });
  if (skippedCount > 0) {
    ctx.onDegradation?.({
      stage: 'rule',
      code: 'GARBLED_TEXT_SKIPPED',
      message: `偵測到 ${skippedCount} 個疑為字型編碼異常的亂碼區塊，已自動略過（可至編輯模式檢視或修正）。`,
    });
  }
  return next;
}

function markNoiseWhere(blocks: StructuredBlock[], predicate: (text: string) => boolean): StructuredBlock[] {
  return blocks.map((block) => {
    if (block.role === 'noise' || block.role === 'toc' || !predicate(block.text.trim())) {
      return block;
    }
    return {
      ...block,
      role: 'noise' as BlockRole,
      ruleRole: 'noise' as BlockRole,
      skipped: true,
    };
  });
}

function splitBibleSidenote(block: StructuredBlock): StructuredBlock[] {
  if (
    block.role === 'noise' ||
    block.role === 'toc' ||
    block.role === 'sidenote' ||
    block.role === 'verse'
  ) {
    return [block];
  }
  const text = block.text;
  let splitIndex = -1;
  for (const m of text.matchAll(inlineDashCitationRe())) {
    if (m.index === undefined) continue;
    const [full, candidate, trailingPunct] = m;
    if (trailingPunct !== '。') continue;
    if (!HAS_CITATION_CUE_RE.test(candidate) || !isPureCitationList(candidate)) continue;
    splitIndex = m.index + full.length;
  }
  if (splitIndex <= 0 || splitIndex >= text.length) return [block];

  const head = text.slice(0, splitIndex).trimEnd();
  const suffix = text.slice(splitIndex).trim();
  if (!suffix || suffix.length > 40 || !hasSpeakableContent(suffix)) return [block];

  const strippedParens = suffix.replace(/^[（(]|[）)]$/g, '');
  if (
    isPureCitationList(suffix) ||
    isPureCitationList(strippedParens) ||
    BIBLE_VERSE_LINE_RE.test(suffix)
  ) {
    return [block];
  }

  const childStyle: StyleFingerprint | undefined = block.style
    ? { ...block.style }
    : undefined;
  if (childStyle) {
    delete childStyle.numberingSig;
    delete childStyle.gapBeforeRatio;
  }
  const sidenote: StructuredBlock = {
    id: block.id ? `${block.id}-sn` : '',
    order: block.order,
    role: 'sidenote',
    ruleRole: 'sidenote',
    text: suffix,
    ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
    ...(childStyle ? { style: childStyle } : {}),
    skipped: false,
  };
  return [{ ...block, text: head }, sidenote];
}

const SHORT_ZH_LIST_HEADING_RE = /^[一二三四五六七八九十]+、/;

function demoteShortListHeadings(blocks: StructuredBlock[]): StructuredBlock[] {
  const result = [...blocks];
  let i = 0;
  while (i < result.length) {
    const lead = result[i];
    if (lead.role === 'noise' || lead.role === 'toc' || !/[：:]$/.test(lead.text.trim())) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < result.length) {
      const b = result[j];
      if (
        (b.role === 'heading' || b.role === 'numbered') &&
        b.text.trim().length <= 40 &&
        SHORT_ZH_LIST_HEADING_RE.test(b.text.trim())
      ) {
        j++;
      } else {
        break;
      }
    }
    if (j - (i + 1) >= 2) {
      for (let k = i + 1; k < j; k++) {
        const next: StructuredBlock = {
          ...result[k],
          role: 'body',
          ruleRole: 'body',
        };
        delete next.level;
        delete next.ruleLevel;
        delete next.levelSource;
        delete next.levelConfidence;
        delete next.numbering;
        result[k] = next;
      }
      i = j;
    } else {
      i++;
    }
  }
  return result;
}

function normalizeSlideText(text: string): string {
  return text.replace(/[\s\u00A0\u3000.,;:!?，。；：！？•▪▫▸►]+/g, '').toLowerCase();
}

function dedupProgressiveSlidePages(blocks: StructuredBlock[]): StructuredBlock[] {
  const pageIndices = new Map<number, number[]>();
  blocks.forEach((b, idx) => {
    if (b.pageNumber === undefined || b.role === 'noise' || b.role === 'toc' || b.skipped) {
      return;
    }
    const list = pageIndices.get(b.pageNumber);
    if (list) list.push(idx);
    else pageIndices.set(b.pageNumber, [idx]);
  });

  const duplicateIds = new Set<number>();
  for (const [pageNum, prevIdxs] of pageIndices) {
    const nextIdxs = pageIndices.get(pageNum + 1);
    if (!nextIdxs || prevIdxs.length === 0 || nextIdxs.length === 0) continue;

    const prevNorm = prevIdxs.map((i) => normalizeSlideText(blocks[i].text)).join('');
    const nextNorm = nextIdxs.map((i) => normalizeSlideText(blocks[i].text)).join('');
    if (prevNorm.length < 10 || nextNorm.length <= prevNorm.length) continue;

    const isPrefix = nextNorm.startsWith(prevNorm);
    let overlapOk = isPrefix;
    if (!overlapOk) {
      const nextLineSet = new Set(
        nextIdxs.map((i) => normalizeSlideText(blocks[i].text)).filter(Boolean)
      );
      const prevLines = prevIdxs
        .map((i) => normalizeSlideText(blocks[i].text))
        .filter(Boolean);
      const matched = prevLines.filter((l) => nextLineSet.has(l)).length;
      overlapOk = prevLines.length > 0 && matched / prevLines.length >= 0.85;
    }
    if (overlapOk) {
      for (const idx of prevIdxs) duplicateIds.add(idx);
    }
  }

  if (duplicateIds.size === 0) return blocks;
  return blocks.map((b, idx) =>
    duplicateIds.has(idx)
      ? { ...b, role: 'noise' as BlockRole, ruleRole: 'noise' as BlockRole, skipped: true }
      : b
  );
}

const BIBLE_UPPER_SPACE_RE =
  /^([壹貳參叁肆伍陸柒捌玖拾]+)(?![壹貳參叁肆伍陸柒捌玖拾\s、，,.．])(?=[\u4E00-\u9FFF「『（(])/;
const BIBLE_LOWER_SPACE_RE =
  /^([一二三四五六七八九十]+)(?![一二三四五六七八九十\s、，,.．])(?=[\u4E00-\u9FFF「『（(])/;

/** 確保經文綱目大點（壹貳參）與中點（一二三）編號序號與內文間保留單一空白 */
export function ensureBibleHeadingSpaces(
  blocks: StructuredBlock[],
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>
): StructuredBlock[] {
  return blocks.map((block) => {
    const cat =
      (pageCategories && block.pageNumber !== undefined
        ? pageCategories[block.pageNumber]
        : undefined) ?? fallbackCategory;
    if (cat !== 'bible_outline' || block.role !== 'numbered') return block;
    const tokenType = block.numbering?.tokenType;
    const re =
      tokenType === 'CJK_UPPER'
        ? BIBLE_UPPER_SPACE_RE
        : tokenType === 'CJK_LOWER'
          ? BIBLE_LOWER_SPACE_RE
          : null;
    if (!re) return block;
    const text = block.text.replace(re, '$1 ');
    if (text === block.text) return block;
    const nextNumbering = block.numbering
      ? { ...block.numbering, prefixLen: block.numbering.prefixLen + 1 }
      : undefined;
    return {
      ...block,
      text,
      ...(nextNumbering ? { numbering: nextNumbering } : {}),
    };
  });
}

/** 將區塊改標為 toc 角色並清除標題層級／編號資訊。 */
function toTocBlock(block: StructuredBlock): StructuredBlock {
  const next: StructuredBlock = {
    ...block,
    role: 'toc' as BlockRole,
    ruleRole: 'toc' as BlockRole,
    skipped: true,
  };
  delete next.level;
  delete next.ruleLevel;
  delete next.numbering;
  return next;
}

/**
 * 偵測以「目錄 / 目录 / Table of Contents」開頭的無點線／無頁碼目錄區段（可跨頁）。
 * 遇重複出現的章節序號或樣式指紋明顯跳變時立即停止，避免誤標正文第一章／說明。
 */
export function markTocSections(blocks: StructuredBlock[]): StructuredBlock[] {
  let out: StructuredBlock[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const start = blocks[i];
    if (start.role === 'noise' || !isTocHeadingLine(start.text)) continue;

    const tocIndices: number[] = [i];
    const seenKeys = new Set<string>();
    let itemCount = 0;
    let lastWasItem = false;
    let lastItemPage = start.pageNumber;
    let tocRepStyle: StyleFingerprint | undefined;

    for (let j = i + 1; j < blocks.length; j++) {
      const b = blocks[j];
      if (b.role === 'noise') continue;
      const trimmed = b.text.trim();
      if (b.role === 'toc') {
        const chMatchToc = CHAPTER_HEADING_RE.exec(trimmed);
        if (chMatchToc) seenKeys.add(chMatchToc[0].replace(/\s+/g, '').toLowerCase());
        tocRepStyle ??= b.style;
        tocIndices.push(j);
        itemCount++;
        lastWasItem = true;
        lastItemPage = b.pageNumber;
        continue;
      }
      if (!trimmed || trimmed.length > 100 || /[。！？!?]$/.test(trimmed)) break;

      // 若已建立目錄條目代表指紋，樣式明顯跳變即視為正文開始（略過超連結已讀／未讀色差如紫／藍）
      if (
        tocRepStyle &&
        b.style &&
        !isStyleCompatible(tocRepStyle, b.style, {
          fontSizeTol: 1.5,
          checkBold: true,
          checkFont: true,
          checkColor: false,
        })
      ) {
        break;
      }

      const chMatch = CHAPTER_HEADING_RE.exec(trimmed);
      if (chMatch) {
        const key = chMatch[0].replace(/\s+/g, '').toLowerCase();
        if (seenKeys.has(key)) break;
        seenKeys.add(key);
        tocRepStyle ??= b.style;
        tocIndices.push(j);
        itemCount++;
        lastWasItem = true;
        lastItemPage = b.pageNumber;
        continue;
      }

      // 目錄標題後可容忍 1 行無句末標點的書名／副標題
      if (itemCount === 0 && tocIndices.length === 1 && trimmed.length <= 40) {
        tocIndices.push(j);
        lastWasItem = false;
        continue;
      }
      // 容忍同頁超長目錄條目的短折行續接（最多 1 行，禁止跨頁誤吞正文標題）
      if (lastWasItem && trimmed.length <= 12 && b.pageNumber === lastItemPage) {
        tocIndices.push(j);
        lastWasItem = false;
        continue;
      }
      break;
    }

    if (itemCount >= 2) {
      if (!out) out = [...blocks];
      for (const idx of tocIndices) {
        out[idx] = toTocBlock(out[idx]);
      }
      i = tocIndices[tocIndices.length - 1];
    }
  }
  return out ?? blocks;
}

/**
 * 宣告式區塊規則註冊表。套用順序（見 getRulesForCategory）：
 * 先全部 'common' 規則，再該互斥類別專屬規則，最後特徵（feature）規則；
 * 註冊表跑完後 applyRulesForCategory／applyRulesForBlocksByPage 另行
 * 呼叫 markTocSections 偵測無點線目錄區段（不在本表內）。
 */
export const BLOCK_RULES: readonly BlockRule[] = [
  {
    id: 'common.toc-leader',
    description: '將目錄導引線（點狀／刪節號接頁碼，或同頁至少 2 筆的 tab 分隔條目）區塊標記為 toc 角色並預設略過',
    appliesTo: 'common',
    apply: (blocks) => {
      const tabTocCountByPage = new Map<number, number>();
      for (const b of blocks) {
        if (b.role !== 'noise' && b.text.includes('\t') && isTocLeaderLine(b.text)) {
          const p = b.pageNumber ?? -1;
          tabTocCountByPage.set(p, (tabTocCountByPage.get(p) ?? 0) + 1);
        }
      }
      return blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc' || !isTocLeaderLine(block.text)) {
          return block;
        }
        if (block.text.includes('\t') && (tabTocCountByPage.get(block.pageNumber ?? -1) ?? 0) < 2) {
          return block;
        }
        return toTocBlock(block);
      });
    },
  },
  {
    id: 'common.web-nav-noise',
    description: '過濾網頁列印殘留的純導覽列（上一篇／下一章／回目錄／回首頁／prev／next 等詞彙組合，<= 40 字）',
    appliesTo: 'common',
    apply: (blocks) => markNoiseWhere(blocks, isNavLinkLine),
  },
  {
    id: 'common.garbled-script-noise',
    description: 'F 類 P2（全類別編碼亂碼攔截）：僅攔 U+FFFD、控制字元與多套罕見 script 混雜區塊並標記略過，發非阻斷提示',
    appliesTo: 'common',
    apply: (blocks, ctx) => markGarbledScriptNoise(blocks, ctx),
  },
  {
    id: 'common.decorative-and-empty',
    description: '過濾裝飾分隔線，及移除 >30 字裸網址與 [註N] 註腳後為空的區塊',
    appliesTo: 'common',
    apply: (blocks) =>
      markNoiseWhere(
        blocks,
        (trimmed) => isDecorativeSeparator(trimmed) || cleanTextForSpeech(trimmed).length === 0
      ),
  },
  {
    id: 'common.caption-role',
    description: '將短圖表說明（圖／表／Figure／Table 編號開頭，<= 140 字）的 body 區塊標記為 caption 角色',
    appliesTo: 'common',
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role !== 'body' || !isCaptionLine(block.text)) return block;
        return {
          ...block,
          role: 'caption' as BlockRole,
          ruleRole: 'caption' as BlockRole,
          skipped: false,
        };
      }),
  },
  {
    id: 'common.empty-heading',
    description: 'F4：移除無字母／數字／PUA 內容的空標題區塊（僅標點／符號／零寬佔位字元），不朗讀不顯示',
    appliesTo: 'common',
    apply: (blocks) =>
      blocks.filter(
        (block) =>
          !(
            (block.role === 'heading' || block.role === 'numbered') &&
            isEmptyHeadingText(block.text)
          )
      ),
  },
  {
    id: 'common.chord-noise',
    description: 'F 類 P1（全類別兩層和弦濾噪）：單行 ≥2 修飾和弦自足濾除，同頁／±12 區塊窗具音樂證據時一併濾除純三和弦行（排除 A B C 字母序列）',
    appliesTo: 'common',
    apply: (blocks) => markCommonChordNoise(blocks),
  },
  {
    id: 'common.collapse-repeated-punctuation',
    description: 'F1 第三層（全類別）：連續同標點摺疊為一字並統一全半形（,,→，、??→？；純英文摺疊為半形，省略號特例保留）',
    appliesTo: 'common',
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc' || block.role === 'code') {
          return block;
        }
        if (block.text.includes('://')) return block;
        const text = collapseRepeatedPunctuation(block.text);
        return text === block.text ? block : { ...block, text };
      }),
  },
  {
    id: 'sheet_music.notation-noise',
    description: '濾除純和弦行、調號／拍號行與簡譜記號行',
    appliesTo: ['sheet_music'],
    apply: (blocks) => markNoiseWhere(blocks, isMusicalNotationNoise),
  },
  {
    id: 'sheet_music.collapse-cjk-spaces',
    description: '移除歌譜歌詞中文字／全形標點彼此間的對齊空白，保留英文單字間與中英交界空白',
    appliesTo: ['sheet_music'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc') return block;
        const text = collapseCjkSpaces(block.text);
        return text === block.text ? block : { ...block, text };
      }),
  },
  {
    id: 'sheet_music.meta-role',
    description: '將歌譜詞／曲／作詞／作曲／編曲／譯詞／原曲／調等中繼資訊行標記為 meta 角色並預設略過',
    appliesTo: ['sheet_music'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc' || block.role === 'meta') {
          return block;
        }
        if (!isSheetMusicMetaLine(block.text)) return block;
        return {
          ...block,
          role: 'meta' as BlockRole,
          ruleRole: 'meta' as BlockRole,
          skipped: true,
        };
      }),
  },
  {
    id: 'sheet_music.notation-density-noise',
    description: 'F1 第一層：記譜行密度偵測（非空白記譜字元佔比≥60% 且≥2 個記譜符、無連續2+漢字）標記略過，保留區塊不刪除',
    appliesTo: ['sheet_music'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc' || block.role === 'meta') {
          return block;
        }
        if (!isNotationDensityBlock(block.text)) return block;
        return {
          ...block,
          role: 'noise' as BlockRole,
          ruleRole: 'noise' as BlockRole,
          skipped: true,
        };
      }),
  },
  {
    id: 'sheet_music.collapse-repeated-cjk',
    description: 'F1 第二層：逐音符重字摺疊（同漢字相鄰連續≥2 且不在疊字詞保護表內者摺疊為一字；標題／meta 不動）',
    appliesTo: ['sheet_music'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (
          block.role === 'noise' ||
          block.role === 'toc' ||
          block.role === 'meta' ||
          block.role === 'heading' ||
          block.role === 'numbered'
        ) {
          return block;
        }
        const text = collapseRepeatedCjkChars(block.text);
        return text === block.text ? block : { ...block, text };
      }),
  },
  {
    id: 'academic.metadata-noise',
    description: '濾除以 DOI／arXiv／Received・Accepted・Revised・Published 日期／Corresponding author 開頭的學術中繼資訊行（<= 160 字）',
    appliesTo: ['academic'],
    apply: (blocks) => markNoiseWhere(blocks, isAcademicMetadataNoise),
  },
  {
    id: 'slides.dedup-progressive-pages',
    description: '濾除簡報逐步動畫產生的前頁重複快照，僅朗讀最完整頁面',
    appliesTo: ['slides'],
    apply: dedupProgressiveSlidePages,
  },
  {
    id: 'slides.strip-bullet-prefix',
    description: '移除簡報條列開頭的裝飾性項目符號以利自然朗讀',
    appliesTo: ['slides'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc') return block;
        const text = stripBulletPrefix(block.text);
        return text && text !== block.text ? { ...block, text } : block;
      }),
  },
  {
    id: 'bible_outline.copyright-noise',
    description: '濾除以 © 年份或 Copyright 開頭的獨立版權聲明行（<= 120 字）',
    appliesTo: ['bible_outline'],
    apply: (blocks) => markNoiseWhere(blocks, isCopyrightLineNoise),
  },
  {
    id: 'bible_outline.verse-role',
    description: '將「讀經：」開頭或書卷縮寫＋章:節開頭的行標記為 verse 角色',
    appliesTo: ['bible_outline'],
    apply: (blocks) =>
      blocks.map((block) => {
        if (block.role === 'noise' || block.role === 'toc' || block.role === 'verse') {
          return block;
        }
        if (!BIBLE_VERSE_LINE_RE.test(block.text.trim())) return block;
        return {
          ...block,
          role: 'verse' as BlockRole,
          ruleRole: 'verse' as BlockRole,
          skipped: false,
        };
      }),
  },
  {
    id: 'bible_outline.split-sidenote',
    description: '將破折號經文出處句號後的短旁註拆分為緊隨的 sidenote 區塊',
    appliesTo: ['bible_outline'],
    apply: (blocks) => blocks.flatMap(splitBibleSidenote),
  },
  {
    id: 'non-outline.demote-short-list-headings',
    description: '將冒號引導段後方連續的短中文序號編號清單降回 body，避免灌爆章節目錄',
    appliesTo: ['prose', 'academic', 'sheet_music', 'slides'],
    apply: demoteShortListHeadings,
  },
];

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

export interface ApplyRulesOptions {
  /** 測試注入自訂規則表（預設 BLOCK_RULES） */
  rules?: readonly BlockRule[];
  onDegradation?: (d: Degradation) => void;
}

/**
 * 單條規則隔離執行（D-04）：throw 跳過該條、保留跳過前區塊、記錄 degradation
 * 並留原始錯誤於 console，不再整份匯入失敗。能讀優先、問題可見。
 */
function applyRuleIsolated(
  rule: BlockRule,
  blocks: StructuredBlock[],
  ctx: RuleContext,
): StructuredBlock[] {
  try {
    return rule.apply(blocks, ctx);
  } catch (err) {
    console.error(`[rule] 規則 ${rule.id} 執行失敗，已跳過該條：`, err);
    ctx.onDegradation?.({
      stage: 'rule',
      code: 'RULE_SKIPPED',
      message: `整理規則「${rule.id}」執行失敗，已跳過該條規則，其餘內容照常整理。`,
    });
    return blocks;
  }
}

function finalizeRuledBlocks(blocks: StructuredBlock[], ctx: RuleContext): StructuredBlock[] {
  let current = blocks;
  try {
    current = markTocSections(current);
  } catch (err) {
    console.error('[rule] markTocSections 執行失敗，已跳過：', err);
    ctx.onDegradation?.({
      stage: 'rule',
      code: 'RULE_SKIPPED',
      message: '目錄區段偵測執行失敗，已跳過該步驟，其餘內容照常整理。',
    });
  }
  return current.map((block, index) => ({
    ...block,
    id: block.id || `b-${String(index + 1).padStart(3, '0')}`,
    order: index,
    skipped: block.role === 'noise' ? true : block.skipped,
  }));
}

/** RuleContext 版入口：回傳區塊＋降級事實（等價於 applyRulesForCategory＋degradations） */
export function applyRulesWithContext(
  blocks: StructuredBlock[],
  ctx: RuleContext,
  rules: readonly BlockRule[] = BLOCK_RULES
): { blocks: StructuredBlock[]; degradations: Degradation[] } {
  assertUniqueRuleIds(rules);
  const degradations: Degradation[] = [];
  const ruleCtx: RuleContext = {
    ...ctx,
    onDegradation: (d) => {
      degradations.push(d);
      ctx.onDegradation?.(d);
    },
  };
  let current = blocks.filter((b) => b.text.trim().length > 0);
  for (const rule of getRulesForCategory(ctx.category, ctx.features, rules)) {
    current = applyRuleIsolated(rule, current, ruleCtx);
  }
  return { blocks: finalizeRuledBlocks(current, ruleCtx), degradations };
}

export function applyRulesForCategory(
  blocks: StructuredBlock[],
  category: DocCategory = 'prose',
  features: readonly FeatureId[] = [],
  options?: ApplyRulesOptions
): StructuredBlock[] {
  return applyRulesWithContext(
    blocks,
    { category, features, onDegradation: options?.onDegradation },
    options?.rules ?? BLOCK_RULES
  ).blocks;
}

/**
 * 依各區塊的 pageNumber 套用對應頁面的互斥類別規則（通用規則 + 該頁專屬規則 + 特徵規則）。
 * 未提供 pageCategories 時直接退回 applyRulesForCategory。
 */
export function applyRulesForBlocksByPage(
  blocks: StructuredBlock[],
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  features: readonly FeatureId[] = [],
  options?: ApplyRulesOptions
): StructuredBlock[] {
  if (!pageCategories) {
    return applyRulesForCategory(blocks, fallbackCategory, features, options);
  }
  const rules = options?.rules ?? BLOCK_RULES;
  assertUniqueRuleIds(rules);
  const out: StructuredBlock[] = [];
  let runCat: DocCategory | null = null;
  let runBlocks: StructuredBlock[] = [];
  const flushRun = () => {
    if (runCat === null || runBlocks.length === 0) return;
    let current = runBlocks;
    const ctx: RuleContext = {
      category: runCat,
      features,
      pageCategories,
      onDegradation: options?.onDegradation,
    };
    for (const rule of getRulesForCategory(runCat, features, rules)) {
      current = applyRuleIsolated(rule, current, ctx);
    }
    out.push(...current);
    runBlocks = [];
  };
  for (const block of blocks) {
    if (block.text.trim().length === 0) continue;
    const category =
      (block.pageNumber !== undefined ? pageCategories[block.pageNumber] : undefined) ??
      fallbackCategory;
    if (runCat !== null && category !== runCat) {
      flushRun();
    }
    runCat = category;
    runBlocks.push(block);
  }
  flushRun();
  return finalizeRuledBlocks(
    out,
    { category: fallbackCategory, features, pageCategories, onDegradation: options?.onDegradation },
  );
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

