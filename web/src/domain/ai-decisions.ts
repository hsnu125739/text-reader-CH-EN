/**
 * AI 決策選取與套用（S4 移出，P6）。
 *
 * 純函數層：零 IO、零 React；輸入文件不被修改，決策型別無 text 欄位，
 * AI 在型別上不可能改寫原文（架構書 v2 §6.3）。信心門檻 0.72
 * （LOW_CONFIDENCE_THRESHOLD）與失敗/降級語意逐字複刻移出前行為。
 * 編排（何時呼叫、冷卻、取消、落盤）在 app/enrichment 子管線，不在此檔。
 * M5：本檔為 Enrich 決策邊界，操作持久化形狀 PersistedBlock
 * （flags／origin 為持久化標注）；中間層流通 Raw／Structured／Final。
 */
import type {
  BlockRole,
  DocCategory,
  DocumentRecord,
} from '@reader/shared';
import type { MixedLangMode } from '../types/settings';
import { capabilitiesOf } from './capabilities';
import { CHAPTER_HEADING_RE, isTocHeadingLine } from '../core/clean/predicates';
import { BIBLE_VERSE_LINE_RE } from './bible';
import { LOW_CONFIDENCE_THRESHOLD } from '../core/confidence';
import { rebuildDocument } from '../core/rebuild';
import type { PersistedBlock } from './types';
import { isPolicyOverridableSkippedRole } from '../core/speech';
import {
  analyzeNumberingHierarchy,
  buildDocStyleState,
  selectNumberingGroupSamples,
} from '../core/structure/hierarchy';
import { detectNumberings, toBlockNumberingMeta } from '../core/structure/numbering';
import {
  computeStyleKey,
  isStyleCompatible,
  mergeStyleFingerprints,
} from '../core/structure/style';

const VALID_ROLES = new Set<BlockRole>([
  'heading',
  'numbered',
  'body',
  'quote',
  'noise',
  'code',
  'table',
  'footnote',
  'verse',
  'caption',
  'sidenote',
  'meta',
  'toc',
]);

const AI_PREVIEW_CHARS = 50;
const AI_PREV_TAIL_CHARS = 25;
// AI 漸進視窗大小唯一來源為 capabilities.aiWindow 宣告（M2 審計 §4.5，
 // 刪格式名分支）；下列為無頁碼可依時（blocks 格式或起始區塊無 pageNumber）
 // 的段落視窗後備值，與 BLOCK_WINDOW 宣告一致。
const AI_SECTION_FALLBACK_BLOCKS = 60;
const AI_SECTION_FALLBACK_CHARS = 5_000;
const AI_WINDOW_MAX_CANDIDATES = 120;
const MAX_HEADING_SAMPLE_TOTAL = 60;
const MAX_HIERARCHY_SAMPLE_TOTAL = 80;
const DEFINITE_HEADING_PREFIX_RE =
  /^(?:[壹貳參叁肆伍陸柒捌玖拾]+[\s、]|[一二三四五六七八九十]+[\s、.]|第.{1,5}[部篇卷章節回]|Chapter\s+\d+|Part\s+\d+)/i;
const SUSPICIOUS_PROSE_RE =
  /(?:https?:\/\/|www\.|@|©|Copyright|doi:|arXiv:|ISBN|延伸閱讀|相關|訂閱|分享|留言|版權)/i;
const LEADING_QUOTE_RE = /^[「『“"]/;
const TRAILING_PAREN_REF_RE = /[（(][^（）()]{1,24}\d[^（）()]{0,12}[）)]\s*$/;
const NOISE_SYMBOL_OR_DIGIT_RE = /[0-9|｜•·─━—–_=+*/\\<>[\]{}#@$%^&~]/g;

export interface AiCleanCandidate {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

function extractPrevTail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= AI_PREV_TAIL_CHARS) return trimmed;
  return `…${trimmed.slice(-(AI_PREV_TAIL_CHARS - 1))}`;
}

export function isDefaultSkippedRole(role: BlockRole): boolean {
  return role === 'noise' || isPolicyOverridableSkippedRole(role);
}

function isConfirmedSkipped(block: PersistedBlock): boolean {
  return isDefaultSkippedRole(block.ruleRole) && block.skipped;
}

function isDefinitelyNotNeedingAi(
  block: PersistedBlock,
  index: number,
  total: number,
  pageEdgeIds: Set<string>
): boolean {
  // 1. 規則已確認為雜訊／程式碼／註腳／目錄／中繼資訊且預設跳過，或已明確辨識為附經文
  if (isConfirmedSkipped(block) || block.role === 'verse') return true;

  const trimmed = block.text.trim();
  // 2. 明確章節／綱目序號標題或編號
  if (
    (block.role === 'heading' || block.role === 'numbered') &&
    DEFINITE_HEADING_PREFIX_RE.test(trimmed)
  ) {
    return true;
  }

  if (block.role !== 'body') return false;

  // 3. 縮排附經文或讀經行維持一般正文
  if (BIBLE_VERSE_LINE_RE.test(trimmed)) return true;

  // 4. 非文件首尾、非短頁邊緣且無異常特徵的長正文段落
  if (index < 5 || index >= total - 5) return false;
  if (pageEdgeIds.has(block.id) && trimmed.length < 100) return false;
  if (trimmed.length < 65) return false;
  if (!/[。！？.!?]/.test(trimmed)) return false;
  if (LEADING_QUOTE_RE.test(trimmed)) return false;
  if (TRAILING_PAREN_REF_RE.test(trimmed)) return false;
  if (SUSPICIOUS_PROSE_RE.test(trimmed)) return false;
  const noisyCount = trimmed.match(NOISE_SYMBOL_OR_DIGIT_RE)?.length ?? 0;
  if (noisyCount / trimmed.length >= 0.3) return false;
  return true;
}

function computePageEdgeIds(blocks: readonly PersistedBlock[]): Set<string> {
  const pageFirst = new Map<number, string>();
  const pageLast = new Map<number, string>();
  for (const b of blocks) {
    if (b.pageNumber === undefined || isConfirmedSkipped(b)) continue;
    if (!pageFirst.has(b.pageNumber)) pageFirst.set(b.pageNumber, b.id);
    pageLast.set(b.pageNumber, b.id);
  }
  return new Set<string>([...pageFirst.values(), ...pageLast.values()]);
}

/** 產生短區塊（<=60字）的跨區間去重快取鍵；長段落回傳 null 以免前 50 字撞車誤判 */
export function buildAiPreviewKey(
  block: Pick<PersistedBlock, 'role' | 'text'>,
  category: DocCategory = 'prose'
): string | null {
  const trimmed = block.text.trim();
  if (!trimmed || trimmed.length > 60) return null;
  return `${category}|${block.role}|${trimmed}`;
}

/**
 * 篩選出最關鍵／最易出錯的區塊交給 Gemini Decision 2 判斷，並對完全相同內容去重。
 */
export function selectBlocksForAiClean(blocks: PersistedBlock[]): {
  candidates: AiCleanCandidate[];
  duplicateGroups: Map<string, string[]>;
} {
  const pageEdgeIds = computePageEdgeIds(blocks);
  const candidates: AiCleanCandidate[] = [];
  const keyToRepId = new Map<string, string>();
  const duplicateGroups = new Map<string, string[]>();
  let lastValidText = '';

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const isSkipped = isConfirmedSkipped(block);
    const prevTail = extractPrevTail(lastValidText);
    if (!isSkipped) {
      lastValidText = block.text;
    }
    if (isDefinitelyNotNeedingAi(block, i, blocks.length, pageEdgeIds)) continue;
    const preview = block.text.slice(0, AI_PREVIEW_CHARS);
    const key = `${block.role}|${preview}`;
    const repId = keyToRepId.get(key);
    if (repId) {
      duplicateGroups.get(repId)!.push(block.id);
      continue;
    }
    keyToRepId.set(key, block.id);
    duplicateGroups.set(block.id, [block.id]);
    candidates.push({
      id: block.id,
      preview,
      charCount: block.text.length,
      ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
      ...(prevTail ? { prevTail } : {}),
    });
  }

  return { candidates, duplicateGroups };
}

