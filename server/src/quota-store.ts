import {
  TIER_FREE_CHARS,
  TIER_HARD_LIMITS,
  type QuotaStatus,
  type VoiceTier,
} from '@reader/shared';

export const VOICE_TIERS: readonly VoiceTier[] = ['wavenet', 'neural2', 'chirp3_hd'];

export interface QuotaData {
  months: Record<string, Partial<Record<VoiceTier, number>>>;
  aiDaily: Record<string, number>;
}

export type ConsumeResult =
  | { ok: true; monthKey: string; remainingChars: number }
  | { ok: false; monthKey: string; usedChars: number; hardLimitChars: number };

export interface QuotaStore {
  getStatus(now?: Date): Promise<QuotaStatus>;
  consumeOrReject(tier: VoiceTier, chars: number, now?: Date): Promise<ConsumeResult>;
  refund(monthKey: string, tier: VoiceTier, chars: number): Promise<void>;
  incrementAiRequests(now?: Date): Promise<number>;
}

const taipeiMonthFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
});

const taipeiDateFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function partsMap(fmt: Intl.DateTimeFormat, date: Date): Record<string, string> {
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    map[part.type] = part.value;
  }
  return map;
}

export function getTaipeiMonthKey(now: Date = new Date()): string {
  const p = partsMap(taipeiMonthFmt, now);
  return `${p.year}-${p.month}`;
}

export function getTaipeiDateKey(now: Date = new Date()): string {
  const p = partsMap(taipeiDateFmt, now);
  return `${p.year}-${p.month}-${p.day}`;
}

export function resolveHardLimits(
  overrides?: Partial<Record<VoiceTier, number>>
): Record<VoiceTier, number> {
  return {
    wavenet: overrides?.wavenet ?? TIER_HARD_LIMITS.wavenet,
    neural2: overrides?.neural2 ?? TIER_HARD_LIMITS.neural2,
    chirp3_hd: overrides?.chirp3_hd ?? TIER_HARD_LIMITS.chirp3_hd,
  };
}

export function parseQuotaLimitEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`環境變數 ${name} 必須為非負整數，收到：${value}`);
  }
  return parsed;
}

export function emptyQuotaData(): QuotaData {
  return { months: {}, aiDaily: {} };
}

export class MemoryQuotaStore implements QuotaStore {
  protected data: QuotaData;
  protected readonly limits: Record<VoiceTier, number>;
  // ponytail: single-process promise chain mutex; use conditional SQL UPDATE on D1/SQLite when moving off single node.
  private queue: Promise<void> = Promise.resolve();

  constructor(limits?: Partial<Record<VoiceTier, number>>, initialData?: QuotaData) {
    this.limits = resolveHardLimits(limits);
    this.data = initialData
      ? {
          months: { ...initialData.months },
          aiDaily: { ...initialData.aiDaily },
        }
      : emptyQuotaData();
  }

  protected async ensureLoaded(): Promise<void> {}
  protected async persist(): Promise<void> {}

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.ensureLoaded();
      return fn();
    });
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  getStatus(now: Date = new Date()): Promise<QuotaStatus> {
    return this.withLock(async () => {
      const monthKey = getTaipeiMonthKey(now);
      const dateKey = getTaipeiDateKey(now);
      const monthUsage = this.data.months[monthKey] ?? {};

      return {
        monthKey,
        tiers: {
          wavenet: {
            tier: 'wavenet',
            usedChars: monthUsage.wavenet ?? 0,
            hardLimitChars: this.limits.wavenet,
            freeTierChars: TIER_FREE_CHARS.wavenet,
          },
          neural2: {
            tier: 'neural2',
            usedChars: monthUsage.neural2 ?? 0,
            hardLimitChars: this.limits.neural2,
            freeTierChars: TIER_FREE_CHARS.neural2,
          },
          chirp3_hd: {
            tier: 'chirp3_hd',
            usedChars: monthUsage.chirp3_hd ?? 0,
            hardLimitChars: this.limits.chirp3_hd,
            freeTierChars: TIER_FREE_CHARS.chirp3_hd,
          },
        },
        aiRequestsToday: this.data.aiDaily[dateKey] ?? 0,
      };
    });
  }

  consumeOrReject(tier: VoiceTier, chars: number, now: Date = new Date()): Promise<ConsumeResult> {
    return this.withLock(async () => {
      const monthKey = getTaipeiMonthKey(now);
      const monthUsage = this.data.months[monthKey] ?? {};
      const usedChars = monthUsage[tier] ?? 0;
      const hardLimitChars = this.limits[tier];

      if (usedChars + chars > hardLimitChars) {
        return { ok: false, monthKey, usedChars, hardLimitChars };
      }

      const nextUsed = usedChars + chars;
      this.data.months[monthKey] = { ...monthUsage, [tier]: nextUsed };
      await this.persist();
      return { ok: true, monthKey, remainingChars: hardLimitChars - nextUsed };
    });
  }

  refund(monthKey: string, tier: VoiceTier, chars: number): Promise<void> {
    return this.withLock(async () => {
      const monthUsage = this.data.months[monthKey];
      if (!monthUsage) return;
      const nextUsed = Math.max(0, (monthUsage[tier] ?? 0) - chars);
      this.data.months[monthKey] = { ...monthUsage, [tier]: nextUsed };
      await this.persist();
    });
  }

  incrementAiRequests(now: Date = new Date()): Promise<number> {
    return this.withLock(async () => {
      const dateKey = getTaipeiDateKey(now);
      const nextCount = (this.data.aiDaily[dateKey] ?? 0) + 1;
      this.data.aiDaily[dateKey] = nextCount;
      await this.persist();
      return nextCount;
    });
  }
}
