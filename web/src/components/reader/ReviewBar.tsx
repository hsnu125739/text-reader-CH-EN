/**
 * 待確認佇列導覽列（S5 自 ReaderView 拆出）：純呈現＋意圖回呼。
 * a11y：tabs 補 tabpanel 關聯與方向鍵／Home／End 鍵盤流程（P29）。
 */
import { useId, type RefObject } from 'react';
import type { PersistedBlock } from '../../domain/types';
import { useTabListKeyboard } from '../../hooks/useTabListKeyboard';
import type {  } from '@reader/shared';
import {
  BLOCK_FLAG_LABELS,
  getFlagGroup,
  type ReviewFlagGroup,
} from '../../core/confidence';

export type ReviewTab = 'all' | ReviewFlagGroup;

interface ReviewBarProps {
  stickyRef: RefObject<HTMLDivElement | null>;
  block: PersistedBlock;
  index: number;
  queueLength: number;
  tab: ReviewTab;
  counts: { all: number; judgment: number; structure: number };
  onSelectTab: (tab: ReviewTab) => void;
  onJump: (index: number) => void;
  onClose: () => void;
  onPreviewClick: () => void;
  onConfirm: (block: PersistedBlock) => void;
}

const TABS: Array<{ value: ReviewTab; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'judgment', label: 'AI 判斷' },
  { value: 'structure', label: '結構異常' },
];

export function ReviewBar({
  stickyRef,
  block,
  index,
  queueLength,
  tab,
  counts,
  onSelectTab,
  onJump,
  onClose,
  onPreviewClick,
  onConfirm,
}: ReviewBarProps) {
  const panelId = useId();
  const showTabs = counts.judgment > 0 && counts.structure > 0;
  const { registerTab, handleKeyDown: handleTabKeyDown } = useTabListKeyboard(
    TABS.map((t) => t.value),
    tab,
    onSelectTab,
  );

  return (
    <div ref={stickyRef} className="review-bar-sticky">
      <div className="review-bar" role="region" aria-label="待確認區塊導覽">
        <div className="review-bar-head">
          <strong role="status" aria-live="polite">
            待確認 {index + 1} / {queueLength}
          </strong>
          <div className="review-bar-nav">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={index <= 0}
              onClick={() => onJump(index - 1)}
            >
              上一項
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={index >= queueLength - 1}
              onClick={() => onJump(index + 1)}
            >
              下一項
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              收合
            </button>
          </div>
        </div>
        {showTabs && (
          <div
            className="review-bar-tabs"
            role="tablist"
            aria-label="待確認篩選"
            onKeyDown={handleTabKeyDown}
          >
            {TABS.map(({ value, label }) => (
              <button
                key={value}
                ref={registerTab(value)}
                type="button"
                role="tab"
                id={`${panelId}-tab-${value}`}
                aria-selected={tab === value}
                aria-controls={panelId}
                tabIndex={tab === value ? 0 : -1}
                className={`btn btn-sm${tab === value ? ' btn-active' : ' btn-ghost'}`}
                onClick={() => onSelectTab(value)}
              >
                {label} ({counts[value]})
              </button>
            ))}
          </div>
        )}
        <div
          id={panelId}
          role={showTabs ? 'tabpanel' : undefined}
          aria-labelledby={showTabs ? `${panelId}-tab-${tab}` : undefined}
        >
          <div className="badge-row">
            {(block.flags ?? []).map((flag) => {
              const group = getFlagGroup(flag);
              return (
                <span
                  key={flag}
                  className={`badge ${group === 'judgment' ? 'badge-judgment' : 'badge-structure'}`}
                >
                  {BLOCK_FLAG_LABELS[flag] ?? flag}
                </span>
              );
            })}
          </div>
          <button
            type="button"
            className="review-bar-preview-btn"
            onClick={onPreviewClick}
            title="點擊捲動至此區塊"
          >
            <span className="review-bar-preview">{block.text}</span>
          </button>
          <div className="review-bar-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onConfirm(block)}
            >
              確認沒問題
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
