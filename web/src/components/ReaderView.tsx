import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DOC_CATEGORIES,
  DOC_CATEGORY_LABELS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type SentenceItem,
  type TextBlock,
} from '@reader/shared';
import type { PlayerState, SleepTimerMode } from '../core/player';
import { docHasCategory, getDistinctDocCategories } from '../core/rule-registry';
import { IconBack, IconEdit, IconList, IconSettings, IconSparkle } from './icons';
import { MiniPlayer } from './MiniPlayer';
import { TocDrawer } from './TocDrawer';

function formatPageRanges(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i];
    let end = start;
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) {
      i++;
      end = sorted[i];
    }
    ranges.push(start === end ? `${start}` : `${start}–${end}`);
    i++;
  }
  return ranges.join('、');
}

const TOC_WIDE_QUERY = '(min-width: 1120px)';

const ROLE_OPTIONS: Array<{ value: BlockRole; label: string }> = [
  { value: 'h1', label: '主標題 H1' },
  { value: 'h2', label: '副標題 H2' },
  { value: 'h3', label: '小標題 H3' },
  { value: 'body', label: '正文' },
  { value: 'quote', label: '引言' },
  { value: 'noise', label: '雜訊／略過' },
];

interface ReaderViewProps {
  doc: DocumentRecord;
  playerState: PlayerState;
  aiAssistEnabled: boolean;
  skipBibleCitations: boolean;
  onToggleSkipBibleCitations: (next: boolean) => void;
  aiBusy: boolean;
  aiNotice: { type: 'info' | 'error'; message: string } | null;
  onDismissAiNotice: () => void;
  onBack: () => void;
  onOpenSettings: () => void;
  onAiClean: () => void;
  onRestoreRules: () => void;
  onUpdateBlocks: (blocks: TextBlock[]) => void;
  onChangeCategory: (category: DocCategory) => void;
  onPlaySentence: (sentenceIndex: number) => void;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onRateChange: (rate: number) => void;
  onSleepTimerChange: (mode: SleepTimerMode) => void;
  onDismissPlayerError: () => void;
}

