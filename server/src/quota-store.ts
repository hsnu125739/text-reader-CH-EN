import {
  TIER_FREE_CHARS,
  TIER_HARD_LIMITS,
  type QuotaAnomaly,
  type QuotaStatus,
  type VoiceTier,
} from '@reader/shared';

export const VOICE_TIERS: readonly VoiceTier[] = ['wavenet', 'neural2', 'chirp3_hd'];

export interface AuthFailureState {
  count: number;
  windowStartMs: number;
}

export interface QuotaData {
  months: Record<string, Partial<Record<VoiceTier, number>>>;
  aiDaily: Record<string, number>;
  authFailures: Record<string, AuthFailureState>;
  anomalies: QuotaAnomaly[];
}

/** 通行碼失敗節流政策（S9）：固定窗口內失敗達上限即鎖至窗口結束，不延長窗口 */
export const AUTH_FAILURE_LIMIT = 10;
export const AUTH_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const MAX_ANOMALIES_KEPT = 20;
const MAX_ANOMALIES_REPORTED = 5;
const MAX_AUTH_FAILURE_KEYS = 1000;

export interface AuthThrottleState {
  locked: boolean;
  /** 目前窗口內失敗次數（0 表示無需清除計數，避免每請求多一次 store 寫入） */
  failures: number;
  retryAfterSec?: number;
}

export function authThrottleState(
  state: AuthFailureState | undefined,
  nowMs: number
): AuthThrottleState {
  if (!state || nowMs - state.windowStartMs >= AUTH_FAILURE_WINDOW_MS) {
    return { locked: false, failures: 0 };
  }
  if (state.count < AUTH_FAILURE_LIMIT) return { locked: false, failures: state.count };
  return {
    locked: true,
    failures: state.count,
    retryAfterSec: Math.max(
      1,
      Math.ceil((state.windowStartMs + AUTH_FAILURE_WINDOW_MS - nowMs) / 1000)
    ),
  };
}

export type ConsumeResult =
  | { ok: true; monthKey: string; remainingChars: number }
  | { ok: false; monthKey: string; usedChars: number; hardLimitChars: number };

export interface QuotaStore {
  getStatus(now?: Date): Promise<QuotaStatus>;
  consumeOrReject(tier: VoiceTier, chars: number, now?: Date): Promise<ConsumeResult>;
  refund(monthKey: string, tier: VoiceTier, chars: number): Promise<void>;
  incrementAiRequests(now?: Date): Promise<number>;
  getAuthThrottle(key: string, now?: Date): Promise<AuthThrottleState>;
  recordAuthFailure(key: string, now?: Date): Promise<AuthThrottleState>;
  clearAuthFailures(key: string): Promise<void>;
  recordAnomaly(anomaly: QuotaAnomaly): Promise<void>;
}

/**
 * 月度 TTS 配額鍵（已裁決 #5）：對齊 GCP 帳單重設時區 America/Los_Angeles，
 * 避免月初 16 小時時差造成超用付費。
 */
const billingMonthFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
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

export function getBillingMonthKey(now: Date = new Date()): string {
  const p = partsMap(billingMonthFmt, now);
  return `${p.year}-${p.month}`;
}

export function getTaipeiDateKey(now: Date = new Date()): string {
  const p = partsMap(taipeiDateFmt, now);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * 配額夾限（S9 零帳單防線）：環境變數／覆寫值只能調低、不得高於免費額度
 * 90% 的硬上限；超限夾回硬上限並警告，絕不放寬。
 */
export function resolveHardLimits(
  overrides?: Partial<Record<VoiceTier, number>>
): Record<VoiceTier, number> {
  const resolve = (tier: VoiceTier): number => {
    const requested = overrides?.[tier] ?? TIER_HARD_LIMITS[tier];
    if (requested > TIER_HARD_LIMITS[tier]) {
      console.warn(
        `[quota] ${tier} 配額 ${requested} 超過免費額度硬上限 ${TIER_HARD_LIMITS[tier]}，已夾限。`
      );
      return TIER_HARD_LIMITS[tier];
    }
    return Math.max(0, requested);
  };
  return { wavenet: resolve('wavenet'), neural2: resolve('neural2'), chirp3_hd: resolve('chirp3_hd') };
}

export function parseQuotaLimitEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`環境變數 ${name} 必須為非負整數，收到：${value}`);
  }
  return parsed;
}

export interface QuotaLimitEnv {
  TTS_LIMIT_WAVENET?: string;
  TTS_LIMIT_NEURAL2?: string;
  TTS_LIMIT_CHIRP3_HD?: string;
}

export function parseQuotaLimitsFromEnv(env: QuotaLimitEnv): Record<VoiceTier, number> {
  return {
    wavenet: parseQuotaLimitEnv(env.TTS_LIMIT_WAVENET, TIER_HARD_LIMITS.wavenet, 'TTS_LIMIT_WAVENET'),
    neural2: parseQuotaLimitEnv(env.TTS_LIMIT_NEURAL2, TIER_HARD_LIMITS.neural2, 'TTS_LIMIT_NEURAL2'),
    chirp3_hd: parseQuotaLimitEnv(
      env.TTS_LIMIT_CHIRP3_HD,
      TIER_HARD_LIMITS.chirp3_hd,
      'TTS_LIMIT_CHIRP3_HD'
    ),
  };
}

