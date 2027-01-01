import {
  playerErrorMessage,
  playerIsLoading,
  playerIsPlaying,
  type PlayerState,
  type SleepTimerMode,
} from '../core/player';
import { IconClose, IconNext, IconPause, IconPlay, IconPrev } from './icons';

const RATES = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

interface MiniPlayerProps {
  state: PlayerState;
  totalSentences: number;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onRateChange: (rate: number) => void;
  onSleepTimerChange: (mode: SleepTimerMode) => void;
  onDismissError: () => void;
}

function formatSleepLabel(mode: SleepTimerMode, remainingSec: number | null): string {
  if (mode === 'off') return '定時';
  if (mode === 'chapter') return '本章';
  if (remainingSec === null) return `${mode}分`;
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function MiniPlayer({
  state,
  totalSentences,
  onTogglePlay,
  onPrev,
  onNext,
  onRateChange,
  onSleepTimerChange,
  onDismissError,
}: MiniPlayerProps) {
  const hasSentences = totalSentences > 0;
  const isPlaying = playerIsPlaying(state);
  const isLoading = playerIsLoading(state);
  const errorMessage = playerErrorMessage(state);
  const posText = hasSentences ? `${state.currentIndex + 1} / ${totalSentences} 句` : '無可朗讀句子';

  return (
    <section className="mini-player" aria-label="朗讀播放器">
      <div className="mini-player-inner">
        {errorMessage && (
          <div className="mini-player-error" role="alert">
            <span>{errorMessage}</span>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              onClick={onDismissError}
              aria-label="關閉錯誤訊息"
            >
              <IconClose width={16} height={16} />
            </button>
          </div>
        )}

        <div className="mini-player-row">
          <div className="mini-player-meta">
            <label htmlFor="rate-select" className="sr-only">播放倍速</label>
            <select
              id="rate-select"
              className="mini-player-select"
              value={String(state.playbackRate)}
              onChange={(e) => onRateChange(Number(e.target.value))}
            >
              {RATES.map((r) => (
                <option key={r} value={String(r)}>
                  {r.toFixed(r % 1 === 0 ? 1 : 2).replace(/\.00$/, '.0')}x
                </option>
              ))}
            </select>
          </div>

          <div className="mini-player-controls">
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={onPrev}
              disabled={!hasSentences || state.currentIndex <= 0}
              aria-label="上一句"
            >
              <IconPrev />
            </button>

            <button
              type="button"
              className="btn btn-primary mini-player-play"
              onClick={onTogglePlay}
              disabled={!hasSentences}
              aria-label={isPlaying ? '暫停' : '播放'}
            >
              {isLoading ? (
                <span className="spinner" aria-label="載入中" />
              ) : isPlaying ? (
                <IconPause width={22} height={22} />
              ) : (
                <IconPlay width={22} height={22} />
              )}
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={onNext}
              disabled={!hasSentences || state.currentIndex >= totalSentences - 1}
              aria-label="下一句"
            >
              <IconNext />
            </button>
          </div>

          <div className="mini-player-meta">
            <label htmlFor="sleep-select" className="sr-only">睡眠定時器</label>
            <select
              id="sleep-select"
              className="mini-player-select"
              value={state.sleepTimer}
              onChange={(e) => onSleepTimerChange(e.target.value as SleepTimerMode)}
            >
              <option value="off">定時：關</option>
              <option value="15">15 分鐘</option>
              <option value="30">30 分鐘</option>
              <option value="45">45 分鐘</option>
              <option value="60">60 分鐘</option>
              <option value="chapter">本章結束</option>
            </select>
          </div>
        </div>

        <div className="mini-player-status">
          <span>{isLoading ? '語音合成中…' : posText}</span>
          <span>
            {state.sleepTimer !== 'off'
              ? `睡眠：${formatSleepLabel(state.sleepTimer, state.sleepRemainingSec)}`
              : posText !== '無可朗讀句子' && isLoading
                ? posText
                : ''}
          </span>
        </div>
      </div>
    </section>
  );
}
