import {
  TIER_FREE_CHARS,
  type QuotaAnomaly,
  type QuotaStatus,
  type VoiceTier,
} from '@reader/shared';
import {
  AUTH_FAILURE_WINDOW_MS,
  authThrottleState,
  getBillingMonthKey,
  getTaipeiDateKey,
  resolveHardLimits,
  type AuthThrottleState,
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
    const monthKey = getBillingMonthKey(now);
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
      anomalies: await this.recentAnomalies(),
    };
  }

  async consumeOrReject(
    tier: VoiceTier,
    chars: number,
    now: Date = new Date()
  ): Promise<ConsumeResult> {
    const monthKey = getBillingMonthKey(now);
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
  /** 異常表未遷移時不拖垮配額查詢（部署順序仍應先跑 migration，見部署手冊） */
  private async recentAnomalies(): Promise<QuotaAnomaly[]> {
    try {
      const rows = await this.db
        .prepare(
          'SELECT at, kind, tier, chars, month_key FROM quota_anomalies ORDER BY id DESC LIMIT 5'
        )
        .all<{ at: string; kind: QuotaAnomaly['kind']; tier: VoiceTier; chars: number; month_key: string }>();
      return rows.results
        .map((r) => ({ at: r.at, kind: r.kind, tier: r.tier, chars: r.chars, monthKey: r.month_key }))
        .reverse();
    } catch (err) {
      console.error('[quota.anomalies]', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  async getAuthThrottle(key: string, now: Date = new Date()): Promise<AuthThrottleState> {
    const row = await this.db
      .prepare('SELECT count, window_start_ms FROM auth_failures WHERE key = ?')
      .bind(key)
      .first<{ count: number; window_start_ms: number }>();
    return authThrottleState(
      row ? { count: row.count, windowStartMs: row.window_start_ms } : undefined,
      now.getTime()
    );
  }

  async recordAuthFailure(key: string, now: Date = new Date()): Promise<AuthThrottleState> {
    const nowMs = now.getTime();
    // 順手清過期窗口，避免失敗鍵無界累積（僅失敗路徑多一次寫入）
    await this.db
      .prepare('DELETE FROM auth_failures WHERE ? - window_start_ms >= ?')
      .bind(nowMs, AUTH_FAILURE_WINDOW_MS)
      .run();
    const row = await this.db
      .prepare(
        `INSERT INTO auth_failures (key, count, window_start_ms) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN ? - window_start_ms >= ? THEN 1 ELSE count + 1 END,
           window_start_ms = CASE WHEN ? - window_start_ms >= ? THEN ? ELSE window_start_ms END
         RETURNING count, window_start_ms`
      )
      .bind(key, nowMs, nowMs, AUTH_FAILURE_WINDOW_MS, nowMs, AUTH_FAILURE_WINDOW_MS, nowMs)
      .first<{ count: number; window_start_ms: number }>();
    return authThrottleState(
      row ? { count: row.count, windowStartMs: row.window_start_ms } : undefined,
      nowMs
    );
  }

  async clearAuthFailures(key: string): Promise<void> {
    await this.db.prepare('DELETE FROM auth_failures WHERE key = ?').bind(key).run();
  }

  async recordAnomaly(anomaly: QuotaAnomaly): Promise<void> {
    await this.db
      .prepare(
        'INSERT INTO quota_anomalies (at, kind, tier, chars, month_key) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(anomaly.at, anomaly.kind, anomaly.tier, anomaly.chars, anomaly.monthKey)
      .run();
  }
}
