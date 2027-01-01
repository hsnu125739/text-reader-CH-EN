/**
 * 語音聲線＋AI 智慧整理 sections（S5 自 SettingsDrawer 拆出，settings 切片傳遞）。
 */
import type { VoiceOption } from '../../api/client';
import type {
  AiSettingsSlice,
  PatchSettings,
  UserSettings,
  VoiceSettingsSlice,
} from '../../types/settings';
import {
  buildVoiceGroups,
  formatVoiceOptionLabel,
  type VoiceOptionGroup,
} from './voice-groups';

interface VoiceSelectProps {
  id: string;
  label: string;
  value: string;
  groups: VoiceOptionGroup[];
  emptyLabel?: string;
  hint?: string;
  onChange: (value: string) => void;
}

function VoiceSelect({ id, label, value, groups, emptyLabel, hint, onChange }: VoiceSelectProps) {
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">{label}</label>
      <select
        id={id}
        className="select"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {emptyLabel !== undefined && <option value="">{emptyLabel}</option>}
        {groups.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.voices.map((voice) => (
              <option key={voice.name} value={voice.name}>
                {formatVoiceOptionLabel(voice)}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

interface VoiceSectionProps {
  settings: VoiceSettingsSlice;
  voices: VoiceOption[];
  onPatch: PatchSettings;
}

export function VoiceSection({ settings, voices, onPatch }: VoiceSectionProps) {
  const zhGroups = buildVoiceGroups(voices, 'zh');
  const enGroups = buildVoiceGroups(voices, 'en-US');
  const zhOptions = zhGroups.flatMap((g) => g.voices.map((v) => v.name));
  const enOptions = enGroups.flatMap((g) => g.voices.map((v) => v.name));

  return (
    <section className="settings-section">
      <h3 className="settings-heading">語音聲線</h3>
      <VoiceSelect
        id="zh-voice-select"
        label="中文聲線"
        value={zhOptions.includes(settings.zhVoiceName) ? settings.zhVoiceName : zhOptions[0]}
        groups={zhGroups}
        hint="各聲線依所屬等級計入對應的每月免費額度（WaveNet 400 萬字、Chirp 3 與 Neural2 各 100 萬字）。"
        onChange={(zhVoiceName) => onPatch({ zhVoiceName })}
      />
      <VoiceSelect
        id="zh-dialogue-voice-select"
        label="中文第二聲線（對話／引文）"
        value={
          settings.zhDialogueVoiceName && zhOptions.includes(settings.zhDialogueVoiceName)
            ? settings.zhDialogueVoiceName
            : ''
        }
        groups={zhGroups}
        emptyLabel="無第二聲線"
        onChange={(zhDialogueVoiceName) => onPatch({ zhDialogueVoiceName })}
      />
      <VoiceSelect
        id="en-voice-select"
        label="英文聲線"
        value={enOptions.includes(settings.enVoiceName) ? settings.enVoiceName : enOptions[0]}
        groups={enGroups}
        onChange={(enVoiceName) => onPatch({ enVoiceName })}
      />
      <VoiceSelect
        id="en-dialogue-voice-select"
        label="英文第二聲線（對話／引文）"
        value={
          settings.enDialogueVoiceName && enOptions.includes(settings.enDialogueVoiceName)
            ? settings.enDialogueVoiceName
            : ''
        }
        groups={enGroups}
        emptyLabel="無第二聲線"
        hint="含對話特徵的文章中，中／英文引號對白句會各自切換為對應的第二聲線；未選取時維持主聲線並僅套用對白韻律。"
        onChange={(enDialogueVoiceName) => onPatch({ enDialogueVoiceName })}
      />
      <div className="field">
        <label htmlFor="mixed-mode-select" className="field-label">中英混讀模式</label>
        <select
          id="mixed-mode-select"
          className="select"
          value={settings.mixedLangMode}
          onChange={(e) =>
            onPatch({ mixedLangMode: e.target.value as UserSettings['mixedLangMode'] })
          }
        >
          <option value="auto_per_sentence">逐句自動切換聲線</option>
          <option value="document_primary">統一使用全文主語言聲線</option>
        </select>
      </div>
    </section>
  );
}

interface AiSectionProps {
  settings: AiSettingsSlice;
  onPatch: PatchSettings;
}

export function AiSection({ settings, onPatch }: AiSectionProps) {
  return (
    <section className="settings-section">
      <h3 className="settings-heading">AI 智慧整理</h3>
      <div className="field">
        <label className="switch-row" htmlFor="ai-assist-toggle">
          <span className="field-label">AI 智慧整理（Gemini Decision 2）</span>
          <input
            id="ai-assist-toggle"
            type="checkbox"
            checked={settings.aiAssistEnabled}
            onChange={(e) => onPatch({ aiAssistEnabled: e.target.checked })}
          />
        </label>
        <p className="field-hint">
          開啟時：匯入會自動辨識文件類別並套用專屬規則，且載入文章時自動執行一次 AI 智慧整理。關閉後僅套用通用規則，不會呼叫 AI。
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
            onChange={(e) => onPatch({ perPageClassify: e.target.checked })}
          />
        </label>
        <p className="field-hint">
          適用於多類別合在一起的複雜 PDF（例如簡報＋歌譜＋經文綱目）。勾選後匯入時會逐頁批次呼叫 Decision 2，並各自套用專屬規則。
        </p>
      </div>
    </section>
  );
}