export interface AiWindowPlan {
  /** 本次視窗起始區塊索引 */
  startBlockIndex: number;
  /** 尚需呼叫 API 的代表候選區塊（已排除快取與明確免檢） */
  candidates: AiCleanCandidate[];
  /** 代表區塊 ID -> 同視窗重複區塊 ID 清單 */
  duplicateGroups: Map<string, string[]>;
  /** 代表區塊 ID -> preview cache key（供每批即時回寫文件快取） */
  candidateKeys: Map<string, string>;
  /** 命中 `doc.aiPreviewCache` 的既有決策（不送 API，直接套用） */
  cachedDecisions: AiDecisionInput[];
  /** 本視窗內明確不需送 AI、可直接標記 aiChecked 的區塊 ID */
  autoCheckedIds: string[];
  /** 本視窗涵蓋的未檢候選筆數（含命中快取者，不含免檢） */
  windowCandidateCount: number;
  /** 全文件剩餘未檢且需 AI 判斷的總區塊數 */
  remainingCount: number;
}

/**
 * 依文件格式規劃單次安全 AI 整理視窗（避免 50K TPM 爆量）：
 * - EPUB（含章節 pageNumber）：1 章
 * - PDF（含頁碼 pageNumber）：20 頁（受 AI_WINDOW_MAX_CANDIDATES=120 保護，實測密集書峰值僅 ~38% of 50K TPM）
 * - 其他格式：約 60 區塊或 5,000 字
 * - 無論何種格式，單窗未命中快取之候選代表最多 120 筆
 */
export function selectAiWindow(doc: DocumentRecord, startBlockIndex = 0): AiWindowPlan {
  const blocks = doc.blocks;
  const pageEdgeIds = computePageEdgeIds(blocks);
  const cache = doc.aiPreviewCache ?? {};

  const isEligible = (block: PersistedBlock, idx: number): boolean =>
    !block.aiChecked &&
    block.roleSource !== 'user' &&
    !isDefinitelyNotNeedingAi(block, idx, blocks.length, pageEdgeIds);

  // 統計全文件所有尚未 aiChecked 的候選總數
  let remainingCount = 0;
  let firstEligibleFromStart = -1;
  let firstEligibleGlobal = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (isEligible(blocks[i], i)) {
      remainingCount++;
      if (firstEligibleGlobal === -1) firstEligibleGlobal = i;
      if (i >= startBlockIndex && firstEligibleFromStart === -1) firstEligibleFromStart = i;
    }
  }

  const effectiveStart = firstEligibleFromStart !== -1 ? firstEligibleFromStart : firstEligibleGlobal;
  if (effectiveStart === -1) {
    return {
      startBlockIndex: 0,
      candidates: [],
      duplicateGroups: new Map(),
      candidateKeys: new Map(),
      cachedDecisions: [],
      autoCheckedIds: [],
      windowCandidateCount: 0,
      remainingCount: 0,
    };
  }

  const startBlock = blocks[effectiveStart];
  const startPage = startBlock.pageNumber;
  const aiWindow = capabilitiesOf(doc.sourceFormat).aiWindow;
  const usePageWindow = startPage !== undefined && aiWindow.kind !== 'blocks';
  const maxPage =
    startPage === undefined || aiWindow.kind === 'blocks'
      ? undefined
      : aiWindow.kind === 'chapter'
        ? startPage
        : startPage + aiWindow.pages - 1;
  const sectionMaxBlocks =
    aiWindow.kind === 'blocks' ? aiWindow.blocks : AI_SECTION_FALLBACK_BLOCKS;
  const sectionMaxChars =
    aiWindow.kind === 'blocks' ? aiWindow.chars : AI_SECTION_FALLBACK_CHARS;

  const candidates: AiCleanCandidate[] = [];
  const duplicateGroups = new Map<string, string[]>();
  const candidateKeys = new Map<string, string>();
  const keyToRepId = new Map<string, string>();
  const cachedDecisions: AiDecisionInput[] = [];
  const autoCheckedIds: string[] = [];

  let windowCandidateCount = 0;
  let sectionChars = 0;
  let sectionBlocks = 0;
  let lastValidText = '';

  for (let i = 0; i < effectiveStart; i++) {
    if (!isConfirmedSkipped(blocks[i])) lastValidText = blocks[i].text;
  }

  for (let i = effectiveStart; i < blocks.length; i++) {
    const block = blocks[i];
    if (usePageWindow && maxPage !== undefined && block.pageNumber !== undefined && block.pageNumber > maxPage) {
      break;
    }
    if (!usePageWindow && (sectionBlocks >= sectionMaxBlocks || sectionChars >= sectionMaxChars)) {
      break;
    }
    if (candidates.length >= AI_WINDOW_MAX_CANDIDATES) {
      break;
    }

    const isSkipped = isConfirmedSkipped(block);
    const prevTail = extractPrevTail(lastValidText);
    if (!isSkipped) lastValidText = block.text;

    if (block.aiChecked || block.roleSource === 'user') continue;

    if (isDefinitelyNotNeedingAi(block, i, blocks.length, pageEdgeIds)) {
      autoCheckedIds.push(block.id);
      continue;
    }

    sectionBlocks++;
    sectionChars += block.text.length;
    windowCandidateCount++;

    const pageCat =
      (block.pageNumber !== undefined ? doc.pageCategories?.[block.pageNumber] : undefined) ??
      doc.category ??
      'prose';
    const cacheKey = buildAiPreviewKey(block, pageCat);
    const cached = cacheKey ? cache[cacheKey] : undefined;
    if (cached) {
      cachedDecisions.push({
        id: block.id,
        role: cached.role,
        ...(cached.confidence !== undefined ? { confidence: cached.confidence } : {}),
      });
      continue;
    }

    const dedupKey = `${pageCat}|${block.role}|${block.text.slice(0, AI_PREVIEW_CHARS)}|${block.text.length}`;
    const repId = keyToRepId.get(dedupKey);
    if (repId) {
      duplicateGroups.get(repId)!.push(block.id);
      continue;
    }
    keyToRepId.set(dedupKey, block.id);
    duplicateGroups.set(block.id, [block.id]);
    if (cacheKey) candidateKeys.set(block.id, cacheKey);
    candidates.push({
      id: block.id,
      preview: block.text.slice(0, AI_PREVIEW_CHARS),
      charCount: block.text.length,
      ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
      ...(prevTail ? { prevTail } : {}),
    });
  }

  return {
    startBlockIndex: effectiveStart,
    candidates,
    duplicateGroups,
    candidateKeys,
    cachedDecisions,
    autoCheckedIds,
    windowCandidateCount,
    remainingCount,
  };
}

