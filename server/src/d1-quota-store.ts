import {
  TIER_FREE_CHARS,
  type QuotaStatus,
  type VoiceTier,
} from '@reader/shared';
import {
  getTaipeiDateKey,
  getTaipeiMonthKey,
  resolveHardLimits,
  type ConsumeResult,
  type QuotaStore,
} from './quota-store.js';

export interface D1RunResult {
  meta?: { changes?: number };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<D1RunResult>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

/** Portable Cloudflare D1 QuotaStore using atomic conditional SQL updates (zero node:* imports). */
export class D1QuotaStore implements QuotaStore {
  private readonly db: D1DatabaseLike;
  private readonly limits: Record<VoiceTier, number>;

  constructor(db: D1DatabaseLike, limits?: Partial<Record<VoiceTier, number>>) {
    this.db = db;
    this.limits = resolveHardLimits(limits);
  }

  async getStatus(now: Date = new Date()): Promise<QuotaStatus> {
    const monthKey = getTaipeiMonthKey(now);
    const dateKey = getTaipeiDateKey(now);

    const quotaRows = await this.db
      .prepare('SELECT tier, used_chars FROM tts_quota WHERE month_key = ?')
      .bind(monthKey)
      .all<{ tier: string; used_chars: number }>();

    const usageMap: Partial<Record<VoiceTier, number>> = {};
    for (const row of quotaRows.results) {
      if (row.tier === 'wavenet' || row.tier === 'neural2' || row.tier === 'chirp3_hd') {
        usageMap[row.tier] = row.used_chars;
      }
    }

    const aiRow = await this.db
      .prepare('SELECT request_count FROM ai_daily_quota WHERE date_key = ?')
      .bind(dateKey)
      .first<{ request_count: number }>();

    return {
      monthKey,
      tiers: {
        wavenet: {
          tier: 'wavenet',
          usedChars: usageMap.wavenet ?? 0,
          hardLimitChars: this.limits.wavenet,
          freeTierChars: TIER_FREE_CHARS.wavenet,
        },
        neural2: {
          tier: 'neural2',
          usedChars: usageMap.neural2 ?? 0,
          hardLimitChars: this.limits.neural2,
          freeTierChars: TIER_FREE_CHARS.neural2,
        },
        chirp3_hd: {
          tier: 'chirp3_hd',
          usedChars: usageMap.chirp3_hd ?? 0,
          hardLimitChars: this.limits.chirp3_hd,
          freeTierChars: TIER_FREE_CHARS.chirp3_hd,
        },
      },
      aiRequestsToday: aiRow?.request_count ?? 0,
    };
  }

  async consumeOrReject(
    tier: VoiceTier,
    chars: number,
    now: Date = new Date()
  ): Promise<ConsumeResult> {
    const monthKey = getTaipeiMonthKey(now);
    const hardLimitChars = this.limits[tier];

    await this.db
      .prepare('INSERT OR IGNORE INTO tts_quota (month_key, tier, used_chars) VALUES (?, ?, 0)')
      .bind(monthKey, tier)
      .run();

    const updateRes = await this.db
      .prepare(
        'UPDATE tts_quota SET used_chars = used_chars + ? WHERE month_key = ? AND tier = ? AND used_chars + ? <= ?'
      )
      .bind(chars, monthKey, tier, chars, hardLimitChars)
      .run();

    const row = await this.db
      .prepare('SELECT used_chars FROM tts_quota WHERE month_key = ? AND tier = ?')
      .bind(monthKey, tier)
      .first<{ used_chars: number }>();

    const currentUsed = row?.used_chars ?? 0;
    if ((updateRes.meta?.changes ?? 0) !== 1) {
      return { ok: false, monthKey, usedChars: currentUsed, hardLimitChars };
    }
    return { ok: true, monthKey, remainingChars: Math.max(0, hardLimitChars - currentUsed) };
  }

  async refund(monthKey: string, tier: VoiceTier, chars: number): Promise<void> {
    await this.db
      .prepare(
        'UPDATE tts_quota SET used_chars = MAX(0, used_chars - ?) WHERE month_key = ? AND tier = ?'
      )
      .bind(chars, monthKey, tier)
      .run();
  }

  async incrementAiRequests(now: Date = new Date()): Promise<number> {
    const dateKey = getTaipeiDateKey(now);
    await this.db
      .prepare(
        'INSERT INTO ai_daily_quota (date_key, request_count) VALUES (?, 1) ON CONFLICT(date_key) DO UPDATE SET request_count = request_count + 1'
      )
      .bind(dateKey)
      .run();

    const row = await this.db
      .prepare('SELECT request_count FROM ai_daily_quota WHERE date_key = ?')
      .bind(dateKey)
      .first<{ request_count: number }>();
    return row?.request_count ?? 1;
  }
}
