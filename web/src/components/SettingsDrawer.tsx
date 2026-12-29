import {
  TIER_FREE_CHARS,
  TIER_HARD_LIMITS,
  type QuotaStatus,
  type UserSettings,
  type VoiceTier,
} from '@reader/shared';
import type { VoiceOption } from '../api/client';
import { Dialog } from './Dialog';
import { IconMoon, IconSun } from './icons';

const TIER_LABELS: Record<VoiceTier, string> = {
  wavenet: 'WaveNet',
  neural2: 'Neural2',
  chirp3_hd: 'Chirp 3: HD',
};

const FALLBACK_ZH_TW_WAVENET = ['cmn-TW-Wavenet-A', 'cmn-TW-Wavenet-B', 'cmn-TW-Wavenet-C'];
const FALLBACK_ZH_CN_WAVENET = [
  'cmn-CN-Wavenet-A',
  'cmn-CN-Wavenet-B',
  'cmn-CN-Wavenet-C',
  'cmn-CN-Wavenet-D',
];

const FALLBACK_EN: Record<VoiceTier, string[]> = {
  wavenet: ['en-US-Wavenet-D', 'en-US-Wavenet-A', 'en-US-Wavenet-F'],
  neural2: ['en-US-Neural2-D', 'en-US-Neural2-A', 'en-US-Neural2-F'],
  chirp3_hd: ['en-US-Chirp3-HD-Aoede', 'en-US-Chirp3-HD-Charon'],
};

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  settings: UserSettings;
  onChange: (next: UserSettings) => void;
  voices: VoiceOption[];
  quota: QuotaStatus | null;
  quotaError: string | null;
  onRefreshQuota: () => void;
  cacheUsage: { bytes: number; count: number };
  onClearCache: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function resolveVoiceOptions(
  voices: VoiceOption[],
  tier: VoiceTier,
  lang: 'zh' | 'en-US',
): { options: string[]; fallbackUsed: boolean; cnTierAvailable: boolean } {
  if (lang === 'en-US') {
    const byLang = voices.filter((v) => v.languageCode === 'en-US');
    if (byLang.length > 0) {
      const exact = byLang.filter((v) => v.tier === tier).map((v) => v.name);
      if (exact.length > 0) {
        return { options: exact, fallbackUsed: false, cnTierAvailable: false };
      }
      return { options: byLang.map((v) => v.name), fallbackUsed: true, cnTierAvailable: false };
    }
    return { options: FALLBACK_EN[tier], fallbackUsed: false, cnTierAvailable: false };
  }

  const tw = voices.filter((v) => v.languageCode === 'cmn-TW');
  const cn = voices.filter((v) => v.languageCode === 'cmn-CN');
  if (tw.length === 0 && cn.length === 0) {
    return {
      options: [...FALLBACK_ZH_TW_WAVENET, ...FALLBACK_ZH_CN_WAVENET],
      fallbackUsed: tier !== 'wavenet',
      cnTierAvailable: false,
    };
  }

  const twExact = tw.filter((v) => v.tier === tier).map((v) => v.name);
  const cnExact = cn.filter((v) => v.tier === tier).map((v) => v.name);
  const twFallback = tw.filter((v) => v.tier === 'wavenet').map((v) => v.name);
  const cnFallback = cn.filter((v) => v.tier === 'wavenet').map((v) => v.name);

  const twList =
    twExact.length > 0
      ? twExact
      : twFallback.length > 0
        ? twFallback
        : tw.map((v) => v.name);
  // 避免在繁中未提供所選等級時意外混入其他更高費率等級的簡中聲線
  const cnList =
    cnExact.length > 0
      ? cnExact
      : twExact.length === 0
        ? cnFallback.length > 0
          ? cnFallback
          : cn.map((v) => v.name)
        : [];

  return {
    options: [...twList, ...cnList],
    fallbackUsed: twExact.length === 0,
    cnTierAvailable: cnExact.length > 0,
  };
}

export function reconcileVoiceSettings(
  settings: UserSettings,
  voices: VoiceOption[],
): UserSettings {
  if (voices.length === 0) return settings;
  const zhNames = new Set(
    voices
      .filter((v) => v.languageCode === 'cmn-TW' || v.languageCode === 'cmn-CN')
      .map((v) => v.name),
  );
  const enNames = new Set(
    voices.filter((v) => v.languageCode === 'en-US').map((v) => v.name),
  );
  const nextZh =
    zhNames.size > 0 && !zhNames.has(settings.zhVoiceName)
      ? resolveVoiceOptions(voices, settings.defaultTier, 'zh').options[0]
      : settings.zhVoiceName;
  const nextEn =
    enNames.size > 0 && !enNames.has(settings.enVoiceName)
      ? resolveVoiceOptions(voices, settings.defaultTier, 'en-US').options[0]
      : settings.enVoiceName;
  if (nextZh === settings.zhVoiceName && nextEn === settings.enVoiceName) {
    return settings;
  }
  return { ...settings, zhVoiceName: nextZh, enVoiceName: nextEn };
}

