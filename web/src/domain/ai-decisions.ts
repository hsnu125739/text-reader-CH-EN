/**
 * AI 決策型別與驗證（O2 分層收斂）：domain 只留純型別／驗證，
 * 零 IO、零 core 依賴。決策選取／套用／carry-over／merge／
 * hierarchy 邏輯在 core/ai-decisions（app→core→domain 單向）。
 * 決策型別無 text 欄位，AI 在型別上不可能改寫原文（架構書 v2 §6.3）。
 */
import type { BlockRole } from '@reader/shared';
import type { PersistedBlock } from './types';

export interface AiCleanCandidate {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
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

export interface NextAiActionInfo {
  mode: 'done' | 'full' | 'chapter' | 'pages' | 'section';
  label: string;
  remainingCount: number;
  startBlockIndex: number;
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

export interface AiHierarchyDecisionInput {
  id: string;
  level: number | 'none';
  confidence?: number;
}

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

export interface AiCarryResult {
  blocks: PersistedBlock[];
  /** 成功攜帶 AI 決策的舊區塊數（含合併整組） */
  carriedCount: number;
  /** 以合併整組一致攜帶（重新合併組成序列）的舊區塊數 */
  mergedGroupCount: number;
  /** 有 AI 資產但未完全一致／歧義而未攜帶的舊區塊數（留待背景漸進補跑） */
  droppedCount: number;
}

/** AI 可回傳的合法區塊角色（'none' 為棄權，另行判讀） */
export const VALID_AI_ROLES: ReadonlySet<BlockRole> = new Set<BlockRole>([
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

/** 角色決策驗證：'none'（棄權）或合法角色才可套用 */
export function isValidAiDecisionRole(role: BlockRole | 'none'): boolean {
  return role === 'none' || VALID_AI_ROLES.has(role);
}

/** 層次決策驗證：'none'（棄權）或 1–6 整數層級才可套用 */
export function isValidAiHierarchyLevel(level: number | 'none'): boolean {
  return level === 'none' || (Number.isInteger(level) && level >= 1 && level <= 6);
}
