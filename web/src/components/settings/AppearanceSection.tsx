/**
 * 外觀與排版 section（S5 自 SettingsDrawer 拆出）。
 * slider 以本地草稿＋debounce commit（架構書 §8.3）：拖曳不逐 tick 落盤／重渲染，
 * 靜止 300ms／放開／失焦才 patch。
 */
import { useDebouncedDraft } from '../../hooks/useDebouncedDraft';
import type { AppearanceSettingsSlice, PatchSettings } from '../../types/settings';
import { IconMoon, IconSun } from '../icons';

export const SLIDER_DEBOUNCE_MS = 300;

interface DebouncedRangeProps {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (value: number) => string;
  onCommit: (value: number) => void;
}

function DebouncedRange({ id, label, min, max, step, value, format, onCommit }: DebouncedRangeProps) {
  const { draft, setDraft, flush } = useDebouncedDraft(value, SLIDER_DEBOUNCE_MS, onCommit);
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">{label}</label>
      <div className="range-row">
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={draft}
          onChange={(e) => setDraft(Number(e.target.value))}
          onPointerUp={flush}
          onBlur={flush}
        />
        <span className="range-val">{format(draft)}</span>
      </div>
    </div>
  );
}

interface AppearanceSectionProps {
  settings: AppearanceSettingsSlice;
  onPatch: PatchSettings;
}

export function AppearanceSection({ settings, onPatch }: AppearanceSectionProps) {
  return (
    <section className="settings-section">
      <h3 className="settings-heading">外觀與排版</h3>
      <div className="field">
        <span className="field-label">佈景主題</span>
        <div className="theme-toggle-group">
          <button
            type="button"
            className={`btn${settings.theme === 'paper' ? ' btn-active' : ''}`}
            aria-pressed={settings.theme === 'paper'}
            onClick={() => onPatch({ theme: 'paper' })}
          >
            <IconSun width={18} height={18} />
            米白紙質
          </button>
          <button
            type="button"
            className={`btn${settings.theme === 'dark' ? ' btn-active' : ''}`}
            aria-pressed={settings.theme === 'dark'}
            onClick={() => onPatch({ theme: 'dark' })}
          >
            <IconMoon width={18} height={18} />
            深色夜間
          </button>
        </div>
      </div>

      <DebouncedRange
        id="font-size-slider"
        label="字體大小"
        min={14}
        max={28}
        step={1}
        value={settings.fontSizePx}
        format={(v) => `${v}px`}
        onCommit={(fontSizePx) => onPatch({ fontSizePx })}
      />
      <DebouncedRange
        id="line-height-slider"
        label="行距"
        min={1.4}
        max={2.4}
        step={0.05}
        value={settings.lineHeight}
        format={(v) => v.toFixed(2)}
        onCommit={(lineHeight) => onPatch({ lineHeight })}
      />
    </section>
  );
}