export function SettingsDrawer({
  open,
  onClose,
  settings,
  onChange,
  voices,
  quota,
  quotaError,
  onRefreshQuota,
  cacheUsage,
  onClearCache,
}: SettingsDrawerProps) {
  const zh = resolveVoiceOptions(voices, settings.defaultTier, 'zh');
  const en = resolveVoiceOptions(voices, settings.defaultTier, 'en-US');
  const zhOptions = zh.options;
  const twOptions = zhOptions.filter((name) => name.startsWith('cmn-TW'));
  const cnOptions = zhOptions.filter((name) => name.startsWith('cmn-CN'));
  const enOptions = en.options;

  const handleTierChange = (tier: VoiceTier) => {
    const nextZhList = resolveVoiceOptions(voices, tier, 'zh').options;
    const nextEnList = resolveVoiceOptions(voices, tier, 'en-US').options;
    onChange({
      ...settings,
      defaultTier: tier,
      zhVoiceName: nextZhList.includes(settings.zhVoiceName)
        ? settings.zhVoiceName
        : nextZhList[0],
      enVoiceName: nextEnList.includes(settings.enVoiceName)
        ? settings.enVoiceName
        : nextEnList[0],
    });
  };

  return (
    <Dialog open={open} onClose={onClose} title="閱讀與語音設定" variant="drawer-right">
      <section className="settings-section">
        <h3 className="settings-heading">外觀與排版</h3>
        <div className="field">
          <span className="field-label">佈景主題</span>
          <div className="theme-toggle-group">
            <button
              type="button"
              className={`btn${settings.theme === 'paper' ? ' btn-active' : ''}`}
              onClick={() => onChange({ ...settings, theme: 'paper' })}
            >
              <IconSun width={18} height={18} />
              米白紙質
            </button>
            <button
              type="button"
              className={`btn${settings.theme === 'dark' ? ' btn-active' : ''}`}
              onClick={() => onChange({ ...settings, theme: 'dark' })}
            >
              <IconMoon width={18} height={18} />
              深色夜間
            </button>
          </div>
        </div>

        <div className="field">
          <label htmlFor="font-size-slider" className="field-label">字體大小</label>
          <div className="range-row">
            <input
              id="font-size-slider"
              type="range"
              min={14}
              max={28}
              step={1}
              value={settings.fontSizePx}
              onChange={(e) => onChange({ ...settings, fontSizePx: Number(e.target.value) })}
            />
            <span className="range-val">{settings.fontSizePx}px</span>
          </div>
        </div>

        <div className="field">
          <label htmlFor="line-height-slider" className="field-label">行距</label>
          <div className="range-row">
            <input
              id="line-height-slider"
              type="range"
              min={1.4}
              max={2.4}
              step={0.05}
              value={settings.lineHeight}
              onChange={(e) => onChange({ ...settings, lineHeight: Number(e.target.value) })}
            />
            <span className="range-val">{settings.lineHeight.toFixed(2)}</span>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="settings-heading">語音與混讀</h3>
        <div className="field">
          <label htmlFor="tier-select" className="field-label">語音等級</label>
          <select
            id="tier-select"
            className="select"
            value={settings.defaultTier}
            onChange={(e) => handleTierChange(e.target.value as VoiceTier)}
          >
            <option value="wavenet">WaveNet（免費額度最高）</option>
            <option value="neural2">Neural2（自然度進階）</option>
            <option value="chirp3_hd">Chirp 3: HD（高傳真）</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="zh-voice-select" className="field-label">中文聲線</label>
          <select
            id="zh-voice-select"
            className="select"
            value={zhOptions.includes(settings.zhVoiceName) ? settings.zhVoiceName : zhOptions[0]}
            onChange={(e) => onChange({ ...settings, zhVoiceName: e.target.value })}
          >
            {twOptions.length > 0 && (
              <optgroup label="繁體中文（cmn-TW）">
                {twOptions.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </optgroup>
            )}
            {cnOptions.length > 0 && (
              <optgroup label="簡體中文（cmn-CN・替代方案）">
                {cnOptions.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </optgroup>
            )}
          </select>
          {zh.fallbackUsed && (
            <p className="field-hint">
              {zh.cnTierAvailable
                ? `GCP 繁體中文（cmn-TW）目前未提供 ${TIER_LABELS[settings.defaultTier]}，已保留繁中 WaveNet，並提供簡體中文（cmn-CN）${TIER_LABELS[settings.defaultTier]} 作為替代方案。`
                : `GCP 中文目前未提供 ${TIER_LABELS[settings.defaultTier]}，已列出可用的繁體／簡體中文 WaveNet 聲線（不影響英文聲線）。`}
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="en-voice-select" className="field-label">英文聲線</label>
          <select
            id="en-voice-select"
            className="select"
            value={enOptions.includes(settings.enVoiceName) ? settings.enVoiceName : enOptions[0]}
            onChange={(e) => onChange({ ...settings, enVoiceName: e.target.value })}
          >
            {enOptions.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="mixed-mode-select" className="field-label">中英混讀模式</label>
          <select
            id="mixed-mode-select"
            className="select"
            value={settings.mixedLangMode}
            onChange={(e) =>
              onChange({
                ...settings,
                mixedLangMode: e.target.value as UserSettings['mixedLangMode'],
              })
            }
          >
            <option value="auto_per_sentence">逐句自動切換聲線</option>
            <option value="document_primary">統一使用全文主語言聲線</option>
          </select>
        </div>

        <div className="field">
          <label className="switch-row" htmlFor="ssml-toggle">
            <span className="field-label">SSML 抑揚頓挫</span>
            <input
              id="ssml-toggle"
              type="checkbox"
              checked={settings.ssmlEnabled}
              onChange={(e) => onChange({ ...settings, ssmlEnabled: e.target.checked })}
            />
          </label>
          <p className="field-hint">
            提醒：GCP Cloud TTS 會將 SSML 標籤本身計入免費字元數；關閉後改傳純文字，可再省約 15%～25%。
          </p>
        </div>

        <div className="field">
          <label className="switch-row" htmlFor="ai-assist-toggle">
            <span className="field-label">AI 智慧整理（Gemini Decision 2）</span>
            <input
              id="ai-assist-toggle"
              type="checkbox"
              checked={settings.aiAssistEnabled}
              onChange={(e) => onChange({ ...settings, aiAssistEnabled: e.target.checked })}
            />
          </label>
          <p className="field-hint">
            開啟時：匯入會自動辨識文件類別並套用專屬規則，且閱讀頁可使用「AI 智慧整理」。關閉後僅套用通用規則，不會呼叫 AI。
          </p>
        </div>

        <div className="field">
          <label className="switch-row" htmlFor="per-page-classify-toggle">
            <span className="field-label">每一頁獨立判定類別</span>
            <input
              id="per-page-classify-toggle"
              type="checkbox"
              checked={settings.perPageClassify}
              disabled={!settings.aiAssistEnabled}
              onChange={(e) => onChange({ ...settings, perPageClassify: e.target.checked })}
            />
          </label>
          <p className="field-hint">
            適用於多類別合在一起的複雜 PDF（例如簡報＋歌譜＋經文綱目）。勾選後匯入時會逐頁批次呼叫 Decision 2，並各自套用專屬規則。
          </p>
        </div>

        <div className="field">
          <label htmlFor="prefetch-select" className="field-label">預載句數</label>
          <select
            id="prefetch-select"
            className="select"
            value={String(settings.prefetchCount)}
            onChange={(e) => onChange({ ...settings, prefetchCount: Number(e.target.value) })}
          >
            <option value="2">預載後 2 句（預設）</option>
            <option value="3">預載後 3 句</option>
          </select>
        </div>
      </section>

      <section className="settings-section">
        <div className="switch-row">
          <h3 className="settings-heading" style={{ margin: 0 }}>
            本月免費額度{quota ? `（${quota.monthKey}）` : ''}
          </h3>
          <button type="button" className="btn btn-sm" onClick={onRefreshQuota}>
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
      </section>

      <section className="settings-section">
        <h3 className="settings-heading">本機離線音訊快取</h3>
        <div className="switch-row">
          <span className="field-hint">
            已使用 {formatBytes(cacheUsage.bytes)}（{cacheUsage.count} 句，上限 200 MB）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={cacheUsage.count === 0}
            onClick={onClearCache}
          >
            清除快取
          </button>
        </div>
      </section>
    </Dialog>
  );
}
