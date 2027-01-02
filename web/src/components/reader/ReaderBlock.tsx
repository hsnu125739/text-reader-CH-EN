/**
 * 閱讀模式單一區塊（S5 自 ReaderView 拆出，memo 化）：
 * 播放換句時僅舊句／新句所在區塊重渲染（activeSentencePos 僅該兩區塊變化），
 * 成本不隨文件長度線性放大。句子為 button 語意，可鍵盤操作（a11y P29）。
 */
import { memo, type ReactNode } from 'react';
import type { PersistedBlock } from '../../domain/types';
import type { SentenceItem } from '@reader/shared';
import { getDisplayHeadingLevel } from '../../core/speech';
import type { SearchHighlightSpan } from '../../app/document-search';
import { readerRenderStats } from './render-stats';

/**
 * 搜尋高亮呈現（F1）：依片段切分原文加 <mark>，文字內容逐字不變
 * （原文不可改寫，高亮僅呈現）。片段已排序且不重疊（搜尋引擎保證）。
 */
export function renderSearchHighlighted(
  text: string,
  spans: readonly SearchHighlightSpan[] | undefined,
): ReactNode {
  if (!spans || spans.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, i) => {
    const start = Math.max(cursor, Math.min(span.start, text.length));
    const end = Math.max(start, Math.min(span.end, text.length));
    if (start > cursor) parts.push(text.slice(cursor, start));
    if (end > start) {
      parts.push(
        <mark
          key={`hit-${i}`}
          className={`search-mark${span.active ? ' search-mark--active' : ''}`}
        >
          {text.slice(start, end)}
        </mark>,
      );
    }
    cursor = Math.max(cursor, end);
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export interface ReaderBlockSentence {
  item: SentenceItem;
  pos: number;
}

interface ReaderBlockProps {
  block: PersistedBlock;
  sentences: readonly ReaderBlockSentence[] | undefined;
  /** 目前朗讀句在此區塊內的 pos；不在此區塊為 -1（memo 隔離關鍵） */
  activeSentencePos: number;
  skipped: boolean;
  expanded: boolean;
  onToggleSkipped: (blockId: string) => void;
  onPlaySentence: (pos: number) => void;
  /**
   * F1 搜尋高亮片段：key 為句子 pos（句內偏移），-1 為區塊原文偏移
   * （已跳過／無句子呈現用）；無搜尋或本區塊無命中時 undefined，memo 不失效。
   */
  searchSpans?: ReadonlyMap<number, readonly SearchHighlightSpan[]>;
  registerBlockRef: (blockId: string, el: HTMLElement | null) => void;
  registerSentenceRef: (pos: number, el: HTMLElement | null) => void;
}

export const ReaderBlock = memo(function ReaderBlock({
  block,
  sentences,
  activeSentencePos,
  skipped,
  expanded,
  onToggleSkipped,
  onPlaySentence,
  searchSpans,
  registerBlockRef,
  registerSentenceRef,
}: ReaderBlockProps) {
  readerRenderStats.blockRenders++;
  const ref = (el: HTMLElement | null) => registerBlockRef(block.id, el);

  // F4：空標題（舊文件或編輯後殘留）不顯示；新匯入已於清理階段移除
  if (
    (block.role === 'heading' || block.role === 'numbered') &&
    !/[\p{L}\p{N}\uE000-\uF8FF]/u.test(block.text)
  ) {
    return null;
  }

  if (skipped) {
    return (
      <div ref={ref} className="reader-block">
        <div className="skipped-chip">
          <span className="skipped-preview">已跳過：{block.text}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-expanded={expanded}
            onClick={() => onToggleSkipped(block.id)}
          >
            {expanded ? '收合' : '檢視'}
          </button>
        </div>
        {expanded && (
          <div className="skipped-full">
            {renderSearchHighlighted(block.text, searchSpans?.get(-1))}
          </div>
        )}
      </div>
    );
  }

  const content: ReactNode =
    sentences && sentences.length > 0
      ? sentences.map(({ item, pos }) => {
          const isActive = pos === activeSentencePos;
          return (
            <button
              type="button"
              key={item.id}
              ref={(el) => registerSentenceRef(pos, el)}
              className={`reader-sentence${isActive ? ' reader-sentence--active' : ''}`}
              aria-current={isActive ? 'true' : undefined}
              onClick={() => onPlaySentence(pos)}
            >
              {renderSearchHighlighted(item.text, searchSpans?.get(pos))}
            </button>
          );
        })
      : renderSearchHighlighted(block.text, searchSpans?.get(-1));

  if (block.role === 'heading' || block.role === 'numbered') {
    if (block.role === 'numbered' && block.numbering?.isBullet) {
      const bulletLevel = Math.min(Math.max(block.level ?? 1, 1), 6);
      return (
        <p ref={ref} className="reader-block reader-block--bullet" data-level={bulletLevel}>
          {content}
        </p>
      );
    }
    const displayLevel = getDisplayHeadingLevel(block);
    // a11y 標題階層：頁面 h1 為文件標題，區塊標題自 h2 起（視覺由 data-level 控制不變）
    const Tag = `h${Math.min(6, displayLevel + 1)}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
    return (
      <Tag ref={ref} className={`reader-block reader-block--${block.role}`} data-level={displayLevel}>
        {content}
      </Tag>
    );
  }
  if (block.role === 'quote') {
    return (
      <blockquote ref={ref} className="reader-block reader-block--quote">
        {content}
      </blockquote>
    );
  }
  const roleClass =
    block.role === 'verse' || block.role === 'caption' || block.role === 'sidenote' || block.role === 'meta'
      ? ` reader-block--${block.role}`
      : '';
  return (
    <p ref={ref} className={`reader-block${roleClass}`}>
      {content}
    </p>
  );
});
