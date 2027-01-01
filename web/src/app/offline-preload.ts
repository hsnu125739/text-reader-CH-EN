import type { DocumentRecord, QuotaStatus, VoiceTier } from '@reader/shared';
import { isNavigableHeading } from '../core/speech';
import type { PreloadEstimate, PreloadRange } from '../core/player';

/**
 * 離線預載範圍與額度保護政策（F3）：UI 可選範圍解析為句區間，
 * 預載前估算對照本月剩餘安全額度判定警告／需確認。純函數，
 * 不接觸合成與快取（估算由播放器門面 estimatePreload 提供）。
 *
 * 額度保護原則（零帳單）：已快取句不計字元；待合成字元超過
 * 任一 tier 剩餘安全額度、或將使該 tier 用量逼近硬上限、或
 * 單批字元過大、或剩餘額度未知時，開始前必須警告並經使用者
 * 確認；後端硬上限仍為最後防線（超額合成被拒，不產生帳單）。
 */

/** UI 可選預載範圍 */
export type PreloadScope =
  | { kind: 'next'; count: number }
  | { kind: 'chapter' }
  | { kind: 'remaining' }
  | { kind: 'document' };

export const PRELOAD_SCOPE_OPTIONS: Array<{
  id: string;
  label: string;
  scope: PreloadScope;
}> = [
  { id: 'next-50', label: '目前句起 50 句', scope: { kind: 'next', count: 50 } },
  { id: 'next-200', label: '目前句起 200 句', scope: { kind: 'next', count: 200 } },
  { id: 'chapter', label: '本章', scope: { kind: 'chapter' } },
  { id: 'remaining', label: '目前句至文末', scope: { kind: 'remaining' } },
  { id: 'document', label: '全文件', scope: { kind: 'document' } },
];

/**
 * 本章句區間：起點為目前句之前（含）最近的可導航標題句，
 * 終點為下一個同級或更高級（level 較小）標題句之前（子標題
 * 含在本章內）；目前句在首個標題之前時為前言段（文首至首個
 * 標題前）；全文件無標題時即全文件。與睡眠定時「本章」同一
 * 標題判定（isNavigableHeading）。
 */
