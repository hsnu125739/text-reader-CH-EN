/**
 * Reader 組件群型別（S5）：模式判別聯合＋props 分組（架構書 §8.2）。
 * ReaderView 本體只做模式組裝；子組件各自收到所需分組，不再逐項傳 37 props。
 */
import type {
  BlockOverride,
  DocCategory,
  DocumentRecord,
  QuotaStatus,
} from '@reader/shared';
import type { PersistedBlock } from '../../domain/types';
import type { BlockEditOp } from '../../app/edit-document';
import type { PlayerState, SleepTimerMode } from '../../core/player';
import type { ReaderSettingsSlice } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';

/** 三種模式判別聯合：模式間耦合由條件判斷改為結構隔離 */
export type ReaderModeState =
  | { kind: 'read' }
  | { kind: 'edit' }
  | { kind: 'script' };

export interface ReaderPlaybackProps {
  state: PlayerState;
  onPlaySentence: (sentenceIndex: number) => void;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onRateChange: (rate: number) => void;
  onSleepTimerChange: (mode: SleepTimerMode) => void;
  onDismissError: () => void;
}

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

export interface ReaderEditingProps {
  /** docId 守衛：debounce flush 可能在文件切換後抵達，App 以 docId 丟棄過期 commit */
  onUpdateBlocks: (docId: string, blocks: PersistedBlock[], overrides?: BlockOverride[]) => void;
  /** S8 區塊新增/刪除/拆分意圖（edit-document 用例執行，docId 守衛同上） */
  onBlockEdit: (docId: string, op: BlockEditOp) => void;
  onApplyGlyphMap: (glyphMap: Record<string, string>) => void;
  onDismissPuaBanner: (dismissedKey: string) => void;
  onChangeCategory: (category: DocCategory) => void;
  onChangeReadingOption: (id: string, value: boolean | string) => void;
  onSaveLexiconEntry: (entry: LexiconEntry) => void;
}

export interface ReaderViewProps {
  doc: DocumentRecord;
  /** settings 切片（S5）：只含閱讀／朗讀所需欄位，identity 由 App 穩定 */
  settings: ReaderSettingsSlice;
  userLexicon: readonly LexiconEntry[];
  quota: QuotaStatus | null;
  playback: ReaderPlaybackProps;
  ai: ReaderAiProps;
  segments: ReaderSegmentsProps;
  editing: ReaderEditingProps;
  onBack: () => void;
  onOpenSettings: () => void;
}

/** PUA banner 彙總（ReaderView 計算，PuaBanner 純呈現） */
export interface PuaSummary {
  total: number;
  unmappedTotal: number;
  mapped: number;
  autoApplied: number;
  unmapped: number;
  suggested: number;
  unmappedKey: string;
  appliedKey: string;
}
