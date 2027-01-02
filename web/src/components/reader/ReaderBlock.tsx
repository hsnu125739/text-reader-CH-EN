/**
 * 閱讀模式單一區塊（S5 自 ReaderView 拆出，memo 化）：
 * 播放換句時僅舊句／新句所在區塊重渲染（activeSentencePos 僅該兩區塊變化），
 * 成本不隨文件長度線性放大。句子為 button 語意，可鍵盤操作（a11y P29）。
 */
import { memo, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { PersistedBlock } from '../../domain/types';
import type { SentenceItem } from '@reader/shared';
import { getDisplayHeadingLevel } from '../../core/speech';
import type { SearchHighlightSpan, SearchHighlightsByBlock } from '../../app/document-search';
import { readerRenderStats } from './render-stats';

function isHiddenEmptyHeading(block: PersistedBlock): boolean {
  return (
    (block.role === 'heading' || block.role === 'numbered') &&
    !/[\p{L}\p{N}\uE000-\uF8FF]/u.test(block.text)
  );
}

export type ReadBlockItem =
  | { kind: 'block'; block: PersistedBlock; skipped: boolean }
  | { kind: 'skipped-group'; key: string; blocks: readonly PersistedBlock[] };

/**
 * 純呈現層分組：閱讀模式將連續 ≥2 個已跳過區塊摺疊為單一群組，
 * 單一已跳過區塊維持原單行 chip，不更動文件區塊、朗讀佇列或編輯模式。
 */
export function groupReadItems(
  blocks: readonly PersistedBlock[],
  isSkippedDisplay: (block: PersistedBlock) => boolean,
): ReadBlockItem[] {
  const items: ReadBlockItem[] = [];
  let skippedRun: PersistedBlock[] = [];
  const flushSkipped = () => {
    if (skippedRun.length === 0) return;
    if (skippedRun.length === 1) {
      items.push({ kind: 'block', block: skippedRun[0], skipped: true });
    } else {
      items.push({ kind: 'skipped-group', key: skippedRun[0].id, blocks: skippedRun });
    }
    skippedRun = [];
  };
  for (const block of blocks) {
    if (isHiddenEmptyHeading(block)) continue;
    if (isSkippedDisplay(block)) {
      skippedRun.push(block);
    } else {
      flushSkipped();
      items.push({ kind: 'block', block, skipped: false });
    }
  }
  flushSkipped();
  return items;
}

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
  onToggleSkipped: (blockIds: readonly string[], currentlyExpanded: boolean) => void;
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
  if (isHiddenEmptyHeading(block)) {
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
            onClick={() => onToggleSkipped([block.id], expanded)}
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

interface SkippedBlockGroupProps {
  blocks: readonly PersistedBlock[];
  expanded: boolean;
  onToggleGroup: (blockIds: readonly string[], currentlyExpanded: boolean) => void;
  searchHighlights: SearchHighlightsByBlock | null;
  registerBlockRef: (blockId: string, el: HTMLElement | null) => void;
}

const SkippedBlockGroup = memo(function SkippedBlockGroup({
  blocks,
  expanded,
  onToggleGroup,
  searchHighlights,
  registerBlockRef,
}: SkippedBlockGroupProps) {
  const panelId = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const blockIds = useMemo(() => blocks.map((b) => b.id), [blocks]);
  const preview = useMemo(
    () => blocks.find((b) => b.text.trim().length > 0)?.text.trim() ?? '',
    [blocks],
  );

  // 摺疊時各區塊 ID 對映到群組外框、展開時對映各自條目，確保搜尋跳轉與模式切換錨點對齊
  useLayoutEffect(() => {
    const fallbackEl = groupRef.current;
    if (!fallbackEl) return;
    for (const block of blocks) {
      registerBlockRef(
        block.id,
        expanded ? (itemRefs.current.get(block.id) ?? fallbackEl) : fallbackEl,
      );
    }
    return () => {
      for (const block of blocks) registerBlockRef(block.id, null);
    };
  }, [expanded, blocks, registerBlockRef]);

  return (
    <div ref={groupRef} className="reader-block skipped-group">
      <button
        type="button"
        className="skipped-chip skipped-group-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => onToggleGroup(blockIds, expanded)}
      >
        <span className="skipped-group-chevron" aria-hidden="true" />
        <span className="skipped-group-label">
          <span className="skipped-group-count">已跳過 {blocks.length} 段</span>
          {preview && <span className="skipped-group-preview">{preview}</span>}
        </span>
        <span className="skipped-group-action">{expanded ? '收合' : '展開'}</span>
      </button>
      {expanded && (
        <div id={panelId} className="skipped-group-list">
          {blocks.map((block) => (
            <div
              key={block.id}
              ref={(el) => {
                if (el) itemRefs.current.set(block.id, el);
                else itemRefs.current.delete(block.id);
              }}
              className="skipped-full skipped-group-item"
            >
              {renderSearchHighlighted(block.text, searchHighlights?.get(block.id)?.get(-1))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export interface ReaderBlockListProps {
  docId: string;
  blocks: readonly PersistedBlock[];
  sentencesByBlock: ReadonlyMap<string, readonly ReaderBlockSentence[]>;
  currentBlockId: string | null;
  activeSentencePos: number;
  isSkippedDisplay: (block: PersistedBlock) => boolean;
  expandedSkipped: ReadonlySet<string>;
  onToggleSkipped: (blockIds: readonly string[], currentlyExpanded: boolean) => void;
  onPlaySentence: (pos: number) => void;
  searchHighlights: SearchHighlightsByBlock | null;
  registerBlockRef: (blockId: string, el: HTMLElement | null) => void;
  registerSentenceRef: (pos: number, el: HTMLElement | null) => void;
}

export function ReaderBlockList({
  docId,
  blocks,
  sentencesByBlock,
  currentBlockId,
  activeSentencePos,
  isSkippedDisplay,
  expandedSkipped,
  onToggleSkipped,
  onPlaySentence,
  searchHighlights,
  registerBlockRef,
  registerSentenceRef,
}: ReaderBlockListProps) {
  const items = useMemo(
    () => groupReadItems(blocks, isSkippedDisplay),
    [blocks, isSkippedDisplay],
  );
  return (
    <>
      {items.map((item) =>
        item.kind === 'skipped-group' ? (
          <SkippedBlockGroup
            key={`${docId}:skip-group:${item.key}`}
            blocks={item.blocks}
            expanded={item.blocks.some((b) => expandedSkipped.has(b.id))}
            onToggleGroup={onToggleSkipped}
            searchHighlights={searchHighlights}
            registerBlockRef={registerBlockRef}
          />
        ) : (
          <ReaderBlock
            key={`${docId}:${item.block.id}`}
            block={item.block}
            sentences={sentencesByBlock.get(item.block.id)}
            activeSentencePos={item.block.id === currentBlockId ? activeSentencePos : -1}
            skipped={item.skipped}
            expanded={expandedSkipped.has(item.block.id)}
            onToggleSkipped={onToggleSkipped}
            onPlaySentence={onPlaySentence}
            searchSpans={searchHighlights?.get(item.block.id)}
            registerBlockRef={registerBlockRef}
            registerSentenceRef={registerSentenceRef}
          />
        ),
      )}
    </>
  );
}