export function buildQuotaTiers(
  usage: Partial<Record<VoiceTier, number>>,
  limits: Record<VoiceTier, number>
): QuotaStatus['tiers'] {
  return {
    wavenet: {
      tier: 'wavenet',
      usedChars: usage.wavenet ?? 0,
      hardLimitChars: limits.wavenet,
      freeTierChars: TIER_FREE_CHARS.wavenet,
    },
    neural2: {
      tier: 'neural2',
      usedChars: usage.neural2 ?? 0,
      hardLimitChars: limits.neural2,
      freeTierChars: TIER_FREE_CHARS.neural2,
    },
    chirp3_hd: {
      tier: 'chirp3_hd',
      usedChars: usage.chirp3_hd ?? 0,
      hardLimitChars: limits.chirp3_hd,
      freeTierChars: TIER_FREE_CHARS.chirp3_hd,
    },
  };
}

export function emptyQuotaData(): QuotaData {
  return { months: {}, aiDaily: {}, authFailures: {}, anomalies: [] };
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
          authFailures: { ...(initialData.authFailures ?? {}) },
          anomalies: [...(initialData.anomalies ?? [])],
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
      const monthKey = getBillingMonthKey(now);
      const dateKey = getTaipeiDateKey(now);
      const monthUsage = this.data.months[monthKey] ?? {};

      return {
        monthKey,
        tiers: buildQuotaTiers(monthUsage, this.limits),
        aiRequestsToday: this.data.aiDaily[dateKey] ?? 0,
        anomalies: this.data.anomalies.slice(-MAX_ANOMALIES_REPORTED),
      };
    });
  }

  consumeOrReject(tier: VoiceTier, chars: number, now: Date = new Date()): Promise<ConsumeResult> {
    return this.withLock(async () => {
      const monthKey = getBillingMonthKey(now);
      const prevMonthUsage = this.data.months[monthKey];
      const monthUsage = prevMonthUsage ?? {};
      const usedChars = monthUsage[tier] ?? 0;
      const hardLimitChars = this.limits[tier];

      if (usedChars + chars > hardLimitChars) {
        return { ok: false, monthKey, usedChars, hardLimitChars };
      }

      const nextUsed = usedChars + chars;
      this.data.months[monthKey] = { ...monthUsage, [tier]: nextUsed };
      try {
        await this.persist();
      } catch (err) {
        if (prevMonthUsage === undefined) delete this.data.months[monthKey];
        else this.data.months[monthKey] = prevMonthUsage;
        throw err;
      }
      return { ok: true, monthKey, remainingChars: hardLimitChars - nextUsed };
    });
  }

  refund(monthKey: string, tier: VoiceTier, chars: number): Promise<void> {
    return this.withLock(async () => {
      const prevMonthUsage = this.data.months[monthKey];
      if (!prevMonthUsage) return;
      const nextUsed = Math.max(0, (prevMonthUsage[tier] ?? 0) - chars);
      this.data.months[monthKey] = { ...prevMonthUsage, [tier]: nextUsed };
      try {
        await this.persist();
      } catch (err) {
        this.data.months[monthKey] = prevMonthUsage;
        throw err;
      }
    });
  }

  incrementAiRequests(now: Date = new Date()): Promise<number> {
    return this.withLock(async () => {
      const dateKey = getTaipeiDateKey(now);
      const prev = this.data.aiDaily[dateKey];
      const nextCount = (prev ?? 0) + 1;
      this.data.aiDaily[dateKey] = nextCount;
      try {
        await this.persist();
      } catch (err) {
        if (prev === undefined) delete this.data.aiDaily[dateKey];
        else this.data.aiDaily[dateKey] = prev;
        throw err;
      }
      return nextCount;
    });
  }
  getAuthThrottle(key: string, now: Date = new Date()): Promise<AuthThrottleState> {
    return this.withLock(async () =>
      authThrottleState(this.data.authFailures[key], now.getTime())
    );
  }

  recordAuthFailure(key: string, now: Date = new Date()): Promise<AuthThrottleState> {
    return this.withLock(async () => {
      const nowMs = now.getTime();
      const prevFailures = { ...this.data.authFailures };
      // 順手清過期窗口，避免失敗鍵無界累積
      for (const [k, v] of Object.entries(this.data.authFailures)) {
        if (nowMs - v.windowStartMs >= AUTH_FAILURE_WINDOW_MS) delete this.data.authFailures[k];
      }
      const prev = this.data.authFailures[key];
      const next: AuthFailureState =
        !prev || nowMs - prev.windowStartMs >= AUTH_FAILURE_WINDOW_MS
          ? { count: 1, windowStartMs: nowMs }
          : { count: prev.count + 1, windowStartMs: prev.windowStartMs };
      this.data.authFailures[key] = next;
      const keys = Object.keys(this.data.authFailures);
      if (keys.length > MAX_AUTH_FAILURE_KEYS) {
        keys.sort((a, b) => this.data.authFailures[a].windowStartMs - this.data.authFailures[b].windowStartMs);
        for (const k of keys.slice(0, keys.length - MAX_AUTH_FAILURE_KEYS)) {
          if (k !== key) delete this.data.authFailures[k];
        }
      }
      try {
        await this.persist();
      } catch (err) {
        this.data.authFailures = prevFailures;
        throw err;
      }
      return authThrottleState(next, nowMs);
    });
  }

  clearAuthFailures(key: string): Promise<void> {
    return this.withLock(async () => {
      if (!(key in this.data.authFailures)) return;
      const prev = this.data.authFailures[key];
      delete this.data.authFailures[key];
      try {
        await this.persist();
      } catch (err) {
        this.data.authFailures[key] = prev;
        throw err;
      }
    });
  }

  recordAnomaly(anomaly: QuotaAnomaly): Promise<void> {
    return this.withLock(async () => {
      const prev = this.data.anomalies;
      this.data.anomalies = [...prev, anomaly].slice(-MAX_ANOMALIES_KEPT);
      try {
        await this.persist();
      } catch (err) {
        this.data.anomalies = prev;
        throw err;
      }
    });
  }
}