export interface NextAiActionInfo {
  mode: 'done' | 'full' | 'chapter' | 'pages' | 'section';
  label: string;
  remainingCount: number;
  startBlockIndex: number;
}

/**
 * 依據剩餘待整理區塊與文件格式，產生動態 AI 整理按鈕文字（不提供「整理全書」）。
 */
export function describeNextAiAction(doc: DocumentRecord, fromBlockIndex = 0): NextAiActionInfo {
  const plan = selectAiWindow(doc, fromBlockIndex);
  if (plan.remainingCount === 0) {
    const pendingMerge = selectCrossPageMergePairs(doc.blocks).length;
    const hPlan = selectBlocksForAiHierarchy(doc.blocks, doc.category, { onlyUnconfirmed: true });
    const pendingHierarchy = hPlan.headingItems.length + hPlan.numberedItems.length;
    const pendingExtra = pendingMerge + pendingHierarchy;
    if (pendingExtra > 0) {
      return { mode: 'full', label: '整理全文', remainingCount: pendingExtra, startBlockIndex: 0 };
    }
    return { mode: 'done', label: '', remainingCount: 0, startBlockIndex: 0 };
  }
  if (plan.remainingCount <= plan.windowCandidateCount) {
    return {
      mode: 'full',
      label: '整理全文',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  const wrappedBack = plan.startBlockIndex < fromBlockIndex;
  const startPage = doc.blocks[plan.startBlockIndex]?.pageNumber;
  const aiWindow = capabilitiesOf(doc.sourceFormat).aiWindow;
  if (aiWindow.kind === 'chapter') {
    return {
      mode: 'chapter',
      label: wrappedBack && startPage !== undefined ? `整理第 ${startPage} 章` : '整理下一章',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  if (aiWindow.kind === 'pages') {
    const endPage = startPage !== undefined ? startPage + aiWindow.pages - 1 : undefined;
    return {
      mode: 'pages',
      label:
        wrappedBack && startPage !== undefined && endPage !== undefined
          ? `整理第 ${startPage}–${endPage} 頁`
          : '整理後二十頁',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  return {
    mode: 'section',
    label: wrappedBack ? '整理前段未檢' : '整理下一段',
    remainingCount: plan.remainingCount,
    startBlockIndex: plan.startBlockIndex,
  };
}

export interface AiDecisionInput {
  id: string;
  role: BlockRole | 'none';
  confidence?: number;
}

/**
 * AI 決策判別聯合（架構書 v2 §6.3）：三種決策皆無 text 欄位，
 * 原文不可被 AI 改寫是型別保證而非約定。
 */
export type AiDecision =
  | { kind: 'role'; blockId: string; role: BlockRole | 'none'; confidence?: number }
  | { kind: 'merge'; prevBlockId: string; nextBlockId: string; merge: boolean; confidence?: number }
  | { kind: 'hierarchy'; blockId: string; level: number | 'none'; confidence?: number };

function applyAiFlags(
  block: PersistedBlock,
  flag: 'none_answer' | 'ai_rule_disagree' | null
): void {
  const set = new Set(block.flags ?? []);
  set.delete('none_answer');
  set.delete('ai_rule_disagree');
  if (flag) set.add(flag);
  if (set.size > 0) block.flags = Array.from(set);
  else delete block.flags;
}

/**
 * 將代表區塊的 AI 決策展開至所有內容相同的重複區塊。
 */
export function expandAiDecisions(
  decisions: AiDecisionInput[],
  duplicateGroups: Map<string, string[]>
): AiDecisionInput[] {
  const expanded: AiDecisionInput[] = [];
  for (const d of decisions) {
    const ids = duplicateGroups.get(d.id) ?? [d.id];
    for (const id of ids) {
      expanded.push({
        id,
        role: d.role,
        ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
      });
    }
  }
  return expanded;
}

/**
 * 套用 Gemini AI 智慧整理的區塊分類決策：
 * - 100% 保留原有 PersistedBlock.text 與 ruleRole 不改寫
 * - 'none' 回應：維持規則判斷，記錄 roleConfidence 與 'none_answer' 待確認旗標
 * - AI 與規則一致：採納結果、清除待確認旗標
 * - AI 與規則不一致且信心 >= LOW_CONFIDENCE_THRESHOLD：以 AI 為準，不標記待確認（保留 ruleRole 供還原）
 * - AI 與規則不一致且信心 < LOW_CONFIDENCE_THRESHOLD：維持規則判斷，標記 'ai_rule_disagree' 待確認
 */
export function applyAiDecisions(
  doc: DocumentRecord,
  decisions: AiDecisionInput[],
  mixedLangMode: MixedLangMode,
  options?: {
    autoCheckedIds?: readonly string[];
    cacheUpdates?: Record<string, { role: BlockRole | 'none'; confidence?: number }>;
    readingOptions?: Record<string, boolean | string>;
    clearAutoPaused?: boolean;
    /** 注入時間（純函數確定性）；省略用現在時間 */
    nowIso?: string;
  }
): DocumentRecord {
  const decisionMap = new Map<string, AiDecisionInput>();
  for (const item of decisions) {
    if (item.role === 'none' || VALID_ROLES.has(item.role)) {
      decisionMap.set(item.id, item);
    }
  }
  const autoCheckedSet = new Set(options?.autoCheckedIds ?? []);
  let appliedAiCount = 0;

  const updatedBlocks: PersistedBlock[] = doc.blocks.map((block) => {
    // 絕不覆寫使用者手動確認或調整過的區塊
    if (block.roleSource === 'user') return block;

    const decision = decisionMap.get(block.id);
    if (!decision) {
      if (autoCheckedSet.has(block.id) && !block.aiChecked) {
        return { ...block, aiChecked: true };
      }
      return block;
    }
    appliedAiCount++;

    const confidencePatch =
      decision.confidence !== undefined ? { roleConfidence: decision.confidence } : {};

    if (decision.role === 'none') {
      const nextBlock: PersistedBlock = { ...block, aiChecked: true, ...confidencePatch };
      applyAiFlags(nextBlock, 'none_answer');
      return nextBlock;
    }

    const nextRole = decision.role;
    const isAgree = nextRole === block.ruleRole;
    const isConfident =
      decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

    if (!isAgree && !isConfident) {
      const nextBlock: PersistedBlock = {
        ...block,
        role: block.ruleRole,
        skipped: isDefaultSkippedRole(block.ruleRole),
        roleSource: 'rule',
        aiChecked: true,
        ...confidencePatch,
      };
      applyAiFlags(nextBlock, 'ai_rule_disagree');
      return nextBlock;
    }

    const nextBlock: PersistedBlock = {
      ...block,
      role: nextRole,
      skipped: isDefaultSkippedRole(nextRole),
      roleSource: 'ai',
      aiChecked: true,
      ...confidencePatch,
    };
    if (nextRole === 'heading' || nextRole === 'numbered') {
      if (nextBlock.level === undefined) nextBlock.level = block.ruleLevel ?? 1;
      if (nextBlock.levelSource === undefined) nextBlock.levelSource = 'rule';
      if (nextRole !== 'numbered') delete nextBlock.numbering;
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
      delete nextBlock.levelConfidence;
      delete nextBlock.numbering;
    }
    applyAiFlags(nextBlock, null);
    return nextBlock;
  });

  let finalBlocks = updatedBlocks;
  if (finalBlocks.some((b) => b.role === 'numbered' && !b.numbering)) {
    const nums = detectNumberings(
      finalBlocks.map((b) => ({
        text: b.text,
        skip: b.role !== 'numbered',
        hint: b.style,
      })),
      doc.category ?? 'prose'
    );
    finalBlocks = finalBlocks.map((b, i) => {
      if (b.role !== 'numbered' || b.numbering || !nums[i]) return b;
      const num = nums[i]!;
      return {
        ...b,
        numbering: toBlockNumberingMeta(num),
        ...(b.style ? { style: { ...b.style, numberingSig: num.sig } } : {}),
      };
    });
  }

  const nextCache =
    options?.cacheUpdates && Object.keys(options.cacheUpdates).length > 0
      ? { ...(doc.aiPreviewCache ?? {}), ...options.cacheUpdates }
      : doc.aiPreviewCache;

  return rebuildDocument(
    doc,
    finalBlocks,
    mixedLangMode,
    {
      aiCleaned: doc.aiCleaned || appliedAiCount > 0,
      aiAutoRan: true,
      ...(options?.clearAutoPaused ? { aiAutoPaused: undefined } : {}),
      ...(nextCache ? { aiPreviewCache: nextCache } : {}),
    },
    options?.readingOptions,
    options?.nowIso
  );
}

export interface AiHierarchyRequestItem {
  id: string;
  text: string;
  prefix?: string;
  pageNumber?: number;
  styleHint?: string;
  groupId?: string;
  groupCount?: number;
}

export interface AiHierarchySelection {
  headingItems: AiHierarchyRequestItem[];
  numberedItems: AiHierarchyRequestItem[];
  /** groupId -> 該標題樣式群組內全部 block ID（僅 > 60 筆啟用抽樣時有值） */
  headingGroupMembers: Map<string, string[]>;
  /** groupId -> 該樣式群組內全部 block ID（僅 > 80 筆啟用方案一抽樣時有值） */
  numberedGroupMembers: Map<string, string[]>;
}

/**
 * 準備 M3 AI 第二階段層次確認請求包：
 * - heading（3.3）：<= 60 筆全數送出；> 60 筆依 (ruleLevel, 字數級距) 分層抽樣代表
 * - numbered（3.4）：<= 80 筆全數送出；> 80 筆依方案一以 `selectNumberingGroupSamples` 群組抽樣
 */
export function selectBlocksForAiHierarchy(
  blocks: readonly PersistedBlock[],
  category: DocCategory = 'prose',
  options?: { onlyUnconfirmed?: boolean }
): AiHierarchySelection {
  const onlyUnconfirmed = options?.onlyUnconfirmed ?? false;
  const headingBlocks: PersistedBlock[] = [];
  const numberedIndices: number[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.skipped) continue;
    if (onlyUnconfirmed && (b.levelSource === 'ai' || b.levelSource === 'user')) continue;
    if (b.role === 'heading') {
      headingBlocks.push(b);
    } else if (b.role === 'numbered') {
      numberedIndices.push(i);
    }
  }

  const headingItems: AiHierarchyRequestItem[] = [];
  const headingGroupMembers = new Map<string, string[]>();
  const toHeadingItem = (
    b: PersistedBlock,
    extra?: { groupId: string; groupCount: number }
  ): AiHierarchyRequestItem => {
    const ruleLvl = b.ruleLevel ?? b.level;
    return {
      id: b.id,
      text: b.text.slice(0, 50),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(ruleLvl !== undefined ? { styleHint: `規則L${ruleLvl}` } : {}),
      ...(extra ?? {}),
    };
  };

  if (headingBlocks.length <= MAX_HEADING_SAMPLE_TOTAL) {
    for (const b of headingBlocks) headingItems.push(toHeadingItem(b));
  } else {
    // > 60 筆標題：依 (ruleLevel, 長度級距) 分層抽樣，避免長書數百個標題塞爆 50K TPM
    const groups = new Map<string, PersistedBlock[]>();
    for (const b of headingBlocks) {
      const ruleLvl = b.ruleLevel ?? b.level ?? 0;
      const lenBucket = b.text.trim().length <= 12 ? 'S' : b.text.trim().length <= 30 ? 'M' : 'L';
      const gid = `h_L${ruleLvl}_${lenBucket}`;
      const list = groups.get(gid);
      if (list) list.push(b);
      else groups.set(gid, [b]);
    }
    const entries = Array.from(groups.entries());
    const perGroupCap = Math.max(1, Math.floor(MAX_HEADING_SAMPLE_TOTAL / entries.length));
    for (const [gid, members] of entries) {
      headingGroupMembers.set(
        gid,
        members.map((m) => m.id)
      );
      const count = Math.min(members.length, perGroupCap, 8);
      for (let k = 0; k < count && headingItems.length < MAX_HEADING_SAMPLE_TOTAL; k++) {
        const idx =
          count === 1 ? 0 : Math.floor((k * (members.length - 1)) / (count - 1));
        headingItems.push(toHeadingItem(members[idx], { groupId: gid, groupCount: members.length }));
      }
    }
  }

  const numberedItems: AiHierarchyRequestItem[] = [];
  const numberedGroupMembers = new Map<string, string[]>();

  const toNumberedItem = (
    b: PersistedBlock,
    extra?: { groupId: string; groupCount: number }
  ): AiHierarchyRequestItem => {
    const prefix = b.numbering?.rawToken;
    const ruleLvl = b.ruleLevel ?? b.level;
    const styleParts: string[] = [];
    if (b.numbering) styleParts.push(b.numbering.tokenType);
    if (ruleLvl !== undefined) styleParts.push(`規則L${ruleLvl}`);
    return {
      id: b.id,
      text: b.text.slice(0, 50),
      ...(prefix ? { prefix } : {}),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(styleParts.length > 0 ? { styleHint: styleParts.join(' ') } : {}),
      ...(extra ?? {}),
    };
  };

  if (numberedIndices.length <= MAX_HIERARCHY_SAMPLE_TOTAL) {
    for (const idx of numberedIndices) {
      numberedItems.push(toNumberedItem(blocks[idx]));
    }
    return { headingItems, numberedItems, headingGroupMembers, numberedGroupMembers };
  }

  // > 80 筆：方案一群組代表抽樣；保留真實 b.style，若缺 styleId 則補 ruleLevel 避免誤併不同層群組
  const { hierarchy } = analyzeNumberingHierarchy(
    numberedIndices.map((idx) => {
      const b = blocks[idx];
      const ruleLvl = b.ruleLevel ?? b.level;
      const styleIdFallback = ruleLvl !== undefined ? `L${ruleLvl}` : undefined;
      const hint = b.style
        ? {
            ...b.style,
            ...(styleIdFallback && !b.style.styleId ? { styleId: styleIdFallback } : {}),
          }
        : styleIdFallback
          ? { styleId: styleIdFallback }
          : undefined;
      return {
        text: b.text,
        ...(hint ? { hint } : {}),
      };
    }),
    category
  );

  // 保留無法被 detectNumberings 辨識的 numbered 區塊（例如 aiClean 升級但前綴非標準）
  const coveredPositions = new Set<number>();
  for (const g of hierarchy.groups) {
    for (const pos of g.memberIndices) coveredPositions.add(pos);
  }
  const unmatchedPositions = numberedIndices
    .map((_, pos) => pos)
    .filter((pos) => !coveredPositions.has(pos));
  const unmatchedBudget = Math.min(
    unmatchedPositions.length,
    Math.floor(MAX_HIERARCHY_SAMPLE_TOTAL / 4)
  );
  const selections = selectNumberingGroupSamples(
    hierarchy.groups,
    MAX_HIERARCHY_SAMPLE_TOTAL - unmatchedBudget
  );
  for (const sel of selections) {
    if (sel.sampleIndices.length === 0) continue;
    const memberIds = sel.memberIndices.map((pos) => blocks[numberedIndices[pos]].id);
    numberedGroupMembers.set(sel.groupId, memberIds);
    for (const pos of sel.sampleIndices) {
      numberedItems.push(
        toNumberedItem(blocks[numberedIndices[pos]], {
          groupId: sel.groupId,
          groupCount: sel.totalCount,
        })
      );
    }
  }
  for (
    let i = 0;
    i < unmatchedPositions.length && numberedItems.length < MAX_HIERARCHY_SAMPLE_TOTAL;
    i++
  ) {
    numberedItems.push(toNumberedItem(blocks[numberedIndices[unmatchedPositions[i]]]));
  }

  return { headingItems, numberedItems, headingGroupMembers, numberedGroupMembers };
}

export interface AiHierarchyDecisionInput {
  id: string;
  level: number | 'none';
  confidence?: number;
}

function applySingleLevelDecision(
  block: PersistedBlock,
  decision: { level: number | 'none'; confidence?: number }
): PersistedBlock {
  const nextBlock: PersistedBlock = { ...block };
  if (decision.confidence !== undefined) nextBlock.levelConfidence = decision.confidence;
  else delete nextBlock.levelConfidence;

  if (decision.level === 'none') {
    applyAiFlags(nextBlock, 'none_answer');
    return nextBlock;
  }

  const ruleLvl = block.ruleLevel ?? block.level;
  const isAgree = ruleLvl !== undefined && decision.level === ruleLvl;
  const isConfident =
    decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

  if (!isAgree && !isConfident) {
    if (ruleLvl !== undefined) nextBlock.level = ruleLvl;
    nextBlock.levelSource = 'rule';
    applyAiFlags(nextBlock, 'ai_rule_disagree');
    return nextBlock;
  }

  nextBlock.level = decision.level;
  nextBlock.levelSource = 'ai';
  applyAiFlags(nextBlock, null);
  return nextBlock;
}

const CROSS_PAGE_END_PUNCT_RE = /[。！？!?.](?:[」』”"'）)\]]+)?$/;
const CROSS_PAGE_CJK_OR_PUNCT_RE =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF，。！？；：、（）「」『』《》【】—…]/;

export interface AiMergePairCandidate {
  id: string;
  prevTail: string;
  nextHead: string;
  pageNumber: number;
}

export interface AiMergeDecisionInput {
  id: string;
  merge: boolean;
  confidence?: number;
}

function joinCrossPageText(prevText: string, nextText: string): string {
  const left = prevText.trimEnd();
  const right = nextText.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    return `${left.slice(0, -1)}${right}`;
  }
  if (
    CROSS_PAGE_CJK_OR_PUNCT_RE.test(left[left.length - 1]) &&
    CROSS_PAGE_CJK_OR_PUNCT_RE.test(right[0])
  ) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}

const NON_MERGEABLE_ROLES = new Set<BlockRole>(['noise', 'toc', 'code', 'table', 'meta']);

/**
 * 挑選需由 AI Decision 判斷是否跨頁合併的配對：
 * 不限角色（排除非連續結構區塊 noise／toc／code／table／meta 與使用者鎖定區塊），
 * 僅限相鄰頁、樣式指紋相容、中間僅允許略過的 noise、前段未以句末標點結尾且後段非章節／目錄標題。
 */
export function selectCrossPageMergePairs(
  blocks: readonly PersistedBlock[]
): AiMergePairCandidate[] {
  const pairs: AiMergePairCandidate[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const prev = blocks[i];
    if (
      prev.skipped ||
      NON_MERGEABLE_ROLES.has(prev.role) ||
      prev.roleSource === 'user' ||
      prev.mergeChecked ||
      !prev.style ||
      prev.pageNumber === undefined
    ) {
      continue;
    }
    const prevText = prev.text.trim();
    if (!prevText || CROSS_PAGE_END_PUNCT_RE.test(prevText)) continue;

    let j = i + 1;
    while (j < blocks.length && blocks[j].skipped && blocks[j].role === 'noise') j++;
    const next = blocks[j];
    const nextPage = next?.pageNumber;
    const isAdjacentPageOrSubPage =
      nextPage !== undefined &&
      (nextPage === prev.pageNumber + 1 ||
        (nextPage === prev.pageNumber &&
          next.subPage !== undefined &&
          next.subPage === (prev.subPage ?? 0) + 1));
    if (
      !next ||
      next.skipped ||
      NON_MERGEABLE_ROLES.has(next.role) ||
      next.roleSource === 'user' ||
      !isAdjacentPageOrSubPage ||
      nextPage === undefined ||
      !next.style ||
      computeStyleKey(prev.style, 'merge') !== computeStyleKey(next.style, 'merge') ||
      !isStyleCompatible(prev.style, next.style)
    ) {
      continue;
    }
    const nextText = next.text.trim();
    if (!nextText || CHAPTER_HEADING_RE.test(nextText) || isTocHeadingLine(nextText)) continue;

    pairs.push({
      id: `${prev.id}|${next.id}`,
      prevTail: prevText.slice(-40),
      nextHead: nextText.slice(0, 40),
      pageNumber: nextPage,
    });
  }
  return pairs;
}

/**
 * 套用跨頁合併 AI 決策：所有已評估配對的 prev 皆標記 mergeChecked，
 * 僅高信心 merge: true 會把 next 併入 prev（支援連續跨頁鏈式合併，並保留中間 noise 區塊）。
 */
export function applyAiMergeDecisions(
  doc: DocumentRecord,
  decisions: readonly AiMergeDecisionInput[],
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): { doc: DocumentRecord; mergedCount: number } {
  if (decisions.length === 0) return { doc, mergedCount: 0 };

  const blockIndex = new Map<string, number>();
  const working = doc.blocks.map((b, idx) => {
    blockIndex.set(b.id, idx);
    return b;
  });

  const redirect = new Map<string, string>();
  const absorbed = new Set<string>();
  const resolveRoot = (id: string): string => {
    let cur = id;
    while (redirect.has(cur)) cur = redirect.get(cur)!;
    return cur;
  };

  let touched = false;
  let mergedCount = 0;

  for (const d of decisions) {
    const sep = d.id.indexOf('|');
    if (sep <= 0) continue;
    const rawPrevId = d.id.slice(0, sep);
    const nextId = d.id.slice(sep + 1);
    const prevId = resolveRoot(rawPrevId);
    const prevIdx = blockIndex.get(prevId);
    const nextIdx = blockIndex.get(nextId);
    if (prevIdx === undefined || nextIdx === undefined || prevIdx === nextIdx) continue;
    if (absorbed.has(nextId)) continue;

    const prevBlock = working[prevIdx];
    const nextBlock = working[nextIdx];
    if (prevBlock.roleSource === 'user' || nextBlock.roleSource === 'user') continue;

    touched = true;
    const isConfidentMerge =
      d.merge && (d.confidence === undefined || d.confidence >= LOW_CONFIDENCE_THRESHOLD);
    if (isConfidentMerge) {
      const mergedStyle = mergeStyleFingerprints([prevBlock.style, nextBlock.style]);
      const roleDiffers = prevBlock.role !== nextBlock.role;
      const mergedBlock: PersistedBlock = {
        ...prevBlock,
        text: joinCrossPageText(prevBlock.text, nextBlock.text),
        ...(mergedStyle ? { style: mergedStyle } : {}),
        mergeChecked: true,
      };
      // 跨角色合併保留前塊角色，但清掉 aiChecked 讓 AI 以合併後全文重判角色
      if (roleDiffers) {
        delete mergedBlock.aiChecked;
      }
      working[prevIdx] = mergedBlock;
      absorbed.add(nextId);
      redirect.set(nextId, prevId);
      mergedCount++;
    } else if (!prevBlock.mergeChecked) {
      working[prevIdx] = { ...prevBlock, mergeChecked: true };
    }
  }

  if (!touched) return { doc, mergedCount: 0 };

  const nextBlocks = working.filter((b) => !absorbed.has(b.id));
  return {
    doc: rebuildDocument(doc, nextBlocks, mixedLangMode, undefined, readingOptions),
    mergedCount,
  };
}

/**
 * C-169 完全一致正規化：NFKC＋移除全部空白（含 NBSP／全形空白）。
 * 標點與文字本身必須全同——嚴格標準僅用於 AI 決策保留，
 * user 修正維持 anchor 精準／前綴模糊比對（Q-12，兩套標準並存）。
 */
export function normalizeBlockTextForExactMatch(text: string): string {
  return text.normalize('NFKC').replace(/[\s\u00A0\u3000]+/g, '');
}

export interface AiCarryResult {
  blocks: PersistedBlock[];
  /** 成功攜帶 AI 決策的舊區塊數（含合併整組） */
  carriedCount: number;
  /** 以合併整組一致攜帶（重新合併組成序列）的舊區塊數 */
  mergedGroupCount: number;
  /** 有 AI 資產但未完全一致／歧義而未攜帶的舊區塊數（留待背景漸進補跑） */
  droppedCount: number;
}

function hasAiAsset(block: PersistedBlock): boolean {
  return (
    block.roleSource === 'ai' ||
    block.levelSource === 'ai' ||
    block.aiChecked === true ||
    block.mergeChecked === true ||
    (block.flags ?? []).some((f) => f === 'none_answer' || f === 'ai_rule_disagree')
  );
}

/** 把舊區塊的 AI 決策欄位套到完全一致的新區塊（不碰 text/ruleRole/anchor/style 等新解析欄位） */
function applyCarriedAiDecision(target: PersistedBlock, source: PersistedBlock, carryMergeChecked: boolean): void {
  if (source.roleSource === 'ai') {
    target.role = source.role;
    target.skipped = source.skipped;
    target.roleSource = 'ai';
    if (source.roleConfidence !== undefined) target.roleConfidence = source.roleConfidence;
    else delete target.roleConfidence;
    if (source.role !== 'heading' && source.role !== 'numbered') {
      delete target.level;
      delete target.levelSource;
      delete target.levelConfidence;
      delete target.numbering;
    } else if (source.role === 'heading') {
      delete target.numbering;
    }
  }
  if (
    (target.role === 'heading' || target.role === 'numbered') &&
    source.level !== undefined &&
    (source.levelSource === 'ai' || source.roleSource === 'ai')
  ) {
    target.level = source.level;
    target.levelSource = source.levelSource ?? 'rule';
    if (source.levelConfidence !== undefined) target.levelConfidence = source.levelConfidence;
    else delete target.levelConfidence;
  }
  if (target.role === 'numbered' && source.numbering) {
    target.numbering = source.numbering;
  }
  if (source.aiChecked) target.aiChecked = true;
  if (carryMergeChecked && source.mergeChecked) target.mergeChecked = true;
  const aiFlags = (source.flags ?? []).filter(
    (f) => f === 'none_answer' || f === 'ai_rule_disagree',
  );
  if (aiFlags.length > 0) {
    const merged = new Set([...(target.flags ?? []), ...aiFlags]);
    target.flags = Array.from(merged);
  }
}

/**
 * AI 決策完全一致保留（C-169/Q-12）：重新分析後，舊 AI 決策僅在
 * 「位置（頁/章 pageNumber）＋正規化全文＋重複出現序號」三者全同時套回新區塊。
 * - 同一 identity 在新舊兩邊出現次數不同＝歧義，整組不套（不猜哪一筆存活）。
 * - 舊合併區塊（mergeChecked 且無單塊完全一致）需組成序列整組一致才重新合併攜帶；
 *   組成被其他完全一致占用、或有多種組成方式（歧義）皆不套。
 * - mergeChecked（AI 判定不合併）需配對的下一區塊亦完全一致才攜帶，否則留待補跑重判。
 * - user 區塊不攜帶（user 修正走 overrides anchor 模糊比對，套用順序在其後並優先）。
 * 未攜帶者維持新解析的未檢查狀態，由背景漸進補跑（Q-05 省額度：一致者不重打 AI）。
 * 純函數：不修改輸入區塊。
 */
export function carryAiDecisionsExact(
  oldBlocks: readonly PersistedBlock[],
  newBlocks: readonly PersistedBlock[],
): AiCarryResult {
  const identityOf = (b: PersistedBlock): string =>
    `${b.pageNumber ?? 0}|${normalizeBlockTextForExactMatch(b.text)}`;

  const oldCounts = new Map<string, number>();
  for (const b of oldBlocks) oldCounts.set(identityOf(b), (oldCounts.get(identityOf(b)) ?? 0) + 1);
  const newCounts = new Map<string, number>();
  for (const b of newBlocks) newCounts.set(identityOf(b), (newCounts.get(identityOf(b)) ?? 0) + 1);

  // 新區塊 identity＋序號 -> index（序號為同 identity 內的出現序）
  const newIndexByKey = new Map<string, number>();
  {
    const seen = new Map<string, number>();
    newBlocks.forEach((b, idx) => {
      const id = identityOf(b);
      const occ = seen.get(id) ?? 0;
      seen.set(id, occ + 1);
      newIndexByKey.set(`${id}|${occ}`, idx);
    });
  }

  const result: Array<PersistedBlock | null> = newBlocks.map((b) => ({ ...b }));
  const claimedNew = new Set<number>();
  const matchedOldToNew = new Map<number, number>();
  let carriedCount = 0;
  let mergedGroupCount = 0;
  let droppedCount = 0;

  // 階段 1：單塊完全一致（次數對等才不歧義）
  {
    const seen = new Map<string, number>();
    oldBlocks.forEach((old, oldIdx) => {
      const id = identityOf(old);
      const occ = seen.get(id) ?? 0;
      seen.set(id, occ + 1);
      if (oldCounts.get(id) !== newCounts.get(id)) return;
      const newIdx = newIndexByKey.get(`${id}|${occ}`);
      if (newIdx === undefined || claimedNew.has(newIdx)) return;
      claimedNew.add(newIdx);
      matchedOldToNew.set(oldIdx, newIdx);
    });
  }

  const nextNonNoiseIndex = (blocks: readonly PersistedBlock[], from: number): number => {
    let i = from + 1;
    while (i < blocks.length && blocks[i].skipped && blocks[i].role === 'noise') i++;
    return i;
  };

  // 階段 2：單塊攜帶（mergeChecked 需配對下一塊亦完全一致）
  for (const [oldIdx, newIdx] of matchedOldToNew) {
    const old = oldBlocks[oldIdx];
    if (old.roleSource === 'user' || !hasAiAsset(old)) continue;
    let carryMerge = false;
    if (old.mergeChecked) {
      const oldNext = nextNonNoiseIndex(oldBlocks, oldIdx);
      const newNext = nextNonNoiseIndex(newBlocks, newIdx);
      carryMerge =
        oldNext >= oldBlocks.length ||
        matchedOldToNew.get(oldNext) === newNext;
    }
    applyCarriedAiDecision(result[newIdx]!, old, carryMerge);
    carriedCount++;
  }

  // 階段 3：舊合併區塊整組一致（組成序列連續、join 後正規化全文全同、位置頁全同）
  oldBlocks.forEach((old, oldIdx) => {
    if (matchedOldToNew.has(oldIdx)) return;
    if (old.roleSource === 'user' || !hasAiAsset(old)) return;
    if (!old.mergeChecked) {
      droppedCount++;
      return;
    }
    const targetNorm = normalizeBlockTextForExactMatch(old.text);
    const sequences: number[][] = [];
    for (let start = 0; start < newBlocks.length; start++) {
      if (claimedNew.has(start)) continue;
      if ((newBlocks[start].pageNumber ?? 0) !== (old.pageNumber ?? 0)) continue;
      let joined = newBlocks[start].text;
      const seq = [start];
      for (let end = start + 1; end < newBlocks.length && seq.length < 16; end++) {
        if (claimedNew.has(end)) break;
        // 組成序列頁碼須不遞減且相鄰（跨頁合併原判準）；無頁碼文件不做合併攜帶
        const prevPage = newBlocks[end - 1].pageNumber;
        const page = newBlocks[end].pageNumber;
        if (prevPage === undefined || page === undefined) break;
        if (page !== prevPage && page !== prevPage + 1) break;
        joined = joinCrossPageText(joined, newBlocks[end].text);
        seq.push(end);
        const norm = normalizeBlockTextForExactMatch(joined);
        if (norm === targetNorm) {
          sequences.push([...seq]);
          break;
        }
        if (norm.length > targetNorm.length) break;
      }
      if (sequences.length > 1) break;
    }
    if (sequences.length !== 1) {
      // 0＝不一致、>1＝歧義：皆不套，組成區塊留待背景補跑重判合併
      droppedCount++;
      return;
    }
    const seq = sequences[0];
    const first = result[seq[0]]!;
    const mergedStyle = mergeStyleFingerprints(seq.map((i) => newBlocks[i].style));
    const merged: PersistedBlock = {
      ...first,
      text: seq.reduce(
        (acc, i, pos) => (pos === 0 ? newBlocks[i].text : joinCrossPageText(acc, newBlocks[i].text)),
        '',
      ),
      ...(mergedStyle ? { style: mergedStyle } : {}),
    };
    // rawText：組成皆有 rawText 才以相同 join 規則重建（glyph 可逆性不丟）
    if (seq.every((i) => newBlocks[i].rawText !== undefined)) {
      merged.rawText = seq.reduce(
        (acc, i, pos) =>
          pos === 0 ? newBlocks[i].rawText! : joinCrossPageText(acc, newBlocks[i].rawText!),
        '',
      );
      if (merged.rawText === merged.text) delete merged.rawText;
    } else {
      delete merged.rawText;
    }
    applyCarriedAiDecision(merged, old, true);
    result[seq[0]] = merged;
    for (const i of seq) claimedNew.add(i);
    for (let k = 1; k < seq.length; k++) result[seq[k]] = null;
    carriedCount++;
    mergedGroupCount++;
  });

  return {
    blocks: result.filter((b): b is PersistedBlock => b !== null),
    carriedCount,
    mergedGroupCount,
    droppedCount,
  };
}

/**
 * 套用 M3 AI 層次確認決策（含群組抽樣回填）：
 * - 100% 保留原有 PersistedBlock.text、ruleRole 與 ruleLevel
 * - 信心 >= LOW_CONFIDENCE_THRESHOLD 採納並標記 levelSource: 'ai'
 * - 群組抽樣回填採信心加權多數決，避免單一離群樣本覆寫整組
 */
export function applyAiHierarchyDecisions(
  doc: DocumentRecord,
  decisions: AiHierarchyDecisionInput[],
  mixedLangMode: MixedLangMode,
  groupMembers?: Map<string, string[]>,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const byBlockId = new Map<string, { level: number | 'none'; confidence?: number }>();
  for (const d of decisions) {
    if (d.level === 'none' || (Number.isInteger(d.level) && d.level >= 1 && d.level <= 6)) {
      byBlockId.set(d.id, { level: d.level, confidence: d.confidence });
    }
  }
  if (byBlockId.size === 0) return doc;

  const resolvedById = new Map<string, { level: number | 'none'; confidence?: number }>();
  const groupedBlockIds = new Set<string>();

  if (groupMembers && groupMembers.size > 0) {
    for (const memberIds of groupMembers.values()) {
      const weights = new Map<number, { sum: number; count: number }>();
      let totalWeight = 0;
      let noneWeight = 0;
      let anyNone = false;
      let maxNoneConf = 0;
      let anySample = false;

      for (const mId of memberIds) {
        groupedBlockIds.add(mId);
        const dec = byBlockId.get(mId);
        if (!dec) continue;
        anySample = true;
        const w = dec.confidence ?? 1;
        totalWeight += w;
        if (dec.level === 'none') {
          anyNone = true;
          noneWeight += w;
          maxNoneConf = Math.max(maxNoneConf, dec.confidence ?? 0);
          continue;
        }
        const entry = weights.get(dec.level) ?? { sum: 0, count: 0 };
        entry.sum += w;
        entry.count += 1;
        weights.set(dec.level, entry);
      }

      if (!anySample) continue;
      let winner: { level: number; avgConf: number; weight: number } | null = null;
      for (const [lvl, entry] of weights) {
        if (!winner || entry.sum > winner.weight) {
          winner = { level: lvl, avgConf: entry.sum / entry.count, weight: entry.sum };
        }
      }

      // 加極小容差避免 IEEE 754 浮點誤差（例如 0.8+0.8+0.8 > 4.8/2）讓真平票誤判為勝出
      const halfThreshold = totalWeight / 2 + 1e-9;
      let groupDecision: { level: number | 'none'; confidence?: number };
      if (winner && winner.weight > halfThreshold) {
        groupDecision = { level: winner.level, confidence: winner.avgConf };
      } else if (anyNone && (!winner || noneWeight > halfThreshold)) {
        groupDecision = { level: 'none', confidence: maxNoneConf };
      } else {
        // 平票或票數分散（不依賴輸入順序）：保留規則層級並標記 none_answer
        groupDecision = { level: 'none', confidence: 0.5 };
      }

      for (const mId of memberIds) {
        resolvedById.set(mId, groupDecision);
      }
    }
  }

  for (const [id, dec] of byBlockId) {
    if (!groupedBlockIds.has(id)) {
      resolvedById.set(id, dec);
    }
  }

  const updatedBlocks = doc.blocks.map((block) => {
    if (block.roleSource === 'user' || block.levelSource === 'user') return block;
    const dec = resolvedById.get(block.id);
    if (!dec) return block;
    return applySingleLevelDecision(block, dec);
  });

  const nextStyleState = buildDocStyleState(updatedBlocks, doc.styleState, true);
  return rebuildDocument(doc, updatedBlocks, mixedLangMode, { styleState: nextStyleState }, readingOptions);
}

/**
 * 一鍵還原所有區塊至規則引擎原始判定的 ruleRole 與 skipped 狀態，並清除 AI 欄位。
 */
export function restoreRuleRoles(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const restoredBlocks: PersistedBlock[] = doc.blocks.map((block) => {
    // S8：user-edit 區塊（新增/拆分）無規則判斷可還原，使用者內容原樣保留
    if (block.origin === 'user-edit') return block;
    const nextFlags = block.flags?.filter(
      (f) => f !== 'none_answer' && f !== 'ai_rule_disagree' && f !== 'low_confidence'
    );
    const nextBlock: PersistedBlock = {
      ...block,
      role: block.ruleRole,
      skipped: isDefaultSkippedRole(block.ruleRole),
      roleSource: 'rule',
    };
    delete nextBlock.roleConfidence;
    delete nextBlock.levelConfidence;
    delete nextBlock.aiChecked;
    if (block.ruleLevel !== undefined) {
      nextBlock.level = block.ruleLevel;
      nextBlock.levelSource = 'rule';
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
    }
    if (block.ruleRole !== 'numbered') {
      delete nextBlock.numbering;
    }
    if (nextFlags && nextFlags.length > 0) nextBlock.flags = nextFlags;
    else delete nextBlock.flags;
    return nextBlock;
  });

  return rebuildDocument(doc, restoredBlocks, mixedLangMode, {
    aiCleaned: false,
    aiAutoRan: true,
    aiAutoPaused: true,
    aiPreviewCache: undefined,
  });
}
