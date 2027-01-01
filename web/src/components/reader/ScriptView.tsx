/**
 * 朗讀稿模式（S5 自 ReaderView 拆出）：補渲染視窗與 read/edit 一致（架構書 §8.2），
 * ScriptItem memo 化，播放換句／修正發音打字不重渲染全稿。
 * 差異標記改真 button 語意（a11y P29，原 span role=button）。
 */
import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  SPAN_TYPE_LABELS,
  type DocumentScript,
  type SpanEdit,
  type SpokenSentence,
} from '../../core/speech';
import type { LexiconEntry } from '../../types/storage';
import { IconDownload } from '../icons';
import { readerRenderStats } from './render-stats';

const SCRIPT_WINDOW_THRESHOLD = 120;
const SCRIPT_WINDOW_HALF = 50;
const SCRIPT_WINDOW_STEP = 60;

export interface ScriptEditSelection {
  sentenceId: string;
  key: string;
}

export interface ScriptFixDraft {
  match: string;
  action: LexiconEntry['action'];
  value: string;
}

export function editSelectionKey(edit: SpanEdit): string {
  return `${edit.start}:${edit.end}:${edit.spanType}`;
}

function downloadPlainText(title: string, text: string): void {
  const safeName = title.replace(/[\\/:*?"<>|]/g, '_').trim() || 'document';
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}-朗讀稿.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

interface ScriptItemProps {
  item: SpokenSentence;
  index: number;
  isActive: boolean;
  /** 此句被選取的差異 key；未選取為 null（memo 隔離） */
  selectedKey: string | null;
  onSelectEdit: (sentenceId: string, key: string | null) => void;
  onPlaySentence: (index: number) => void;
  /** 修正發音表單草稿；未開啟為 null（僅開啟句收到新物件） */
  fixDraft: ScriptFixDraft | null;
  onToggleFix: (sentenceId: string) => void;
  onFixChange: (patch: Partial<ScriptFixDraft>) => void;
  onFixSubmit: () => void;
  onFixCancel: () => void;
}

const ScriptItem = memo(function ScriptItem({
  item: s,
  index: idx,
  isActive,
  selectedKey,
  onSelectEdit,
  onPlaySentence,
  fixDraft,
  onToggleFix,
  onFixChange,
  onFixSubmit,
  onFixCancel,
}: ScriptItemProps) {
  readerRenderStats.scriptItemRenders++;
  const isEmptySpoken = s.spoken.length === 0;
  const activeNote = selectedKey
    ? (s.edits.find((e) => editSelectionKey(e) === selectedKey) ?? null)
    : null;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  s.edits.forEach((edit, editIndex) => {
    if (edit.start > cursor) {
      nodes.push(s.display.slice(cursor, edit.start));
    }
    const reason = edit.reason ?? SPAN_TYPE_LABELS[edit.spanType];
    const key = editSelectionKey(edit);
    const isSelected = selectedKey === key;
    nodes.push(
      <button
        type="button"
        key={`${s.sentenceId}-e${editIndex}`}
        className={`script-diff${isSelected ? ' script-diff--selected' : ''}`}
        title={reason}
        aria-pressed={isSelected}
        aria-label={`${reason}：${edit.from}${edit.to ? ` 改為 ${edit.to}` : ' 已略過'}`}
        onClick={() => onSelectEdit(s.sentenceId, isSelected ? null : key)}
      >
        <del className="script-del">{edit.from}</del>
        {edit.to && <ins className="script-ins">{edit.to}</ins>}
      </button>,
    );
    cursor = edit.end;
  });
  if (cursor < s.display.length) {
    nodes.push(s.display.slice(cursor));
  }

  return (
    <li
      className={`script-item${isActive ? ' script-item--active' : ''}${isEmptySpoken ? ' script-item--skipped' : ''}`}
    >
      <div className="script-item-head">
        <button
          type="button"
          className="btn btn-ghost btn-sm script-item-idx"
          onClick={() => onPlaySentence(idx)}
          disabled={isEmptySpoken}
          title={isEmptySpoken ? '此句無可朗讀內容' : `從第 ${idx + 1} 句開始朗讀`}
        >
          #{idx + 1}
        </button>
        <div className="script-item-actions">
          <span className="script-item-meta">
            {isEmptySpoken ? '已略過' : `${s.billableChars} 字元`}
          </span>
          {!isEmptySpoken && (
            <button
              type="button"
              className={`btn btn-ghost btn-sm script-fix-trigger${fixDraft ? ' btn-active' : ''}`}
              aria-expanded={Boolean(fixDraft)}
              onClick={() => onToggleFix(s.sentenceId)}
            >
              修正發音
            </button>
          )}
        </div>
      </div>
      <div className="script-item-text">{nodes}</div>
      {activeNote && (
        <div className="script-edit-note" role="status">
          {activeNote.reason ?? SPAN_TYPE_LABELS[activeNote.spanType]}：
          「{activeNote.from}」→ {activeNote.to ? `「${activeNote.to}」` : '（略過）'}
        </div>
      )}
      {fixDraft && (
        <form
          className="script-fix-form"
          onSubmit={(e) => {
            e.preventDefault();
            onFixSubmit();
          }}
        >
          <input
            type="text"
            className="input"
            placeholder="原文詞語"
            aria-label="原文詞語"
            value={fixDraft.match}
            onChange={(e) => onFixChange({ match: e.target.value })}
          />
          <select
            className="select"
            aria-label="修正方式"
            value={fixDraft.action}
            onChange={(e) => onFixChange({ action: e.target.value as LexiconEntry['action'] })}
          >
            <option value="replace">同音字替換</option>
            <option value="phoneme">拼音 (SSML)</option>
            <option value="sub">別名 (SSML)</option>
          </select>
          <input
            type="text"
            className="input"
            placeholder={fixDraft.action === 'phoneme' ? '拼音（如 san1）' : '改讀為'}
            aria-label="目標讀音或替換文字"
            value={fixDraft.value}
            onChange={(e) => onFixChange({ value: e.target.value })}
          />
          <div className="script-fix-form-btns">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!fixDraft.match.trim() || !fixDraft.value.trim()}
            >
              儲存
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onFixCancel}>
              取消
            </button>
          </div>
        </form>
      )}
    </li>
  );
});

