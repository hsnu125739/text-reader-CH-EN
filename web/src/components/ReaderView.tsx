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
  type QuotaStatus,
  type SentenceItem,
  type TextBlock,
} from '@reader/shared';
import {
  type UserSettings,
} from '../types/settings';
import {
  type LexiconEntry,
} from '../types/storage';
import {
  BLOCK_FLAG_LABELS,
  getBlockFlagGroup,
  getFlagGroup,
  getReviewQueueBlocks,
  type ReviewFlagGroup,
} from '../core/confidence';
import type { PlayerState, SleepTimerMode } from '../core/player';
import { assignBlockAnchors, recordUserOverride } from '../core/reanalyze';
import { describeNextAiAction, isDefaultSkippedRole } from '../domain/ai-decisions';
import { collectPuaGlyphs } from '../core/pua';
import { getDistinctDocCategories } from '../core/rule-registry';
import {
  getApplicableReadingOptions,
  getDisplayHeadingLevel,
  getDocOptionContext,
  getReadingOption,
  inferVoiceTier,
  isBlockIncludedByPolicy,
  renderDocumentScript,
  resolveRolePolicy,
  SPAN_TYPE_LABELS,
  type ReadingOption,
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
import { PuaGlyphDialog } from './PuaGlyphDialog';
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
const RENDER_WINDOW_THRESHOLD = 120;
const RENDER_WINDOW_HALF = 50;
const RENDER_WINDOW_STEP = 60;

const ROLE_OPTIONS: Array<{ value: BlockRole; label: string }> = [
  { value: 'heading', label: '標題' },
  { value: 'numbered', label: '編號' },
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

const LEVEL_OPTIONS = [1, 2, 3, 4, 5, 6] as const;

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
  saveSourceLocally: boolean;
  chunkBusy: boolean;
  missingSource: boolean;
  chunkError: string | null;
  onLoadNextChunk: () => boolean;
  onReuploadSource: (file: File) => void;
  onDismissChunkError: () => void;
  onChangeReadingOption: (id: string, value: boolean | string) => void;
  aiBusy: boolean;
  aiNotice: { type: 'info' | 'error'; message: string } | null;
  onDismissAiNotice: () => void;
  onBack: () => void;
  onOpenSettings: () => void;
  onAiClean: (options: { trigger: 'on-open' | 'near-playback' | 'manual'; fromBlockIndex?: number }) => boolean;
  onRestoreRules: () => void;
  onRestorePreviousSnapshot: () => void;
  onDismissUnmatchedOverrides: () => void;
  onUpdateBlocks: (blocks: TextBlock[], overrides?: BlockOverride[]) => void;
  onApplyGlyphMap: (glyphMap: Record<string, string>) => void;
  onDismissPuaBanner: (dismissedKey: string) => void;
  puaAiBusy: boolean;
  puaAiError: string | null;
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
  saveSourceLocally,
  chunkBusy,
  missingSource,
  chunkError,
  onLoadNextChunk,
  onReuploadSource,
  onDismissChunkError,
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
  onApplyGlyphMap,
  onDismissPuaBanner,
  puaAiBusy,
  puaAiError,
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
  const [reviewTab, setReviewTab] = useState<'all' | ReviewFlagGroup>('all');
  const [reviewIndex, setReviewIndex] = useState(0);
  const [puaOpen, setPuaOpen] = useState(false);
  const [expandedSkipped, setExpandedSkipped] = useState<Set<string>>(() => new Set());
  const [autoFollow, setAutoFollow] = useState(true);
  const [nearBottom, setNearBottom] = useState(false);
  const [renderWindow, setRenderWindow] = useState<{ docId: string; start: number; end: number }>(() => {
    const startIdx = (() => {
      const s = doc.sentences[playerState.currentIndex];
      if (!s) return 0;
      const idx = doc.blocks.findIndex((b) => b.id === s.blockId);
      return idx >= 0 ? idx : 0;
    })();
    return {
      docId: doc.id,
      start: Math.max(0, startIdx - RENDER_WINDOW_HALF),
      end: Math.min(doc.blocks.length, startIdx + RENDER_WINDOW_HALF + 20),
    };
  });

  const editMode = mode === 'edit';
  const scriptMode = mode === 'script';

  const tocId = useId();
  const tocBtnRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const reviewStickyRef = useRef<HTMLDivElement>(null);
  const reviewBarHeightRef = useRef(0);
  const autoAttemptedDocsRef = useRef(new Set<string>());
  const lastAutoBlockRef = useRef(new Map<string, number>());
  const lastAutoAiStartRef = useRef(new Map<string, number>());
  const autoChunkRequestedRef = useRef(new Set<string>());
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const reuploadInputRef = useRef<HTMLInputElement>(null);
  const prevWideRef = useRef(isWide);

  const sentenceRefs = useRef(new Map<number, HTMLSpanElement>());
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const programmaticScrollUntil = useRef(0);
  const pendingAnchorRef = useRef<{ blockId: string; offsetTop: number } | null>(null);
  const pendingScrollBlockRef = useRef<string | null>(null);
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
  const optionCategory = useMemo(() => getDocOptionContext(doc).category, [doc]);
  const commonOptions = useMemo(
    () => applicableOptions.filter((opt) => opt.placement === 'reader-common'),
    [applicableOptions],
  );
  const categoryOptions = useMemo(
    () => applicableOptions.filter((opt) => opt.placement === 'reader-category'),
    [applicableOptions],
  );
  const rolePolicy = useMemo(() => resolveRolePolicy(settings), [settings]);
  const isSkimMode = getReadingOption(settings, 'reading.preset') === 'skim';

  const reviewQueue = useMemo(() => getReviewQueueBlocks(doc.blocks), [doc.blocks]);
  const puaGlyphs = useMemo(() => collectPuaGlyphs(doc.blocks), [doc.blocks]);
  const puaSummary = useMemo(() => {
    let total = 0;
    let unmappedTotal = 0;
    let mapped = 0;
    let autoApplied = 0;
    let suggested = 0;
    const allCodes: string[] = [];
    const unmappedCodes: string[] = [];
    for (const g of puaGlyphs) {
      total += g.count;
      allCodes.push(g.codePoint);
      const mappedVal = doc.glyphMap?.[g.char]?.trim();
      const sugBest = doc.glyphSuggestions?.[g.char]?.best;
      if (mappedVal) {
        mapped++;
        if (sugBest) autoApplied++;
      } else {
        unmappedTotal += g.count;
        unmappedCodes.push(g.codePoint);
        if (sugBest) suggested++;
      }
    }
    allCodes.sort();
    unmappedCodes.sort();
    return {
      total,
      unmappedTotal,
      mapped,
      autoApplied,
      unmapped: puaGlyphs.length - mapped,
      suggested,
      unmappedKey: unmappedCodes.join(','),
      appliedKey: `applied:${allCodes.join(',')}`,
    };
  }, [puaGlyphs, doc.glyphMap, doc.glyphSuggestions]);
  const reviewIdSet = useMemo(() => new Set(reviewQueue.map((b) => b.id)), [reviewQueue]);
  const judgmentReviewQueue = useMemo(
    () => reviewQueue.filter((b) => getBlockFlagGroup(b) === 'judgment'),
    [reviewQueue],
  );
  const structureReviewQueue = useMemo(
    () => reviewQueue.filter((b) => getBlockFlagGroup(b) === 'structure'),
    [reviewQueue],
  );
  const effectiveReviewTab: 'all' | ReviewFlagGroup =
    reviewTab === 'judgment' && judgmentReviewQueue.length === 0
      ? 'all'
      : reviewTab === 'structure' && structureReviewQueue.length === 0
        ? 'all'
        : reviewTab;
  const activeReviewQueue =
    effectiveReviewTab === 'judgment'
      ? judgmentReviewQueue
      : effectiveReviewTab === 'structure'
        ? structureReviewQueue
        : reviewQueue;
  const safeReviewIndex = Math.min(reviewIndex, Math.max(0, activeReviewQueue.length - 1));
  const reviewBlock = editMode && reviewOpen ? (activeReviewQueue[safeReviewIndex] ?? null) : null;

  const currentSentence = doc.sentences[playerState.currentIndex] ?? null;
  const currentBlockIndex = useMemo(() => {
    if (!currentSentence) return 0;
    const idx = doc.blocks.findIndex((b) => b.id === currentSentence.blockId);
    return idx >= 0 ? idx : 0;
  }, [currentSentence, doc.blocks]);
  const nextAiAction = useMemo(
    () => describeNextAiAction(doc, currentBlockIndex),
    [doc, currentBlockIndex],
  );

  // 載入文章且設定開啟 AI 時，只要仍有未檢查區塊／配對／層級，延後至首幀繪製後自動觸發一次（保留手動暫停與冷卻防重試）
  useEffect(() => {
    if (!aiAssistEnabled || doc.aiAutoPaused || aiBusy || nextAiAction.mode === 'done') return;
    if (autoAttemptedDocsRef.current.has(doc.id)) return;
    const timer = window.setTimeout(() => {
      if (autoAttemptedDocsRef.current.has(doc.id)) return;
      if (onAiClean({ trigger: 'on-open', fromBlockIndex: nextAiAction.startBlockIndex })) {
        autoAttemptedDocsRef.current.add(doc.id);
        lastAutoBlockRef.current.set(doc.id, currentBlockIndex);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [aiAssistEnabled, doc.id, doc.aiAutoPaused, aiBusy, nextAiAction.mode, nextAiAction.startBlockIndex, currentBlockIndex, onAiClean]);

  // 以 ResizeObserver 同步 sticky 待確認提示框高度至 --review-bar-h，避免跳轉時區塊被遮住
  useEffect(() => {
    const mainEl = mainRef.current;
    const barEl = reviewStickyRef.current;
    if (!mainEl) return;
    if (!barEl || !reviewBlock) {
      reviewBarHeightRef.current = 0;
      mainEl.style.setProperty('--review-bar-h', '0px');
      return;
    }
    const updateHeight = () => {
      const h = Math.ceil(barEl.getBoundingClientRect().height);
      reviewBarHeightRef.current = h;
      mainEl.style.setProperty('--review-bar-h', `${h}px`);
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateHeight);
    ro.observe(barEl);
    return () => {
      ro.disconnect();
      reviewBarHeightRef.current = 0;
      mainEl.style.setProperty('--review-bar-h', '0px');
    };
  }, [reviewBlock]);

  // 目前待確認焦點切換時，確保在視窗內並以 pendingScrollBlockRef 待掛載後捲動對齊
  const activeReviewBlockId = reviewBlock?.id ?? null;
  useEffect(() => {
    if (!activeReviewBlockId) return;
    pendingScrollBlockRef.current = activeReviewBlockId;
    if (doc.blocks.length > RENDER_WINDOW_THRESHOLD) {
      const idx = doc.blocks.findIndex((b) => b.id === activeReviewBlockId);
      if (idx >= 0) {
        setRenderWindow((prev) =>
          prev.docId === doc.id && idx >= prev.start && idx < prev.end
            ? prev
            : {
                docId: doc.id,
                start: Math.max(0, idx - RENDER_WINDOW_HALF),
                end: Math.min(doc.blocks.length, idx + RENDER_WINDOW_HALF + 20),
              },
        );
      }
    }
    const el = blockRefs.current.get(activeReviewBlockId);
    if (el) {
      pendingScrollBlockRef.current = null;
      requestAnimationFrame(() => scrollToElement(el));
    }
  }, [activeReviewBlockId, doc.blocks, doc.id]);

  // 切換文件或閱讀自動跟隨且目前播放區塊超出視窗時，對齊渲染視窗（編輯模式或手動瀏覽時不搶奪視窗）
  useEffect(() => {
    if (doc.blocks.length <= RENDER_WINDOW_THRESHOLD) return;
    if (!autoFollow || mode !== 'read') return;
    setRenderWindow((prev) => {
      if (prev.docId === doc.id && currentBlockIndex >= prev.start && currentBlockIndex < prev.end) {
        return prev;
      }
      return {
        docId: doc.id,
        start: Math.max(0, currentBlockIndex - RENDER_WINDOW_HALF),
        end: Math.min(doc.blocks.length, currentBlockIndex + RENDER_WINDOW_HALF + 20),
      };
    });
  }, [doc.id, doc.blocks.length, currentBlockIndex, autoFollow, mode]);

  const isWindowed = doc.blocks.length > RENDER_WINDOW_THRESHOLD;
  const visibleStart = isWindowed
    ? Math.max(0, renderWindow.docId === doc.id ? renderWindow.start : 0)
    : 0;
  const visibleEnd = isWindowed
    ? Math.min(
        doc.blocks.length,
        renderWindow.docId === doc.id ? renderWindow.end : RENDER_WINDOW_THRESHOLD,
      )
    : doc.blocks.length;
  const visibleBlocks = useMemo(
    () => (isWindowed ? doc.blocks.slice(visibleStart, visibleEnd) : doc.blocks),
    [isWindowed, doc.blocks, visibleStart, visibleEnd],
  );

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

  const pendingChunks = useMemo(
    () => (doc.segments ?? []).filter((c) => c.parseStatus === 'pending'),
    [doc.segments],
  );
  const nextPendingChunk = pendingChunks[0] ?? null;
  const parsedChunkCount = (doc.segments?.length ?? 0) - pendingChunks.length;

  // 偵測視窗捲動靠近底部（距底部 800px 內）以驅動三層自動續載
  useEffect(() => {
    const sentinel = bottomSentinelRef.current;
    if (!sentinel || mode !== 'read' || typeof IntersectionObserver === 'undefined') {
      setNearBottom(false);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        setNearBottom(entries.some((e) => e.isIntersecting));
      },
      { rootMargin: '0px 0px 800px 0px' },
    );
    io.observe(sentinel);
    return () => {
      io.disconnect();
      setNearBottom(false);
    };
  }, [doc.id, mode]);

  // 捲動靠近底部時：1) 自動展開 DOM 渲染視窗  2) 展開到底後自動續載下一內容分段
  useEffect(() => {
    if (!nearBottom || mode !== 'read') return;
    if (isWindowed && visibleEnd < doc.blocks.length) {
      setRenderWindow((prev) => ({
        docId: doc.id,
        start: prev.docId === doc.id ? prev.start : visibleStart,
        end: Math.min(
          doc.blocks.length,
          (prev.docId === doc.id ? prev.end : visibleEnd) + RENDER_WINDOW_STEP,
        ),
      }));
      return;
    }
    if (!nextPendingChunk || chunkBusy || missingSource || chunkError) return;
    const key = `${doc.id}:${nextPendingChunk.index}`;
    if (autoChunkRequestedRef.current.has(key)) return;
    if (onLoadNextChunk()) {
      autoChunkRequestedRef.current.add(key);
    }
  }, [
    nearBottom,
    mode,
    doc.id,
    doc.blocks.length,
    isWindowed,
    visibleStart,
    visibleEnd,
    nextPendingChunk,
    chunkBusy,
    missingSource,
    chunkError,
    onLoadNextChunk,
  ]);

  // 播放進度靠近目前最後一句（剩餘 <= 15 句，且非剛開書尚未播放）時，自動預載下一個 pending Chunk
  useEffect(() => {
    if (!nextPendingChunk || chunkBusy || missingSource || chunkError) return;
    if (playerState.currentIndex === 0 && !playerState.isPlaying) return;
    const remaining = doc.sentences.length - playerState.currentIndex;
    if (remaining > 15) return;
    const key = `${doc.id}:${nextPendingChunk.index}`;
    if (autoChunkRequestedRef.current.has(key)) return;
    if (onLoadNextChunk()) {
      autoChunkRequestedRef.current.add(key);
    }
  }, [
    doc.id,
    doc.sentences.length,
    playerState.currentIndex,
    playerState.isPlaying,
    nextPendingChunk,
    chunkBusy,
    missingSource,
    chunkError,
    onLoadNextChunk,
  ]);

  // 播放進度或捲動靠近未整理區段時，自動續跑下一安全 Decision AI 視窗（去重防連鎖／防失敗重打）
  useEffect(() => {
    if (!aiAssistEnabled || doc.aiAutoPaused || aiBusy || nextAiAction.mode === 'done') {
      return;
    }
    const playbackNear =
      nextAiAction.startBlockIndex >= currentBlockIndex &&
      nextAiAction.startBlockIndex <= currentBlockIndex + 10 &&
      (() => {
        const lastBlock = lastAutoBlockRef.current.get(doc.id);
        return lastBlock === undefined || currentBlockIndex > lastBlock;
      })();
    const scrollNear =
      nearBottom &&
      mode === 'read' &&
      nextAiAction.startBlockIndex <= visibleEnd + 15 &&
      lastAutoAiStartRef.current.get(doc.id) !== nextAiAction.startBlockIndex;

    if (!playbackNear && !scrollNear) return;
    if (onAiClean({ trigger: 'near-playback', fromBlockIndex: nextAiAction.startBlockIndex })) {
      lastAutoAiStartRef.current.set(doc.id, nextAiAction.startBlockIndex);
      if (playbackNear) lastAutoBlockRef.current.set(doc.id, currentBlockIndex);
    }
  }, [
    aiAssistEnabled,
    doc.id,
    doc.aiAutoPaused,
    aiBusy,
    nextAiAction,
    currentBlockIndex,
    nearBottom,
    mode,
    visibleEnd,
    onAiClean,
  ]);

  function scrollToElement(el: HTMLElement | undefined): void {
    if (!el) return;
    programmaticScrollUntil.current = Date.now() + 900;
    const rect = el.getBoundingClientRect();
    const minTop = 72 + reviewBarHeightRef.current;
    const topOffset = Math.max(minTop, window.innerHeight * 0.25);
    const targetTop = Math.max(0, window.scrollY + rect.top - topOffset);
    window.scrollTo({ top: targetTop, behavior: 'smooth' });
  }

  // 視窗掛載完成後補執行跨視窗待捲動目標（統一處理目錄跳轉與待確認跳轉）
  useEffect(() => {
    const targetId = pendingScrollBlockRef.current;
    if (!targetId) return;
    const el = blockRefs.current.get(targetId);
    if (!el) return;
    pendingScrollBlockRef.current = null;
    requestAnimationFrame(() => scrollToElement(el));
  }, [visibleStart, visibleEnd, doc.blocks]);

  // Auto-follow active sentence when playing or index changes (includes visibleStart/End for cross-window jump)
  useEffect(() => {
    if (!autoFollow || mode !== 'read') return;
    if (skipAutoFollowOnceRef.current) {
      skipAutoFollowOnceRef.current = false;
      return;
    }
    const el = sentenceRefs.current.get(playerState.currentIndex);
    if (el) scrollToElement(el);
  }, [playerState.currentIndex, autoFollow, mode, visibleStart, visibleEnd]);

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
    for (const block of visibleBlocks) {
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
    pendingScrollBlockRef.current = blockId;
    if (isWindowed) {
      const idx = doc.blocks.findIndex((b) => b.id === blockId);
      if (idx >= 0) {
        setRenderWindow({
          docId: doc.id,
          start: Math.max(0, idx - RENDER_WINDOW_HALF),
          end: Math.min(doc.blocks.length, idx + RENDER_WINDOW_HALF + 20),
        });
      }
    }
    const first = sentencesByBlock.get(blockId)?.[0];
    if (first) {
      setAutoFollow(true);
      onPlaySentence(first.pos);
    }
    const el = blockRefs.current.get(blockId);
    if (el) {
      pendingScrollBlockRef.current = null;
      requestAnimationFrame(() => scrollToElement(el));
    }
  }

  function updateBlock(blockId: string, patch: Partial<TextBlock>) {
    // 舊版文件若尚無 anchor，先於首次編輯時固定基準錨點，避免每次輸入產生不同覆寫
    const baseBlocks = doc.blocks.every((b) => b.anchor)
      ? doc.blocks
      : assignBlockAnchors(doc.blocks);
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== blockId) return b;
      const next: TextBlock = { ...b, ...patch };
      if (patch.role !== undefined && patch.role !== 'heading' && patch.role !== 'numbered') {
        delete next.level;
        delete next.levelSource;
        delete next.levelConfidence;
        delete next.numbering;
      } else if (patch.role === 'heading') {
        delete next.numbering;
        if (next.level === undefined) next.level = 1;
      } else if (patch.role === 'numbered' && next.level === undefined) {
        next.level = 1;
      }
      return next;
    });
    const overridePatch: Partial<Pick<TextBlock, 'role' | 'level' | 'skipped' | 'text'>> = {};
    if (patch.role !== undefined) overridePatch.role = patch.role;
    if (patch.level !== undefined) overridePatch.level = patch.level;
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
    const isStructural = block.role === 'heading' || block.role === 'numbered';
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== block.id) return b;
      const next: TextBlock = { ...b, roleSource: 'user' };
      if (isStructural && next.level !== undefined) next.levelSource = 'user';
      delete next.flags;
      return next;
    });
    const nextOverrides = recordUserOverride(
      { ...doc, blocks: baseBlocks },
      block.id,
      {
        role: block.role,
        skipped: block.skipped,
        ...(isStructural && block.level !== undefined ? { level: block.level } : {}),
      },
    );
    onUpdateBlocks(nextBlocks, nextOverrides);
  }

  function jumpToReviewBlock(idx: number, queue: readonly TextBlock[] = activeReviewQueue) {
    const clamped = Math.min(Math.max(0, idx), Math.max(0, queue.length - 1));
    setReviewIndex(clamped);
    const target = queue[clamped];
    if (target && target.id === activeReviewBlockId) {
      requestAnimationFrame(() => scrollToElement(blockRefs.current.get(target.id)));
    }
  }

  function renderOptionControl(opt: ReadingOption, disabled = false, disabledReason?: string) {
    const titleText = disabled && disabledReason ? disabledReason : opt.hint;
    if (opt.type === 'toggle') {
      return (
        <label
          key={opt.id}
          className={`badge option-chip${disabled ? ' option-chip--disabled' : ''}`}
          title={titleText}
        >
          <input
            type="checkbox"
            checked={Boolean(getReadingOption(settings, opt.id))}
            disabled={disabled}
            onChange={(e) => onChangeReadingOption(opt.id, e.target.checked)}
          />
          <span>{opt.label}</span>
        </label>
      );
    }

    const choices = opt.choices ?? [];
    const isBooleanBacked = typeof opt.default === 'boolean';
    const rawValue = isBooleanBacked
      ? String(Boolean(getReadingOption(settings, opt.id, optionCategory)))
      : String(getReadingOption(settings, opt.id, optionCategory) ?? opt.default);
    const selectValue = choices.some((c) => c.value === rawValue)
      ? rawValue
      : String(opt.default);

    return (
      <label
        key={opt.id}
        className={`badge option-chip${disabled ? ' option-chip--disabled' : ''}`}
        title={titleText}
      >
        <span>{opt.label}</span>
        <select
          className="select category-select"
          aria-label={opt.label}
          value={selectValue}
          disabled={disabled}
          onChange={(e) =>
            onChangeReadingOption(
              opt.id,
              isBooleanBacked ? e.target.value === 'true' : e.target.value,
            )
          }
        >
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
    );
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

      {(() => {
        const distinctCategories = getDistinctDocCategories(doc);
        const isMixed = distinctCategories.length > 1;
        const ownerCats = Array.from(
          new Set(
            categoryOptions
              .map((o) => o.ownerCategory)
              .filter((c): c is DocCategory => Boolean(c)),
          ),
        );
        const categoryGroupLabel =
          ownerCats.length === 1
            ? `${DOC_CATEGORY_LABELS[ownerCats[0]]}專屬`
            : `${DOC_CATEGORY_LABELS[doc.category ?? 'prose']}專屬`;
        const hasDisabledVerseOptions =
          isSkimMode &&
          categoryOptions.some((o) => o.id === 'role.verse' || o.id === 'bible.skipCitations');

        if (editMode) {
          return (
            <div className="reader-toolbar-sub" role="toolbar" aria-label="編輯工具列">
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
              {doc.aiCleaned && (
                <button type="button" className="btn btn-sm" onClick={onRestoreRules}>
                  還原規則判斷
                </button>
              )}
              {aiAssistEnabled ? (
                nextAiAction.mode !== 'done' ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={aiBusy}
                    onClick={() => onAiClean({ trigger: 'manual', fromBlockIndex: nextAiAction.startBlockIndex })}
                    title={`剩餘 ${nextAiAction.remainingCount} 個待整理區塊（依 50K TPM 安全分段執行）`}
                  >
                    <IconSparkle width={15} height={15} />
                    {aiBusy ? 'AI 整理中…' : nextAiAction.label}
                  </button>
                ) : (
                  <span className="badge">本篇 AI 已整理完畢</span>
                )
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
              {aiAssistEnabled && nextAiAction.mode !== 'done' && (
                <span className="field-hint" style={{ marginLeft: 4 }}>
                  尚有 {nextAiAction.remainingCount} 處未經 AI 整理
                </span>
              )}
            </div>
          );
        }

        return (
          <div className="reader-toolbar-stack">
            <div className="reader-toolbar-sub">
              <span className="badge">
                {isMixed
                  ? `逐頁分類（${distinctCategories.length} 類）`
                  : formatCategoryBadge(doc)}
              </span>
              {commonOptions.map((opt) => renderOptionControl(opt))}
              {aiBusy && <span className="badge badge-accent">AI 整理中…</span>}
              {doc.sourceFormat === 'pdf' && doc.detectedLayout !== 'horizontal' && (
                <span className="badge badge-accent">
                  {doc.detectedLayout === 'vertical' ? '已還原直排順序' : '直橫混排已還原'}
                </span>
              )}
            </div>
            {categoryOptions.length > 0 && (
              <div className="reader-toolbar-sub reader-toolbar-sub--category">
                <fieldset className="category-option-group">
                  <legend className="category-option-legend">{categoryGroupLabel}</legend>
                  <div className="category-option-row">
                    {categoryOptions.map((opt) => {
                      const isVerseControl =
                        opt.id === 'role.verse' || opt.id === 'bible.skipCitations';
                      const disabled = isSkimMode && isVerseControl;
                      return renderOptionControl(
                        opt,
                        disabled,
                        disabled ? '速覽模式僅朗讀標題，此經文選項暫時停用' : undefined,
                      );
                    })}
                  </div>
                  {hasDisabledVerseOptions && (
                    <p className="option-disabled-note">
                      速覽模式僅朗讀標題，附經文與行內出處已停用。
                    </p>
                  )}
                </fieldset>
              </div>
            )}
          </div>
        );
      })()}

      {doc.skippedImagePages && doc.skippedImagePages.length > 0 && (
        <div className="reader-toolbar-sub">
          <div className="alert alert-info" style={{ width: '100%', marginBottom: 0 }} role="status">
            此 PDF 有 {doc.skippedImagePages.length} 頁為純圖片（第 {formatPageRanges(doc.skippedImagePages)} 頁），因不支援 OCR 已自動略過。
          </div>
        </div>
      )}

      {doc.largeImagePages && doc.largeImagePages.length > 0 && (
        <div className="reader-toolbar-sub">
          <div className="alert alert-info" style={{ width: '100%', marginBottom: 0 }} role="status">
            此 PDF 第 {formatPageRanges(doc.largeImagePages)} 頁含有大面積圖片（如簡譜或掃描區塊），因不支援 OCR，圖片內的文字未被讀取。
          </div>
        </div>
      )}

      {puaGlyphs.length > 0 &&
        (puaSummary.unmapped === 0
          ? doc.puaBannerDismissedKey !== puaSummary.appliedKey
          : doc.puaBannerDismissedKey !== puaSummary.unmappedKey) && (
          <div className="reader-toolbar-sub">
            {puaSummary.unmapped === 0 ? (
              <div className="alert alert-info pua-banner" role="status">
                <span>
                  {aiAssistEnabled && puaSummary.autoApplied > 0
                    ? `AI 已自動套用 ${puaSummary.autoApplied} / ${puaGlyphs.length} 種造字（共 ${puaSummary.total} 處），若有誤可隨時修改`
                    : `已套用 ${puaSummary.mapped} / ${puaGlyphs.length} 種造字對映（共 ${puaSummary.total} 處）`}
                </span>
                <div className="pua-banner-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setPuaOpen(true)}>
                    {aiAssistEnabled && puaSummary.autoApplied > 0 ? '查看／修改' : '修改造字對映'}
                  </button>
                  {aiAssistEnabled && puaSummary.autoApplied > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onDismissPuaBanner(puaSummary.appliedKey)}
                    >
                      忽略
                    </button>
                  )}
                </div>
              </div>
            ) : !aiAssistEnabled ? (
              <div className="alert alert-error pua-banner pua-banner--strong" role="alert">
                <span>
                  <strong>提醒：</strong>偵測到 {puaSummary.unmapped} 種造字（共 {puaSummary.unmappedTotal} 處）尚未填入。若不填上，畫面保留原字，朗讀遇到這些造字時會改以停頓帶過。
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setPuaOpen(true)}
                >
                  查看並替換
                </button>
              </div>
            ) : puaAiBusy && puaSummary.suggested === 0 ? (
              <div className="alert alert-info pua-banner" role="status">
                <span>
                  偵測到 {puaSummary.unmapped} 種造字，AI 正在背景辨識預填中（不影響閱讀）…
                </span>
                <div className="pua-banner-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setPuaOpen(true)}>
                    查看
                  </button>
                </div>
              </div>
            ) : puaSummary.suggested > 0 ? (
              <div className="alert alert-info pua-banner" role="status">
                <span>
                  AI 已在背景預填 {puaSummary.suggested} / {puaSummary.unmapped} 種造字，請查看確認後套用
                </span>
                <div className="pua-banner-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => setPuaOpen(true)}
                  >
                    查看
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onDismissPuaBanner(puaSummary.unmappedKey)}
                  >
                    忽略
                  </button>
                </div>
              </div>
            ) : (
              <div className="alert alert-warn pua-banner" role="status">
                <span>
                  偵測到 {puaSummary.unmapped} 種造字未對映（
                  {puaAiError ? 'AI 背景辨識暫時失敗' : '畫面保留原字，朗讀時會改以停頓帶過'}
                  ）
                </span>
                <div className="pua-banner-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setPuaOpen(true)}>
                    查看
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onDismissPuaBanner(puaSummary.unmappedKey)}
                  >
                    忽略
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

      {reviewBlock && (
        <div ref={reviewStickyRef} className="review-bar-sticky">
          <div className="review-bar" role="region" aria-label="待確認區塊導覽">
            <div className="review-bar-head">
              <strong role="status" aria-live="polite">
                待確認 {safeReviewIndex + 1} / {activeReviewQueue.length}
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
                  disabled={safeReviewIndex >= activeReviewQueue.length - 1}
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
            {judgmentReviewQueue.length > 0 && structureReviewQueue.length > 0 && (
              <div className="review-bar-tabs" role="tablist" aria-label="待確認篩選">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveReviewTab === 'all'}
                  className={`btn btn-sm${effectiveReviewTab === 'all' ? ' btn-active' : ' btn-ghost'}`}
                  onClick={() => {
                    setReviewTab('all');
                    jumpToReviewBlock(0, reviewQueue);
                  }}
                >
                  全部 ({reviewQueue.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveReviewTab === 'judgment'}
                  className={`btn btn-sm${effectiveReviewTab === 'judgment' ? ' btn-active' : ' btn-ghost'}`}
                  onClick={() => {
                    setReviewTab('judgment');
                    jumpToReviewBlock(0, judgmentReviewQueue);
                  }}
                >
                  AI 判斷 ({judgmentReviewQueue.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveReviewTab === 'structure'}
                  className={`btn btn-sm${effectiveReviewTab === 'structure' ? ' btn-active' : ' btn-ghost'}`}
                  onClick={() => {
                    setReviewTab('structure');
                    jumpToReviewBlock(0, structureReviewQueue);
                  }}
                >
                  結構異常 ({structureReviewQueue.length})
                </button>
              </div>
            )}
            <div className="badge-row">
              {(reviewBlock.flags ?? []).map((flag) => {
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
              onClick={() => scrollToElement(blockRefs.current.get(reviewBlock.id))}
              title="點擊捲動至此區塊"
            >
              <span className="review-bar-preview">{reviewBlock.text}</span>
            </button>
            <div className="review-bar-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => confirmReviewBlock(reviewBlock)}
              >
                確認沒問題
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

      {aiNotice && (editMode || aiNotice.type === 'error') && (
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
        {isWindowed && visibleStart > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ width: '100%', marginBottom: 12 }}
            onClick={() =>
              setRenderWindow((prev) => ({
                docId: doc.id,
                start: Math.max(0, (prev.docId === doc.id ? prev.start : visibleStart) - RENDER_WINDOW_STEP),
                end: prev.docId === doc.id ? prev.end : visibleEnd,
              }))
            }
          >
            ▲ 顯示前段（還有 {visibleStart} 個區塊）
          </button>
        )}
        {visibleBlocks.map((block) => {
          const registerRef = (el: HTMLElement | null) => {
            if (el) blockRefs.current.set(block.id, el);
            else blockRefs.current.delete(block.id);
          };

          if (editMode) {
            const isCurrentBlock = block.id === currentSentence?.blockId;
            const needsReview = reviewIdSet.has(block.id);
            const isFocusedReview = reviewBlock?.id === block.id;
            return (
              <div
                ref={registerRef}
                className={`edit-block${isCurrentBlock ? ' edit-block--current' : ''}${needsReview ? ' edit-block--review' : ''}${isFocusedReview ? ' edit-block--review-active' : ''}`}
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
                  {(block.role === 'heading' || block.role === 'numbered') && (
                    <select
                      className="select"
                      aria-label="階層層級"
                      value={Math.min(Math.max(block.level ?? 1, 1), 6)}
                      onChange={(e) => {
                        const level = Number.parseInt(e.target.value, 10);
                        updateBlock(block.id, { level, levelSource: 'user', roleSource: 'user' });
                      }}
                    >
                      {LEVEL_OPTIONS.map((lvl) => (
                        <option key={lvl} value={lvl}>
                          L{lvl}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className={`btn btn-sm${block.skipped ? ' btn-active' : ''}`}
                    onClick={() =>
                      updateBlock(block.id, { skipped: !block.skipped, roleSource: 'user' })
                    }
                  >
                    {block.skipped ? '已跳過（點此恢復）' : '跳過此段'}
                  </button>
                  {needsReview &&
                    (block.flags ?? []).map((flag) => {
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
                  {needsReview && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => confirmReviewBlock(block)}
                    >
                      確認沒問題
                    </button>
                  )}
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

          if (block.role === 'heading' || block.role === 'numbered') {
            if (block.role === 'numbered' && block.numbering?.isBullet) {
              const bulletLevel = Math.min(Math.max(block.level ?? 1, 1), 6);
              return (
                <p
                  ref={registerRef}
                  className="reader-block reader-block--bullet"
                  data-level={bulletLevel}
                  key={block.id}
                >
                  {content}
                </p>
              );
            }
            const displayLevel = getDisplayHeadingLevel(block);
            const Tag = `h${displayLevel}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
            return (
              <Tag
                ref={registerRef}
                className={`reader-block reader-block--${block.role}`}
                data-level={displayLevel}
                key={block.id}
              >
                {content}
              </Tag>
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
        {isWindowed && visibleEnd < doc.blocks.length && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ width: '100%', marginTop: 12 }}
            onClick={() =>
              setRenderWindow((prev) => ({
                docId: doc.id,
                start: prev.docId === doc.id ? prev.start : visibleStart,
                end: Math.min(
                  doc.blocks.length,
                  (prev.docId === doc.id ? prev.end : visibleEnd) + RENDER_WINDOW_STEP,
                ),
              }))
            }
          >
            ▼ 顯示後段（還有 {doc.blocks.length - visibleEnd} 個區塊）
          </button>
        )}
        {nextPendingChunk && (
          <section
            style={{
              marginTop: 20,
              padding: 14,
              borderRadius: 10,
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
            aria-label="後續分段載入"
          >
            {chunkError && (
              <div
                className="alert alert-error"
                role="alert"
                style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 0 }}
              >
                <span>{chunkError}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissChunkError}>
                  關閉
                </button>
              </div>
            )}
            {missingSource ? (
              <div
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
              >
                <span role="status" style={{ fontSize: '0.92rem' }}>
                  未找到原始檔案資料，請重新上傳以載入後續內容
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={chunkBusy}
                  onClick={() => reuploadInputRef.current?.click()}
                >
                  {chunkBusy ? '核對載入中…' : '重新上傳'}
                </button>
              </div>
            ) : (
              <div
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
              >
                <span className="field-hint" style={{ margin: 0 }}>
                  {chunkBusy
                    ? `正在自動載入下一段（${nextPendingChunk.label}）…`
                    : `已載入 ${parsedChunkCount} / ${doc.segments?.length ?? 0} 段・捲動或朗讀到底將自動載入`}
                  {!saveSourceLocally
                    ? '・未保存原始檔，重開頁面後需重新上傳同一檔案才能載入後續內容'
                    : ''}
                </span>
                {chunkError && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={chunkBusy}
                    onClick={() => onLoadNextChunk()}
                  >
                    重試載入下一段
                  </button>
                )}
              </div>
            )}
          </section>
        )}
        <div ref={bottomSentinelRef} aria-hidden="true" style={{ height: 1 }} />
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

      <input
        ref={reuploadInputRef}
        type="file"
        accept={doc.sourceFormat === 'pdf' ? '.pdf' : '.epub'}
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) onReuploadSource(file);
        }}
      />

      <PuaGlyphDialog
        open={puaOpen}
        doc={doc}
        glyphs={puaGlyphs}
        onClose={() => setPuaOpen(false)}
        onApply={onApplyGlyphMap}
        onRequestReupload={() => {
          setPuaOpen(false);
          reuploadInputRef.current?.click();
        }}
      />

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
