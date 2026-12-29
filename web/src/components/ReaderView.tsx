import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  DOC_CATEGORIES,
  DOC_CATEGORY_LABELS,
  type BlockOverride,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type LexiconEntry,
  type QuotaStatus,
  type SentenceItem,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import { BLOCK_FLAG_LABELS, getReviewQueueBlocks } from '../core/confidence';
import type { PlayerState, SleepTimerMode } from '../core/player';
import { assignBlockAnchors, recordUserOverride } from '../core/reanalyze';
import { isDefaultSkippedRole } from '../core/pipeline';
import { getDistinctDocCategories } from '../core/rule-registry';
import {
  getApplicableReadingOptions,
  getDocOptionContext,
  getReadingOption,
  inferVoiceTier,
  isBlockIncludedByPolicy,
  renderDocumentScript,
  resolveRolePolicy,
  SPAN_TYPE_LABELS,
  type SpanEdit,
} from '../core/speech';
import {
  IconBack,
  IconDownload,
  IconEdit,
  IconFileText,
  IconList,
  IconSettings,
  IconSparkle,
} from './icons';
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
  { value: 'verse', label: '附經文' },
  { value: 'caption', label: '圖表說明' },
  { value: 'sidenote', label: '旁註／短筆記' },
  { value: 'table', label: '表格' },
  { value: 'code', label: '程式碼／略過' },
  { value: 'footnote', label: '註腳／略過' },
  { value: 'meta', label: '中繼資訊／略過' },
  { value: 'toc', label: '目錄／略過' },
  { value: 'noise', label: '雜訊／略過' },
];

type ReaderMode = 'read' | 'edit' | 'script';

interface ScriptEditSelection {
  sentenceId: string;
  key: string;
}

function editSelectionKey(edit: SpanEdit): string {
  return `${edit.start}:${edit.end}:${edit.spanType}`;
}

function formatCategoryBadge(doc: DocumentRecord): string {
  const label = DOC_CATEGORY_LABELS[doc.category ?? 'prose'];
  const source = doc.categorySource ?? doc.analysis?.categorySource;
  const conf = doc.categoryConfidence ?? doc.analysis?.categoryConfidence;
  if (source === 'ai' && conf !== undefined) {
    return `${label} · AI ${Math.round(conf * 100)}%`;
  }
  if (source === 'ai') return `${label} · AI`;
  if (source === 'fingerprint') return `${label} · 範本沿用`;
  if (source === 'user') return `${label} · 手動`;
  return label;
}

const TIER_LABELS = {
  wavenet: 'WaveNet',
  neural2: 'Neural2',
  chirp3_hd: 'Chirp 3: HD',
} as const;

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

interface ReaderViewProps {
  doc: DocumentRecord;
  playerState: PlayerState;
  settings: UserSettings;
  userLexicon: readonly LexiconEntry[];
  onSaveLexiconEntry: (entry: LexiconEntry) => void;
  quota: QuotaStatus | null;
  aiAssistEnabled: boolean;
  onChangeReadingOption: (id: string, value: boolean | string) => void;
  aiBusy: boolean;
  aiNotice: { type: 'info' | 'error'; message: string } | null;
  onDismissAiNotice: () => void;
  onBack: () => void;
  onOpenSettings: () => void;
  onAiClean: () => void;
  onRestoreRules: () => void;
  onRestorePreviousSnapshot: () => void;
  onDismissUnmatchedOverrides: () => void;
  onUpdateBlocks: (blocks: TextBlock[], overrides?: BlockOverride[]) => void;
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
  settings,
  userLexicon,
  onSaveLexiconEntry,
  quota,
  aiAssistEnabled,
  onChangeReadingOption,
  aiBusy,
  aiNotice,
  onDismissAiNotice,
  onBack,
  onOpenSettings,
  onAiClean,
  onRestoreRules,
  onRestorePreviousSnapshot,
  onDismissUnmatchedOverrides,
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
  const [mode, setMode] = useState<ReaderMode>('read');
  const [selectedEdit, setSelectedEdit] = useState<ScriptEditSelection | null>(null);
  const [fixSentenceId, setFixSentenceId] = useState<string | null>(null);
  const [fixMatch, setFixMatch] = useState('');
  const [fixAction, setFixAction] = useState<LexiconEntry['action']>('replace');
  const [fixValue, setFixValue] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [expandedSkipped, setExpandedSkipped] = useState<Set<string>>(() => new Set());
  const [autoFollow, setAutoFollow] = useState(true);

  const editMode = mode === 'edit';
  const scriptMode = mode === 'script';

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

  const applicableOptions = useMemo(() => getApplicableReadingOptions(doc), [doc]);
  const rolePolicy = useMemo(
    () => resolveRolePolicy(settings, getDocOptionContext(doc)),
    [settings, doc],
  );