export function chapterPreloadRange(
  doc: Pick<DocumentRecord, 'sentences'>,
  currentIndex: number,
): PreloadRange {
  const sentences = doc.sentences;
  if (sentences.length === 0) return { fromIndex: 0, toIndex: -1 };
  const current = Math.max(0, Math.min(currentIndex, sentences.length - 1));
  let start = -1;
  for (let i = current; i >= 0; i--) {
    if (isNavigableHeading(sentences[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) {
    // 前言段：文首至首個標題之前（無標題即全文件）
    const firstHeading = sentences.findIndex((s) => isNavigableHeading(s));
    return {
      fromIndex: 0,
      toIndex: firstHeading < 0 ? sentences.length - 1 : firstHeading - 1,
    };
  }
  const chapterLevel = sentences[start].level ?? 1;
  let end = sentences.length - 1;
  for (let i = start + 1; i < sentences.length; i++) {
    const s = sentences[i];
    if (isNavigableHeading(s) && (s.level ?? 1) <= chapterLevel) {
      end = i - 1;
      break;
    }
  }
  return { fromIndex: start, toIndex: end };
}

/** 範圍選項解析為句區間（夾限由播放器門面負責，此處不越界） */
export function resolvePreloadRange(
  doc: Pick<DocumentRecord, 'sentences'>,
  currentIndex: number,
  scope: PreloadScope,
): PreloadRange {
  const last = doc.sentences.length - 1;
  if (last < 0) return { fromIndex: 0, toIndex: -1 };
  const current = Math.max(0, Math.min(currentIndex, last));
  switch (scope.kind) {
    case 'next':
      return {
        fromIndex: current,
        toIndex: Math.min(last, current + Math.max(1, scope.count) - 1),
      };
    case 'chapter':
      return chapterPreloadRange(doc, current);
    case 'remaining':
      return { fromIndex: current, toIndex: last };
    case 'document':
      return { fromIndex: 0, toIndex: last };
  }
}

/** 單批待合成字元達此量即需確認（即使額度充足，避免誤觸整本書） */
export const PRELOAD_LARGE_BATCH_CHARS = 100_000;
/** 待合成字元佔剩餘額度比例達此值視為接近上限 */
export const PRELOAD_NEAR_LIMIT_RATIO = 0.5;
/** 預載後用量佔硬上限比例達此值視為接近上限 */
export const PRELOAD_NEAR_HARD_LIMIT_RATIO = 0.8;

export type PreloadQuotaLevel = 'ok' | 'warn' | 'exceeds' | 'unknown';

export interface PreloadTierAssessment {
  tier: VoiceTier;
  pendingChars: number;
  /** 本月剩餘安全額度（quota 未知時 null） */
  remainingChars: number | null;
  level: PreloadQuotaLevel;
}

export interface PreloadQuotaAssessment {
  level: PreloadQuotaLevel;
  /** 開始前是否必須警告並經使用者確認 */
  requiresConfirmation: boolean;
  /** 警告原因（UI 逐條呈現；ok 時為空） */
  reasons: string[];
  tiers: PreloadTierAssessment[];
}

const TIER_LABELS: Record<VoiceTier, string> = {
  wavenet: 'WaveNet',
  neural2: 'Neural2',
  chirp3_hd: 'Chirp 3: HD',
};

export function preloadTierLabel(tier: VoiceTier): string {
  return TIER_LABELS[tier];
}

const LEVEL_RANK: Record<PreloadQuotaLevel, number> = {
  ok: 0,
  warn: 1,
  unknown: 2,
  exceeds: 3,
};

/**
 * 額度評估：逐 tier 對照待合成字元與剩餘安全額度
 * （hardLimitChars − usedChars，與朗讀稿超額提示同一口徑）。
 * pendingChars=0（全已快取）永遠 ok、不需確認。
 */
export function assessPreloadQuota(
  estimate: Pick<PreloadEstimate, 'pendingChars' | 'pendingCharsByTier'>,
  quota: QuotaStatus | null,
): PreloadQuotaAssessment {
  const tiers: PreloadTierAssessment[] = [];
  const reasons: string[] = [];
  let level: PreloadQuotaLevel = 'ok';

  const entries = Object.entries(estimate.pendingCharsByTier) as Array<
    [VoiceTier, number]
  >;
  for (const [tier, pendingChars] of entries) {
    if (pendingChars <= 0) continue;
    const usage = quota?.tiers[tier];
    if (!usage) {
      tiers.push({ tier, pendingChars, remainingChars: null, level: 'unknown' });
      if (LEVEL_RANK.unknown > LEVEL_RANK[level]) level = 'unknown';
      continue;
    }
    const remainingChars = Math.max(0, usage.hardLimitChars - usage.usedChars);
    let tierLevel: PreloadQuotaLevel = 'ok';
    if (pendingChars > remainingChars) {
      tierLevel = 'exceeds';
      reasons.push(
        `${TIER_LABELS[tier]} 待合成 ${pendingChars.toLocaleString('zh-TW')} 字元，超過本月剩餘安全額度 ${remainingChars.toLocaleString('zh-TW')} 字元；超過部分將被後端拒絕，無法完成預載。`,
      );
    } else if (
      pendingChars >= remainingChars * PRELOAD_NEAR_LIMIT_RATIO ||
      (usage.hardLimitChars > 0 &&
        (usage.usedChars + pendingChars) / usage.hardLimitChars >=
          PRELOAD_NEAR_HARD_LIMIT_RATIO)
    ) {
      tierLevel = 'warn';
      reasons.push(
        `${TIER_LABELS[tier]} 待合成 ${pendingChars.toLocaleString('zh-TW')} 字元，將用掉本月剩餘安全額度（${remainingChars.toLocaleString('zh-TW')} 字元）的大部分。`,
      );
    }
    tiers.push({ tier, pendingChars, remainingChars, level: tierLevel });
    if (LEVEL_RANK[tierLevel] > LEVEL_RANK[level]) level = tierLevel;
  }

  if (estimate.pendingChars >= PRELOAD_LARGE_BATCH_CHARS) {
    if (LEVEL_RANK.warn > LEVEL_RANK[level]) level = 'warn';
    reasons.push(
      `本次待合成共 ${estimate.pendingChars.toLocaleString('zh-TW')} 字元，屬大批預載，將耗用較多免費額度與時間。`,
    );
  }
  if (level === 'unknown') {
    reasons.push('目前無法取得本月剩餘額度，無法確認預載是否會超額。');
  }

  return {
    level,
    requiresConfirmation: level !== 'ok',
    reasons,
    tiers,
  };
}
