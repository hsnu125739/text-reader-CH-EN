/**
 * Reader 子組件呈現型別（S5 分組，A3 收斂）：session 狀態與意圖
 * 住 app/session，ReaderView 將 snapshot＋intents 轉成工具列／
 * footer 所需的呈現分組；子組件仍只收到所需分組、純呈現。
 */
export type { PuaSummary, ReaderModeState } from '../../app/session';

export interface ReaderAiProps {
  enabled: boolean;
  busy: boolean;
  notice: { type: 'info' | 'error'; message: string } | null;
  onDismissNotice: () => void;
  onClean: (options: {
    trigger: 'on-open' | 'near-playback' | 'manual';
    fromBlockIndex?: number;
  }) => boolean;
  onRestoreRules: () => void;
  onRestorePreviousSnapshot: () => void;
  onDismissUnmatchedOverrides: () => void;
  puaBusy: boolean;
  puaError: string | null;
}

export interface ReaderSegmentsProps {
  busy: boolean;
  missingSource: boolean;
  error: string | null;
  saveSourceLocally: boolean;
  onLoadNext: () => boolean;
  onReuploadSource: (file: File) => void;
  onDismissError: () => void;
}