  const reviewQueue = useMemo(() => getReviewQueueBlocks(doc.blocks), [doc.blocks]);
  const safeReviewIndex = Math.min(reviewIndex, Math.max(0, reviewQueue.length - 1));
  const reviewBlock = reviewOpen ? (reviewQueue[safeReviewIndex] ?? null) : null;

  const script = useMemo(
    () => (scriptMode ? renderDocumentScript(doc, settings, userLexicon) : null),
    [scriptMode, doc, settings, userLexicon],
  );

  const activeVoice = doc.primaryLang === 'en' ? settings.enVoiceName : settings.zhVoiceName;
  const activeTier = inferVoiceTier(activeVoice, settings.defaultTier);
  const tierUsage = quota?.tiers[activeTier];
  const remainingChars = tierUsage
    ? Math.max(0, tierUsage.hardLimitChars - tierUsage.usedChars)
    : null;
  const exceedsQuota =
    script !== null && remainingChars !== null && script.totalBillableChars > remainingChars;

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
    if (!autoFollow || mode !== 'read') return;
    if (skipAutoFollowOnceRef.current) {
      skipAutoFollowOnceRef.current = false;
      return;
    }
    const el = sentenceRefs.current.get(playerState.currentIndex);
    if (el) scrollToElement(el);
  }, [playerState.currentIndex, autoFollow, mode]);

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
    if (!scriptMode) {
      pendingAnchorRef.current = findVisibleAnchorBlock();
    }
    if (editMode) {
      skipAutoFollowOnceRef.current = true;
      setMode('read');
    } else {
      setMode('edit');
    }
  }

  function handleToggleScriptMode() {
    setSelectedEdit(null);
    setMode((prev) => (prev === 'script' ? 'read' : 'script'));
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
    // 舊版文件若尚無 anchor，先於首次編輯時固定基準錨點，避免每次輸入產生不同覆寫
    const baseBlocks = doc.blocks.every((b) => b.anchor)
      ? doc.blocks
      : assignBlockAnchors(doc.blocks);
    const nextBlocks = baseBlocks.map((b) => (b.id === blockId ? { ...b, ...patch } : b));
    const overridePatch: Partial<Pick<TextBlock, 'role' | 'skipped' | 'text'>> = {};
    if (patch.role !== undefined) overridePatch.role = patch.role;
    if (patch.skipped !== undefined) overridePatch.skipped = patch.skipped;
    if (patch.text !== undefined) overridePatch.text = patch.text;
    const nextOverrides =
      Object.keys(overridePatch).length > 0
        ? recordUserOverride({ ...doc, blocks: baseBlocks }, blockId, overridePatch)
        : doc.overrides;
    onUpdateBlocks(nextBlocks, nextOverrides);
  }

  function confirmReviewBlock(block: TextBlock) {
    const baseBlocks = doc.blocks.every((b) => b.anchor)
      ? doc.blocks
      : assignBlockAnchors(doc.blocks);
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== block.id) return b;
      const next: TextBlock = { ...b, roleSource: 'user' };
      delete next.flags;
      return next;
    });
    const nextOverrides = recordUserOverride(
      { ...doc, blocks: baseBlocks },
      block.id,
      { role: block.role, skipped: block.skipped },
    );
    onUpdateBlocks(nextBlocks, nextOverrides);
  }

  function jumpToReviewBlock(idx: number) {
    const clamped = Math.min(Math.max(0, idx), Math.max(0, reviewQueue.length - 1));
    setReviewIndex(clamped);
    const target = reviewQueue[clamped];
    if (target) {
      requestAnimationFrame(() => scrollToElement(blockRefs.current.get(target.id)));
    }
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
            className={`btn btn-sm${scriptMode ? ' btn-active' : ' btn-ghost'}`}
            onClick={handleToggleScriptMode}
            aria-pressed={scriptMode}
            title="朗讀稿預覽與字元估算"
          >
            <IconFileText width={16} height={16} />
            <span className="hide-xs">朗讀稿</span>
          </button>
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
        {doc.previousSnapshot && (
          <button type="button" className="btn btn-sm" onClick={onRestorePreviousSnapshot}>
            還原上一版分析
          </button>
        )}
        {reviewQueue.length > 0 && (
          <button
            type="button"
            className={`btn btn-sm${reviewOpen ? ' btn-active' : ''}`}
            onClick={() => {
              const nextOpen = !reviewOpen;
              setReviewOpen(nextOpen);
              if (nextOpen) jumpToReviewBlock(safeReviewIndex);
            }}
          >
            待確認 {reviewQueue.length} 處
          </button>
        )}
        {(() => {
          const distinctCategories = getDistinctDocCategories(doc);
          const isMixed = distinctCategories.length > 1;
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
                    : formatCategoryBadge(doc)}
                </span>
              )}
              {applicableOptions.map((opt) =>
                opt.type === 'toggle' ? (
                  <label
                    key={opt.id}
                    className="badge"
                    title={opt.hint}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(getReadingOption(settings, opt.id))}
                      onChange={(e) => onChangeReadingOption(opt.id, e.target.checked)}
                    />
                    {opt.label}
                  </label>
                ) : (
                  <label
                    key={opt.id}
                    className="badge"
                    title={opt.hint}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <span>{opt.label}</span>
                    {(() => {
                      const choices = opt.choices ?? [];
                      const rawValue = String(getReadingOption(settings, opt.id) ?? opt.default);
                      const selectValue = choices.some((c) => c.value === rawValue)
                        ? rawValue
                        : String(opt.default);
                      return (
                        <select
                          className="select category-select"
                          aria-label={opt.label}
                          value={selectValue}
                          onChange={(e) => onChangeReadingOption(opt.id, e.target.value)}
                        >
                          {choices.map((choice) => (
                            <option key={choice.value} value={choice.value}>
                              {choice.label}
                            </option>
                          ))}
                        </select>
                      );
                    })()}
                  </label>
                ),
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

      {reviewBlock && (
        <div className="reader-toolbar-sub">
          <div className="review-bar" role="status">
            <div className="review-bar-head">
              <strong>
                待確認 {safeReviewIndex + 1} / {reviewQueue.length}
              </strong>
              <div className="review-bar-nav">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={safeReviewIndex <= 0}
                  onClick={() => jumpToReviewBlock(safeReviewIndex - 1)}
                >
                  上一項
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={safeReviewIndex >= reviewQueue.length - 1}
                  onClick={() => jumpToReviewBlock(safeReviewIndex + 1)}
                >
                  下一項
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setReviewOpen(false)}
                >
                  收合
                </button>
              </div>
            </div>
            <div className="badge-row">
              {(reviewBlock.flags ?? []).map((flag) => (
                <span key={flag} className="badge">
                  {BLOCK_FLAG_LABELS[flag] ?? flag}
                </span>
              ))}
            </div>
            <p className="review-bar-preview">{reviewBlock.text}</p>
            <div className="review-bar-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => scrollToElement(blockRefs.current.get(reviewBlock.id))}
              >
                跳至區塊
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => confirmReviewBlock(reviewBlock)}
              >
                確認沒問題
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setMode('edit');
                  requestAnimationFrame(() =>
                    scrollToElement(blockRefs.current.get(reviewBlock.id)),
                  );
                }}
              >
                進入編輯
              </button>
            </div>
          </div>
        </div>
      )}

      {doc.unmatchedOverrides && doc.unmatchedOverrides.length > 0 && (
        <div className="reader-toolbar-sub">
          <div
            className="alert alert-warn"
            style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 0 }}
            role="status"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong>重新分析後有 {doc.unmatchedOverrides.length} 筆手動文字編輯未能自動對應</strong>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onDismissUnmatchedOverrides}
              >
                清除提示
              </button>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.84rem' }}>
              {doc.unmatchedOverrides.map((item) => (
                <li key={item.anchor}>
                  <span style={{ color: 'var(--text-muted)' }}>原段開頭「{item.preview}」：</span>
                  {item.text}
                </li>
              ))}
            </ul>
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

      {scriptMode && script ? (
        <section className="script-view" aria-label="朗讀稿檢視">
          <div className="script-summary">
            <div className="script-summary-stats">
              <strong>本篇預估消耗 {script.totalBillableChars.toLocaleString('zh-TW')} 字元</strong>
              <span className="field-hint">
                共 {script.sentences.length} 句
                {remainingChars !== null
                  ? `・${TIER_LABELS[activeTier]} 本月剩餘 ${remainingChars.toLocaleString('zh-TW')} 字元`
                  : ''}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => downloadPlainText(doc.title, script.plainText)}
              disabled={!script.plainText}
            >
              <IconDownload width={15} height={15} />
              匯出朗讀稿 (.txt)
            </button>
          </div>

          {exceedsQuota && remainingChars !== null && (
            <div className="alert alert-warn" role="alert">
              本篇預估消耗（{script.totalBillableChars.toLocaleString('zh-TW')} 字元）已超過 {TIER_LABELS[activeTier]} 本月剩餘安全額度（{remainingChars.toLocaleString('zh-TW')} 字元），建議先切換語音等級或僅朗讀部分段落。
            </div>
          )}

          <ol className="script-list">
            {script.sentences.map((s, idx) => {
              const isActive = idx === playerState.currentIndex;
              const isEmptySpoken = s.spoken.length === 0;
              const activeNote =
                selectedEdit?.sentenceId === s.sentenceId
                  ? (s.edits.find((e) => editSelectionKey(e) === selectedEdit.key) ?? null)
                  : null;

              const nodes: ReactNode[] = [];
              let cursor = 0;
              s.edits.forEach((edit, editIndex) => {
                if (edit.start > cursor) {
                  nodes.push(s.display.slice(cursor, edit.start));
                }
                const reason = edit.reason ?? SPAN_TYPE_LABELS[edit.spanType];
                const key = editSelectionKey(edit);
                const isSelected =
                  selectedEdit?.sentenceId === s.sentenceId && selectedEdit.key === key;
                const handleSelect = () => {
                  setSelectedEdit(isSelected ? null : { sentenceId: s.sentenceId, key });
                };
                nodes.push(
                  <span
                    key={`${s.sentenceId}-e${editIndex}`}
                    className={`script-diff${isSelected ? ' script-diff--selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    title={reason}
                    aria-label={`${reason}：${edit.from}${edit.to ? ` 改為 ${edit.to}` : ' 已略過'}`}
                    onClick={handleSelect}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelect();
                      }
                    }}
                  >
                    <del className="script-del">{edit.from}</del>
                    {edit.to && <ins className="script-ins">{edit.to}</ins>}
                  </span>,
                );
                cursor = edit.end;
              });
              if (cursor < s.display.length) {
                nodes.push(s.display.slice(cursor));
              }

              return (
                <li
                  key={s.sentenceId}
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
                          className={`btn btn-ghost btn-sm script-fix-trigger${fixSentenceId === s.sentenceId ? ' btn-active' : ''}`}
                          onClick={() => {
                            if (fixSentenceId === s.sentenceId) {
                              setFixSentenceId(null);
                            } else {
                              setFixSentenceId(s.sentenceId);
                              setFixMatch('');
                              setFixAction('replace');
                              setFixValue('');
                            }
                          }}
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
                  {fixSentenceId === s.sentenceId && (
                    <form
                      className="script-fix-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const match = fixMatch.trim();
                        const value = fixValue.trim();
                        if (!match || !value) return;
                        const id =
                          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                            ? crypto.randomUUID()
                            : `lex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                        onSaveLexiconEntry({
                          id,
                          match,
                          action: fixAction,
                          value,
                          source: 'user',
                        });
                        setFixSentenceId(null);
                        setFixMatch('');
                        setFixValue('');
                      }}
                    >
                      <input
                        type="text"
                        className="input"
                        placeholder="原文詞語"
                        aria-label="原文詞語"
                        value={fixMatch}
                        onChange={(e) => setFixMatch(e.target.value)}
                      />
                      <select
                        className="select"
                        aria-label="修正方式"
                        value={fixAction}
                        onChange={(e) => setFixAction(e.target.value as LexiconEntry['action'])}
                      >
                        <option value="replace">同音字替換</option>
                        <option value="phoneme">拼音 (SSML)</option>
                        <option value="sub">別名 (SSML)</option>
                      </select>
                      <input
                        type="text"
                        className="input"
                        placeholder={fixAction === 'phoneme' ? '拼音（如 san1）' : '改讀為'}
                        aria-label="目標讀音或替換文字"
                        value={fixValue}
                        onChange={(e) => setFixValue(e.target.value)}
                      />
                      <div className="script-fix-form-btns">
                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={!fixMatch.trim() || !fixValue.trim()}
                        >
                          儲存
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setFixSentenceId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ) : (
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
                      updateBlock(block.id, {
                        role,
                        roleSource: 'user',
                        skipped: isDefaultSkippedRole(role),
                      });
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
                    onClick={() =>
                      updateBlock(block.id, { skipped: !block.skipped, roleSource: 'user' })
                    }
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

          const isSkippedInReader =
            block.role === 'noise' ||
            !isBlockIncludedByPolicy(block, rolePolicy) ||
            rolePolicy[block.role] === 'skip';
          if (isSkippedInReader) {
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
          if (block.role === 'verse') {
            return (
              <p ref={registerRef} className="reader-block reader-block--verse" key={block.id}>
                {content}
              </p>
            );
          }
          if (block.role === 'caption') {
            return (
              <p ref={registerRef} className="reader-block reader-block--caption" key={block.id}>
                {content}
              </p>
            );
          }
          if (block.role === 'sidenote') {
            return (
              <p ref={registerRef} className="reader-block reader-block--sidenote" key={block.id}>
                {content}
              </p>
            );
          }
          if (block.role === 'meta') {
            return (
              <p ref={registerRef} className="reader-block reader-block--meta" key={block.id}>
                {content}
              </p>
            );
          }
          return (
            <p ref={registerRef} className="reader-block" key={block.id}>
              {content}
            </p>
          );
        })}
      </article>
      )}

      {currentSentence && !scriptMode && (editMode || !autoFollow) && (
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
