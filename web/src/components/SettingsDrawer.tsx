import { useState } from 'react';
import {
  DOC_CATEGORY_LABELS,
  TIER_FREE_CHARS,
  TIER_HARD_LIMITS,
  type LexiconEntry,
  type QuotaStatus,
  type TemplateFingerprintRecord,
  type UserSettings,
  type VoiceTier,
} from '@reader/shared';
import type { VoiceOption } from '../api/client';
import {
  BUILTIN_LEXICON,
  getDefaultReadingOptionValue,
  getReadingOption,
  getSettingsReadingOptions,
} from '../core/speech';
import { Dialog } from './Dialog';
import { IconMoon, IconSun } from './icons';

const TIER_ORDER: readonly VoiceTier[] = ['wavenet', 'neural2', 'chirp3_hd'];

const TIER_LABELS: Record<VoiceTier, string> = {
  wavenet: 'WaveNet（基本）',
  neural2: 'Neural2（進階）',
  chirp3_hd: 'Chirp 3（最自然）',
};

const CURATED_CHIRP3_SUFFIXES = [
  'Aoede',
  'Kore',
  'Leda',
  'Charon',
  'Orus',
  'Iapetus',
] as const;

const FALLBACK_VOICES: readonly VoiceOption[] = [
  { name: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'cmn-TW-Wavenet-B', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-TW-Wavenet-C', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'en-US-Wavenet-D', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'en-US-Wavenet-F', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'en-US-Neural2-D', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'MALE' },
  { name: 'en-US-Neural2-F', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'FEMALE' },
  { name: 'en-US-Chirp3-HD-Aoede', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
  { name: 'en-US-Chirp3-HD-Charon', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'MALE' },
];

export interface VoiceOptionGroup {
  label: string;
  voices: VoiceOption[];
}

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
  sourcesUsage: { bytes: number; count: number };
  onClearSources: () => void;
  templates: TemplateFingerprintRecord[];
  onDeleteTemplate: (id: string) => void;
  onClearTemplates: () => void;
  lexicon: LexiconEntry[];
  onSaveLexiconEntry: (entry: LexiconEntry) => void;
  onDeleteLexiconEntry: (id: string) => void;
  onClearLexicon: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatVoiceOptionLabel(
  voice: Pick<VoiceOption, 'name' | 'ssmlGender'>,
): string {
  if (voice.ssmlGender === 'FEMALE') return `${voice.name}（女）`;
  if (voice.ssmlGender === 'MALE') return `${voice.name}（男）`;
  return voice.name;
}

function curateChirp3(list: VoiceOption[]): VoiceOption[] {
  const picked: VoiceOption[] = [];
  for (const suffix of CURATED_CHIRP3_SUFFIXES) {
    const match = list.find((v) => v.name.endsWith(`-${suffix}`));
    if (match) picked.push(match);
  }
  return picked.length > 0 ? picked : list.slice(0, 6);
}

export function buildVoiceGroups(
  voices: VoiceOption[],
  lang: 'zh' | 'en-US',
): VoiceOptionGroup[] {
  if (lang === 'en-US') {
    const raw = voices.filter((v) => v.languageCode === 'en-US');
    const source =
      raw.length > 0 ? raw : FALLBACK_VOICES.filter((v) => v.languageCode === 'en-US');
    return TIER_ORDER.map((tier) => {
      const matched = source.filter((v) => v.tier === tier);
      return {
        label: TIER_LABELS[tier],
        voices: tier === 'chirp3_hd' ? curateChirp3(matched) : matched,
      };
    }).filter((g) => g.voices.length > 0);
  }

  const rawZh = voices.filter(
    (v) => v.languageCode === 'cmn-TW' || v.languageCode === 'cmn-CN',
  );
  const source =
    rawZh.length > 0
      ? rawZh
      : FALLBACK_VOICES.filter(
          (v) => v.languageCode === 'cmn-TW' || v.languageCode === 'cmn-CN',
        );
  const locales: Array<{ code: 'cmn-TW' | 'cmn-CN'; label: string }> = [
    { code: 'cmn-TW', label: '繁體中文' },
    { code: 'cmn-CN', label: '簡體中文' },
  ];
  const groups: VoiceOptionGroup[] = [];
  for (const loc of locales) {
    const byLoc = source.filter((v) => v.languageCode === loc.code);
    for (const tier of TIER_ORDER) {
      if (loc.code === 'cmn-CN' && tier === 'wavenet') continue;
      const matched = byLoc.filter((v) => v.tier === tier);
      if (matched.length === 0) continue;
      groups.push({
        label: `${loc.label}・${TIER_LABELS[tier]}`,
        voices: tier === 'chirp3_hd' ? curateChirp3(matched) : matched,
      });
    }
  }
  return groups;
}

export function reconcileVoiceSettings(
  settings: UserSettings,
  voices: VoiceOption[],
): UserSettings {
  if (voices.length === 0) return settings;
  const zhOptions = buildVoiceGroups(voices, 'zh').flatMap((g) =>
    g.voices.map((v) => v.name),
  );
  const enOptions = buildVoiceGroups(voices, 'en-US').flatMap((g) =>
    g.voices.map((v) => v.name),
  );
  const nextZh =
    zhOptions.length > 0 && !zhOptions.includes(settings.zhVoiceName)
      ? zhOptions[0]
      : settings.zhVoiceName;
  const nextEn =
    enOptions.length > 0 && !enOptions.includes(settings.enVoiceName)
      ? enOptions[0]
      : settings.enVoiceName;
  const allOptions = [...zhOptions, ...enOptions];
  const nextDialogue =
    settings.dialogueVoiceName && !allOptions.includes(settings.dialogueVoiceName)
      ? ''
      : settings.dialogueVoiceName;
  if (
    nextZh === settings.zhVoiceName &&
    nextEn === settings.enVoiceName &&
    nextDialogue === settings.dialogueVoiceName
  ) {
    return settings;
  }
  return {
    ...settings,
    zhVoiceName: nextZh,
    enVoiceName: nextEn,
    dialogueVoiceName: nextDialogue,
  };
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
  sourcesUsage,
  onClearSources,
  templates,
  onDeleteTemplate,
  onClearTemplates,
  lexicon,
  onSaveLexiconEntry,
  onDeleteLexiconEntry,
  onClearLexicon,
}: SettingsDrawerProps) {
  const [lexMatch, setLexMatch] = useState('');
  const [lexAction, setLexAction] = useState<LexiconEntry['action']>('replace');
  const [lexValue, setLexValue] = useState('');
  const zhGroups = buildVoiceGroups(voices, 'zh');
  const enGroups = buildVoiceGroups(voices, 'en-US');
  const zhOptions = zhGroups.flatMap((g) => g.voices.map((v) => v.name));
  const enOptions = enGroups.flatMap((g) => g.voices.map((v) => v.name));
  const allVoiceOptions = [...zhOptions, ...enOptions];

  const textProcessingOptions = getSettingsReadingOptions('settings-text');
  const roleReadingOptions = getSettingsReadingOptions('settings-role');
  const hasModifiedTextOptions = textProcessingOptions.some(
    (opt) => getReadingOption(settings, opt.id) !== getDefaultReadingOptionValue(opt.id),
  );
  const hasModifiedRoleOptions = roleReadingOptions.some(
    (opt) => getReadingOption(settings, opt.id) !== getDefaultReadingOptionValue(opt.id),
  );

  const updateReadingOption = (id: string, value: boolean | string) => {
    onChange({
      ...settings,
      readingOptions: {
        ...settings.readingOptions,
        [id]: value,
      },
    });
  };

  const resetOptionGroup = (ids: readonly string[]) => {
    const nextReadingOptions = { ...settings.readingOptions };
    for (const id of ids) {
      const def = getDefaultReadingOptionValue(id);
      if (def !== undefined) nextReadingOptions[id] = def;
    }
    onChange({
      ...settings,
      readingOptions: nextReadingOptions,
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
          <label htmlFor="zh-voice-select" className="field-label">中文聲線</label>
          <select
            id="zh-voice-select"
            className="select"
            value={zhOptions.includes(settings.zhVoiceName) ? settings.zhVoiceName : zhOptions[0]}
            onChange={(e) => onChange({ ...settings, zhVoiceName: e.target.value })}
          >
            {zhGroups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.voices.map((voice) => (
                  <option key={voice.name} value={voice.name}>
                    {formatVoiceOptionLabel(voice)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <p className="field-hint">
            各聲線依所屬等級計入對應的每月免費額度（WaveNet 400 萬字、Chirp 3 與 Neural2 各 100 萬字）。
          </p>
        </div>

        <div className="field">
          <label htmlFor="en-voice-select" className="field-label">英文聲線</label>
          <select
            id="en-voice-select"
            className="select"
            value={enOptions.includes(settings.enVoiceName) ? settings.enVoiceName : enOptions[0]}
            onChange={(e) => onChange({ ...settings, enVoiceName: e.target.value })}
          >
            {enGroups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.voices.map((voice) => (
                  <option key={voice.name} value={voice.name}>
                    {formatVoiceOptionLabel(voice)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="dialogue-voice-select" className="field-label">第二聲線（對話／引文）</label>
          <select
            id="dialogue-voice-select"
            className="select"
            value={
              settings.dialogueVoiceName && allVoiceOptions.includes(settings.dialogueVoiceName)
                ? settings.dialogueVoiceName
                : ''
            }
            onChange={(e) => onChange({ ...settings, dialogueVoiceName: e.target.value })}
          >
            <option value="">無第二聲線</option>
            {zhGroups.map((group) => (
              <optgroup key={`dlg-zh-${group.label}`} label={group.label}>
                {group.voices.map((voice) => (
                  <option key={voice.name} value={voice.name}>
                    {formatVoiceOptionLabel(voice)}
                  </option>
                ))}
              </optgroup>
            ))}
            {enGroups.map((group) => (
              <optgroup key={`dlg-en-${group.label}`} label={`英文・${group.label}`}>
                {group.voices.map((voice) => (
                  <option key={voice.name} value={voice.name}>
                    {formatVoiceOptionLabel(voice)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <p className="field-hint">
            於含對話特徵的文章中，引號對白句自動切換為此聲線（依所選聲線計入對應等級額度）；未選取時維持單一主聲線並僅套用對白韻律。
          </p>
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
            開啟時：匯入會自動辨識文件類別並套用專屬規則，且進入編輯模式時會自動執行一次 AI 智慧整理。關閉後僅套用通用規則，不會呼叫 AI。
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
          <label className="switch-row" htmlFor="save-source-toggle">
            <span className="field-label">本機保存原始檔</span>
            <input
              id="save-source-toggle"
              type="checkbox"
              checked={settings.saveSourceLocally}
              onChange={(e) => onChange({ ...settings, saveSourceLocally: e.target.checked })}
            />
          </label>
          <p className="field-hint">
            僅存於此瀏覽器 IndexedDB，供未來切換分類或新版解析管線完整重跑，不會上傳至伺服器。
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
          <h3 className="settings-heading" style={{ margin: 0 }}>朗讀文字處理</h3>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!hasModifiedTextOptions}
            onClick={() => resetOptionGroup(textProcessingOptions.map((o) => o.id))}
          >
            恢復預設
          </button>
        </div>
        {textProcessingOptions.map((opt) => {
          const checked = Boolean(getReadingOption(settings, opt.id));
          const isModified = checked !== Boolean(getDefaultReadingOptionValue(opt.id));
          const inputId = `setting-opt-${opt.id.replace(/\./g, '-')}`;
          return (
            <div className="field" key={opt.id}>
              <label className="switch-row" htmlFor={inputId}>
                <span className="field-label settings-opt-label">
                  {opt.label}
                  {isModified && <span className="badge badge-modified">已自訂</span>}
                </span>
                <input
                  id={inputId}
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => updateReadingOption(opt.id, e.target.checked)}
                />
              </label>
              {opt.hint && <p className="field-hint">{opt.hint}</p>}
            </div>
          );
        })}
      </section>

      <section className="settings-section">
        <div className="switch-row">
          <h3 className="settings-heading" style={{ margin: 0 }}>進階：各角色朗讀</h3>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!hasModifiedRoleOptions}
            onClick={() => resetOptionGroup(roleReadingOptions.map((o) => o.id))}
          >
            恢復預設
          </button>
        </div>
        <p className="field-hint" style={{ marginBottom: 10 }}>
          於「完整」朗讀範圍下套用；切換為「精讀」或「速覽」時會依該範圍略過附屬角色。
        </p>
        {roleReadingOptions.map((opt) => {
          const choices = opt.choices ?? [];
          const currentVal = String(getReadingOption(settings, opt.id) ?? opt.default);
          const selectVal = choices.some((c) => c.value === currentVal)
            ? currentVal
            : String(opt.default);
          const isModified = selectVal !== String(getDefaultReadingOptionValue(opt.id));
          const selectId = `setting-opt-${opt.id.replace(/\./g, '-')}`;
          return (
            <div className="field" key={opt.id}>
              <label htmlFor={selectId} className="field-label settings-opt-label">
                {opt.label}
                {isModified && <span className="badge badge-modified">已自訂</span>}
              </label>
              <select
                id={selectId}
                className="select"
                value={selectVal}
                onChange={(e) => updateReadingOption(opt.id, e.target.value)}
              >
                {choices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </div>
          );
        })}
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

      <section className="settings-section">
        <h3 className="settings-heading">本機保留原始檔</h3>
        <div className="switch-row">
          <span className="field-hint">
            已保存 {sourcesUsage.count} 份（{formatBytes(sourcesUsage.bytes)}）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={sourcesUsage.count === 0}
            onClick={onClearSources}
          >
            刪除全部原始檔（保留文字）
          </button>
        </div>
      </section>
      <section className="settings-section">
        <div className="switch-row">
          <h3 className="settings-heading" style={{ margin: 0 }}>範本指紋管理</h3>
          <button
            type="button"
            className="btn btn-sm"
            disabled={templates.length === 0}
            onClick={onClearTemplates}
          >
            全部清空
          </button>
        </div>
        {templates.length === 0 ? (
          <p className="field-hint">
            尚未建立範本。同一版面連續兩次匯入且未手動改判分類時，系統會自動建立範本以略過重複 AI 分類。
          </p>
        ) : (
          <ul className="template-list">
            {templates.map((tpl) => {
              const statusLabel = tpl.lastModifiedByUser
                ? '已停用'
                : tpl.confirmed
                  ? '已生效'
                  : `觀察中 (${tpl.hitCount}/2)`;
              return (
                <li key={tpl.id} className="template-item">
                  <div className="template-item-info">
                    <strong className="template-item-name">{tpl.name}</strong>
                    <div className="badge-row">
                      <span className="badge">{tpl.sourceKind === 'pdf' ? 'PDF' : '網頁'}</span>
                      <span className="badge">{DOC_CATEGORY_LABELS[tpl.category]}</span>
                      <span className={`badge${tpl.confirmed ? ' badge-accent' : ''}`}>
                        {statusLabel}
                      </span>
                      <span className="badge">命中 {tpl.hitCount} 次</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onDeleteTemplate(tpl.id)}
                  >
                    刪除
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section className="settings-section">
        <div className="switch-row">
          <h3 className="settings-heading" style={{ margin: 0 }}>發音詞典管理</h3>
          <button
            type="button"
            className="btn btn-sm"
            disabled={lexicon.length === 0}
            onClick={onClearLexicon}
          >
            清空自訂
          </button>
        </div>
        <form
          className="lexicon-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            const match = lexMatch.trim();
            const value = lexValue.trim();
            if (!match || !value) return;
            const id =
              typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `lex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            onSaveLexiconEntry({ id, match, action: lexAction, value, source: 'user' });
            setLexMatch('');
            setLexValue('');
          }}
        >
          <input
            type="text"
            className="input"
            placeholder="詞語（如：為人）"
            aria-label="新增詞語"
            value={lexMatch}
            onChange={(e) => setLexMatch(e.target.value)}
          />
          <select
            className="select"
            aria-label="詞條方式"
            value={lexAction}
            onChange={(e) => setLexAction(e.target.value as LexiconEntry['action'])}
          >
            <option value="replace">同音字替換</option>
            <option value="phoneme">拼音 (SSML)</option>
            <option value="sub">別名 (SSML)</option>
          </select>
          <input
            type="text"
            className="input"
            placeholder={lexAction === 'phoneme' ? '拼音（如 wei2 ren2）' : '替換文字'}
            aria-label="新增目標值"
            value={lexValue}
            onChange={(e) => setLexValue(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={!lexMatch.trim() || !lexValue.trim()}
          >
            新增
          </button>
        </form>
        {lexicon.length === 0 ? (
          <p className="field-hint" style={{ marginTop: 8 }}>
            尚未新增自訂詞條。可於此或「朗讀稿」模式每句旁點選「修正發音」新增。
          </p>
        ) : (
          <ul className="template-list">
            {lexicon.map((entry) => (
              <li key={entry.id} className="template-item">
                <div className="template-item-info">
                  <strong className="template-item-name">
                    {entry.match} → {entry.value}
                  </strong>
                  <div className="badge-row">
                    <span className="badge">
                      {entry.action === 'phoneme'
                        ? '拼音'
                        : entry.action === 'sub'
                          ? '別名'
                          : '替換'}
                    </span>
                    <span className="badge badge-accent">自訂</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onDeleteLexiconEntry(entry.id)}
                >
                  刪除
                </button>
              </li>
            ))}
          </ul>
        )}
        <details className="lexicon-builtin">
          <summary className="field-hint">
            內建詞典（{BUILTIN_LEXICON.length} 筆，由聽測校準）
          </summary>
          <ul className="template-list">
            {BUILTIN_LEXICON.map((entry) => (
              <li key={entry.id} className="template-item">
                <div className="template-item-info">
                  <strong className="template-item-name">
                    {entry.match} → {entry.value}
                  </strong>
                  <div className="badge-row">
                    <span className="badge">內建</span>
                    {entry.note && <span className="badge">{entry.note}</span>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      </section>
    </Dialog>
  );
}