interface ScriptViewProps {
  docId: string;
  docTitle: string;
  script: DocumentScript;
  currentIndex: number;
  remainingChars: number | null;
  tierLabel: string;
  exceedsQuota: boolean;
  selectedEdit: ScriptEditSelection | null;
  onSelectEdit: (selection: ScriptEditSelection | null) => void;
  onPlaySentence: (index: number) => void;
  fixSentenceId: string | null;
  fixDraft: ScriptFixDraft;
  onToggleFix: (sentenceId: string) => void;
  onFixChange: (patch: Partial<ScriptFixDraft>) => void;
  onFixSubmit: () => void;
  onFixCancel: () => void;
}

export function ScriptView({
  docId,
  docTitle,
  script,
  currentIndex,
  remainingChars,
  tierLabel,
  exceedsQuota,
  selectedEdit,
  onSelectEdit,
  onPlaySentence,
  fixSentenceId,
  fixDraft,
  onToggleFix,
  onFixChange,
  onFixSubmit,
  onFixCancel,
}: ScriptViewProps) {
  const total = script.sentences.length;
  const isWindowed = total > SCRIPT_WINDOW_THRESHOLD;
  const [windowRange, setWindowRange] = useState<{ docId: string; start: number; end: number }>(
    () => ({
      docId,
      start: Math.max(0, currentIndex - SCRIPT_WINDOW_HALF),
      end: Math.min(total, currentIndex + SCRIPT_WINDOW_HALF + 20),
    }),
  );
  const start = isWindowed ? (windowRange.docId === docId ? windowRange.start : 0) : 0;
  const end = isWindowed
    ? Math.min(total, windowRange.docId === docId ? windowRange.end : SCRIPT_WINDOW_THRESHOLD)
    : total;

  // 播放進度超出視窗時自動擴展尾端，active 句恆可見
  useEffect(() => {
    if (!isWindowed || currentIndex < end) return;
    setWindowRange((prev) => ({
      docId,
      start: prev.docId === docId ? prev.start : 0,
      end: Math.min(total, currentIndex + SCRIPT_WINDOW_HALF + 20),
    }));
  }, [isWindowed, currentIndex, end, docId, total]);

  const handleSelectEdit = useCallback(
    (sentenceId: string, key: string | null) => {
      onSelectEdit(key ? { sentenceId, key } : null);
    },
    [onSelectEdit],
  );

  return (
    <section className="script-view" aria-label="朗讀稿檢視">
      <div className="script-summary">
        <div className="script-summary-stats">
          <strong>本篇預估消耗 {script.totalBillableChars.toLocaleString('zh-TW')} 字元</strong>
          <span className="field-hint">
            共 {script.sentences.length} 句
            {remainingChars !== null
              ? `・${tierLabel} 本月剩餘 ${remainingChars.toLocaleString('zh-TW')} 字元`
              : ''}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => downloadPlainText(docTitle, script.plainText)}
          disabled={!script.plainText}
        >
          <IconDownload width={15} height={15} />
          匯出朗讀稿 (.txt)
        </button>
      </div>

      {exceedsQuota && remainingChars !== null && (
        <div className="alert alert-warn" role="alert">
          本篇預估消耗（{script.totalBillableChars.toLocaleString('zh-TW')} 字元）已超過 {tierLabel} 本月剩餘安全額度（{remainingChars.toLocaleString('zh-TW')} 字元），建議先切換語音等級或僅朗讀部分段落。
        </div>
      )}

      {isWindowed && start > 0 && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ width: '100%', marginBottom: 12 }}
          onClick={() =>
            setWindowRange((prev) => ({
              docId,
              start: Math.max(0, start - SCRIPT_WINDOW_STEP),
              end: prev.docId === docId ? prev.end : end,
            }))
          }
        >
          ▲ 顯示前段（還有 {start} 句）
        </button>
      )}
      <ol className="script-list" start={start + 1}>
        {script.sentences.slice(start, end).map((s, i) => {
          const idx = start + i;
          return (
            <ScriptItem
              key={s.sentenceId}
              item={s}
              index={idx}
              isActive={idx === currentIndex}
              selectedKey={selectedEdit?.sentenceId === s.sentenceId ? selectedEdit.key : null}
              onSelectEdit={handleSelectEdit}
              onPlaySentence={onPlaySentence}
              fixDraft={fixSentenceId === s.sentenceId ? fixDraft : null}
              onToggleFix={onToggleFix}
              onFixChange={onFixChange}
              onFixSubmit={onFixSubmit}
              onFixCancel={onFixCancel}
            />
          );
        })}
      </ol>
      {isWindowed && end < total && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ width: '100%', marginTop: 12 }}
          onClick={() =>
            setWindowRange((prev) => ({
              docId,
              start: prev.docId === docId ? prev.start : start,
              end: Math.min(total, end + SCRIPT_WINDOW_STEP),
            }))
          }
        >
          ▼ 顯示後段（還有 {total - end} 句）
        </button>
      )}
    </section>
  );
}
