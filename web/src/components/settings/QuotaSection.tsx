/**
 * 本月免費額度 section（S5 自 SettingsDrawer 拆出）。
 */
import {
  TIER_FREE_CHARS,
  TIER_HARD_LIMITS,
  type QuotaStatus,
  type VoiceTier,
} from '@reader/shared';
import { TIER_LABELS } from './voice-groups';

export interface SettingsQuotaProps {
  status: QuotaStatus | null;
  error: string | null;
  onRefresh: () => void;
}

export function QuotaSection({ status: quota, error: quotaError, onRefresh }: SettingsQuotaProps) {
  return (
    <section className="settings-section">
      <div className="switch-row">
        <h3 className="settings-heading" style={{ margin: 0 }}>
          本月免費額度{quota ? `（${quota.monthKey}）` : ''}
        </h3>
        <button type="button" className="btn btn-sm" onClick={onRefresh}>
          更新
        </button>
      </div>

      {quotaError && <div className="alert alert-warn">{quotaError}</div>}

      {(['wavenet', 'neural2', 'chirp3_hd'] as VoiceTier[]).map((tier) => {
        const usage = quota?.tiers[tier];
        const used = usage?.usedChars ?? 0;
        const hard = usage?.hardLimitChars ?? TIER_HARD_LIMITS[tier];
        const free = usage?.freeTierChars ?? TIER_FREE_CHARS[tier];
        const pct = hard > 0 ? Math.min(100, (used / hard) * 100) : 0;
        return (
          <div className="quota-row" key={tier}>
            <div className="quota-row-head">
              <strong>{TIER_LABELS[tier]}</strong>
              <span>
                {used.toLocaleString()} / {hard.toLocaleString()}
              </span>
            </div>
            <progress className="app-progress" max={Math.max(1, hard)} value={used}>
              {pct.toFixed(0)}%
            </progress>
            <p className="field-hint">
              硬上限 {pct.toFixed(1)}%（官方免費 {free.toLocaleString()} 字元／月）
            </p>
          </div>
        );
      })}

      {quota && (
        <p className="field-hint">今日 AI 智慧整理呼叫：{quota.aiRequestsToday} 次</p>
      )}

      {quota?.anomalies && quota.anomalies.length > 0 && (
        <div className="alert alert-warn">
          配額異常記錄（最近 {quota.anomalies.length} 筆）：
          {quota.anomalies.map((a, i) => (
            <div key={`${a.at}-${a.kind}-${a.chars}-${i}`}>
              {a.monthKey} {a.tier} {a.chars} 字元：
              {a.kind === 'refund-failed' ? '合成失敗退款未成（可能多扣）' : '重試補扣未成'}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