export function ReaderView({
  doc,
  playerState,
  aiAssistEnabled,
  skipBibleCitations,
  onToggleSkipBibleCitations,
  aiBusy,
  aiNotice,
  onDismissAiNotice,
  onBack,
  onOpenSettings,
  onAiClean,
  onRestoreRules,
  onUpdateBlocks,
  onChangeCategory,
  onPlaySentence,
  onTogglePlay,
  onPrev,
  onNext,
  onRateChange,
  onSleepTimerChange,
  onDismissPlayerError,
}: ReaderViewProps) {
  const [isWide, setIsWide] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(TOC_WIDE_QUERY).matches : false,
  );
  const [tocOpen, setTocOpen] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [expandedSkipped, setExpandedSkipped] = useState<Set<string>>(() => new Set());
  const [autoFollow, setAutoFollow] = useState(true);

  const tocId = useId();
  const tocBtnRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const prevWideRef = useRef(isWide);

  const sentenceRefs = useRef(new Map<number, HTMLSpanElement>());
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const programmaticScrollUntil = useRef(0);
  const pendingAnchorRef = useRef<{ blockId: string; offsetTop: number } | null>(null);
  const skipAutoFollowOnceRef = useRef(false);

  useEffect(() => {
    const mq = window.matchMedia(TOC_WIDE_QUERY);
    const onChange = (e: MediaQueryListEvent) => {
      const nextWide = e.matches;
      setIsWide(nextWide);
      // 視窗由寬縮窄時自動收合，避免突然彈出遮罩抽屜
      if (prevWideRef.current && !nextWide) {
        setTocOpen(false);
      }
      prevWideRef.current = nextWide;
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const handleTocClose = useCallback(() => {
    setTocOpen(false);
  }, []);

  const inertTargets = useMemo(() => [headerRef, mainRef, playerRef], []);

  const sentencesByBlock = useMemo(() => {
    const map = new Map<string, Array<{ item: SentenceItem; pos: number }>>();
    doc.sentences.forEach((item, pos) => {
      const list = map.get(item.blockId);
      if (list) list.push({ item, pos });
      else map.set(item.blockId, [{ item, pos }]);
    });
    return map;
  }, [doc.sentences]);

  const currentSentence = doc.sentences[playerState.currentIndex] ?? null;

  function scrollToElement(el: HTMLElement | undefined): void {
    if (!el) return;
    programmaticScrollUntil.current = Date.now() + 900;
    const rect = el.getBoundingClientRect();
    const topOffset = Math.max(72, window.innerHeight * 0.25);
    const targetTop = Math.max(0, window.scrollY + rect.top - topOffset);
    window.scrollTo({ top: targetTop, behavior: 'smooth' });
  }

  // Auto-follow active sentence when playing or index changes
  useEffect(() => {
    if (!autoFollow || editMode) return;
    if (skipAutoFollowOnceRef.current) {
      skipAutoFollowOnceRef.current = false;
      return;
    }
    const el = sentenceRefs.current.get(playerState.currentIndex);
    if (el) scrollToElement(el);
  }, [playerState.currentIndex, autoFollow, editMode]);

  function findVisibleAnchorBlock(): { blockId: string; offsetTop: number } | null {
    const clampOffset = (top: number) =>
      Math.max(72, Math.min(Math.max(72, window.innerHeight - 180), top));

    if (!editMode && autoFollow && currentSentence) {
      const currentEl = blockRefs.current.get(currentSentence.blockId);
      if (currentEl) {
        const rect = currentEl.getBoundingClientRect();
        if (rect.bottom > 54 && rect.top < window.innerHeight) {
          return { blockId: currentSentence.blockId, offsetTop: clampOffset(rect.top) };
        }
      }
    }

    const threshold = Math.max(72, window.innerHeight * 0.25);
    let lastValid: { blockId: string; offsetTop: number } | null = null;
    for (const block of doc.blocks) {
      const el = blockRefs.current.get(block.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      lastValid = { blockId: block.id, offsetTop: clampOffset(rect.top) };
      if (rect.bottom >= threshold) {
        return lastValid;
      }
    }
    return lastValid;
  }

  function handleToggleEditMode() {
    pendingAnchorRef.current = findVisibleAnchorBlock();
    if (editMode) {
      skipAutoFollowOnceRef.current = true;
    }
    setEditMode((v) => !v);
  }

  // 切換閱讀／編輯模式後，於繪製前立即對齊同一區塊位置
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    if (!anchor) return;
    const el = blockRefs.current.get(anchor.blockId);
    if (!el) return;
    programmaticScrollUntil.current = Date.now() + 900;
    const targetTop = Math.max(0, window.scrollY + el.getBoundingClientRect().top - anchor.offsetTop);
    window.scrollTo({ top: targetTop, behavior: 'instant' });
    if (!editMode && autoFollow && currentSentence && anchor.blockId !== currentSentence.blockId) {
      setAutoFollow(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode]);

  // Detect manual user scroll to pause auto-follow
  useEffect(() => {
    const pauseFollow = () => {
      if (Date.now() > programmaticScrollUntil.current && autoFollow) {
        setAutoFollow(false);
      }
    };
    window.addEventListener('wheel', pauseFollow, { passive: true });
    window.addEventListener('touchmove', pauseFollow, { passive: true });
    return () => {
      window.removeEventListener('wheel', pauseFollow);
      window.removeEventListener('touchmove', pauseFollow);
    };
  }, [autoFollow]);

  function handleJumpToBlock(blockId: string) {
    const first = sentencesByBlock.get(blockId)?.[0];
    if (first) {
      setAutoFollow(true);
      onPlaySentence(first.pos);
    }
    requestAnimationFrame(() => scrollToElement(blockRefs.current.get(blockId)));
  }

  function updateBlock(blockId: string, patch: Partial<TextBlock>) {
    const nextBlocks = doc.blocks.map((b) => (b.id === blockId ? { ...b, ...patch } : b));
    onUpdateBlocks(nextBlocks);
  }

  function toggleSkippedPeek(blockId: string) {
    setExpandedSkipped((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return next;
    });
  }

  return (
    <div className="reader-shell">
      <header ref={headerRef} className="topbar topbar--reader">
        <div className="topbar-leading">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onBack}
            aria-label="返回書架"
          >
            <IconBack />
          </button>
          <span className="topbar-divider" aria-hidden="true" />
        </div>
        <div className="topbar-center">
          <button
            ref={tocBtnRef}
            type="button"
            className={`btn btn-icon${tocOpen ? ' btn-active' : ' btn-ghost'}`}
            onClick={() => setTocOpen((v) => !v)}
            aria-label="章節目錄"
            aria-expanded={tocOpen}
            aria-controls={tocId}
            title={tocOpen ? '收合章節目錄' : '開啟章節目錄'}
          >
            <IconList />
          </button>
          <h1 className="topbar-title">{doc.title}</h1>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className={`btn btn-sm${editMode ? ' btn-active' : ' btn-ghost'}`}
            onClick={handleToggleEditMode}
            aria-pressed={editMode}
            title="編輯／跳過模式"
          >
            <IconEdit width={16} height={16} />
            <span className="hide-xs">{editMode ? '完成編輯' : '編輯／跳過'}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onOpenSettings}
            aria-label="設定與額度"
          >
            <IconSettings />
          </button>
        </div>
      </header>

      <div className={`reader-workspace${isWide && tocOpen ? ' reader-workspace--toc-open' : ''}`}>
        <TocDrawer
          id={tocId}
          open={tocOpen}
          isWide={isWide}
          triggerRef={tocBtnRef}
          inertTargets={inertTargets}
          onClose={handleTocClose}
          doc={doc}
          currentBlockId={currentSentence?.blockId ?? null}
          onJumpToBlock={handleJumpToBlock}
        />

        <main ref={mainRef} className="reader-main">

      <div className="reader-toolbar-sub">
        {doc.aiCleaned ? (
          <button type="button" className="btn btn-sm" onClick={onRestoreRules}>
            還原規則判斷
          </button>
        ) : aiAssistEnabled ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={aiBusy}
            onClick={onAiClean}
          >
            <IconSparkle width={15} height={15} />
            {aiBusy ? 'AI 整理中…' : 'AI 智慧整理'}
          </button>
        ) : (
          <span className="badge">AI 整理已關閉（僅通用規則）</span>
        )}
        {(() => {
          const distinctCategories = getDistinctDocCategories(doc);
          const isMixed = distinctCategories.length > 1;
          const hasBibleOutline = docHasCategory(doc, 'bible_outline');
          return (
            <>
              {editMode ? (
                <select
                  className="select category-select"
                  aria-label="文章分類"
                  title="強制切換文章分類"
                  value={isMixed ? '__mixed__' : (doc.category ?? 'prose')}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val !== '__mixed__') onChangeCategory(val as DocCategory);
                  }}
                >
                  {isMixed && (
                    <option value="__mixed__" disabled>
                      逐頁分類（{distinctCategories.length} 類）
                    </option>
                  )}
                  {DOC_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="badge">
                  {isMixed
                    ? `逐頁分類（${distinctCategories.length} 類）`
                    : DOC_CATEGORY_LABELS[doc.category ?? 'prose']}
                </span>
              )}
              {hasBibleOutline && (
                <label
                  className="badge"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={skipBibleCitations}
                    onChange={(e) => onToggleSkipBibleCitations(e.target.checked)}
                  />
                  閱讀時略過引用經文
                </label>
              )}
            </>
          );
        })()}
        {doc.sourceFormat === 'pdf' && doc.detectedLayout !== 'horizontal' && (
          <span className="badge badge-accent">
            {doc.detectedLayout === 'vertical' ? '已還原直排順序' : '直橫混排已還原'}
          </span>
        )}
      </div>

      {doc.skippedImagePages && doc.skippedImagePages.length > 0 && (
        <div className="reader-toolbar-sub">
          <div className="alert alert-info" style={{ width: '100%', marginBottom: 0 }} role="status">
            此 PDF 有 {doc.skippedImagePages.length} 頁為純圖片（第 {formatPageRanges(doc.skippedImagePages)} 頁），因不支援 OCR 已自動略過。
          </div>
        </div>
      )}

      {aiNotice && (
        <div className="reader-toolbar-sub">
          <div
            className={`alert ${aiNotice.type === 'error' ? 'alert-error' : 'alert-info'}`}
            style={{ width: '100%', display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 0 }}
            role={aiNotice.type === 'error' ? 'alert' : 'status'}
          >
            <span>{aiNotice.message}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onDismissAiNotice}
            >
              關閉
            </button>
          </div>
        </div>
      )}

      <article className="reader-article" aria-label={doc.title}>
        {doc.blocks.map((block) => {
          const registerRef = (el: HTMLElement | null) => {
            if (el) blockRefs.current.set(block.id, el);
            else blockRefs.current.delete(block.id);
          };

          if (editMode) {
            const isCurrentBlock = block.id === currentSentence?.blockId;
            return (
              <div
                ref={registerRef}
                className={`edit-block${isCurrentBlock ? ' edit-block--current' : ''}`}
                key={block.id}
              >
                <div className="edit-block-controls">
                  <select
                    className="select"
                    aria-label="區塊角色"
                    value={block.role}
                    onChange={(e) => {
                      const role = e.target.value as BlockRole;
                      updateBlock(block.id, { role, skipped: role === 'noise' });
                    }}
                  >
                    {ROLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className={`btn btn-sm${block.skipped ? ' btn-active' : ''}`}
                    onClick={() => updateBlock(block.id, { skipped: !block.skipped })}
                  >
                    {block.skipped ? '已跳過（點此恢復）' : '跳過此段'}
                  </button>
                  {isCurrentBlock && (
                    <span className="badge badge-accent">目前朗讀處</span>
                  )}
                  {block.pageNumber !== undefined && (
                    <span className="badge">第 {block.pageNumber} 頁</span>
                  )}
                </div>
                <textarea
                  className="textarea"
                  style={{ minHeight: 72, fontSize: '0.92rem' }}
                  aria-label="編輯區塊文字"
                  value={block.text}
                  onChange={(e) => updateBlock(block.id, { text: e.target.value })}
                />
              </div>
            );
          }

          if (block.skipped || block.role === 'noise') {
            const expanded = expandedSkipped.has(block.id);
            return (
              <div ref={registerRef} className="reader-block" key={block.id}>
                <div className="skipped-chip">
                  <span className="skipped-preview">已跳過：{block.text}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => toggleSkippedPeek(block.id)}
                  >
                    {expanded ? '收合' : '檢視'}
                  </button>
                </div>
                {expanded && <div className="skipped-full">{block.text}</div>}
              </div>
            );
          }

          const items = sentencesByBlock.get(block.id) ?? [];
          const content =
            items.length > 0
              ? items.map(({ item, pos }) => {
                  const isActive = pos === playerState.currentIndex;
                  return (
                    <span
                      key={item.id}
                      ref={(el) => {
                        if (el) sentenceRefs.current.set(pos, el);
                        else sentenceRefs.current.delete(pos);
                      }}
                      className={`reader-sentence${isActive ? ' reader-sentence--active' : ''}`}
                      onClick={() => {
                        setAutoFollow(true);
                        onPlaySentence(pos);
                      }}
                    >
                      {item.text}
                    </span>
                  );
                })
              : block.text;

          if (block.role === 'h1') {
            return (
              <h1 ref={registerRef} className="reader-block reader-block--h1" key={block.id}>
                {content}
              </h1>
            );
          }
          if (block.role === 'h2') {
            return (
              <h2 ref={registerRef} className="reader-block reader-block--h2" key={block.id}>
                {content}
              </h2>
            );
          }
          if (block.role === 'h3') {
            return (
              <h3 ref={registerRef} className="reader-block reader-block--h3" key={block.id}>
                {content}
              </h3>
            );
          }
          if (block.role === 'quote') {
            return (
              <blockquote ref={registerRef} className="reader-block reader-block--quote" key={block.id}>
                {content}
              </blockquote>
            );
          }
          return (
            <p ref={registerRef} className="reader-block" key={block.id}>
              {content}
            </p>
          );
        })}
      </article>

      {currentSentence && (editMode || !autoFollow) && (
        <button
          type="button"
          className="btn btn-primary follow-fab"
          onClick={() => {
            if (editMode) {
              scrollToElement(blockRefs.current.get(currentSentence.blockId));
            } else {
              setAutoFollow(true);
              scrollToElement(sentenceRefs.current.get(playerState.currentIndex));
            }
          }}
        >
          回到目前朗讀處
        </button>
      )}
        </main>
      </div>

      <div ref={playerRef}>
        <MiniPlayer
          state={playerState}
          totalSentences={doc.sentences.length}
          onTogglePlay={onTogglePlay}
          onPrev={onPrev}
          onNext={onNext}
          onRateChange={onRateChange}
          onSleepTimerChange={onSleepTimerChange}
          onDismissError={onDismissPlayerError}
        />
      </div>
    </div>
  );
}
