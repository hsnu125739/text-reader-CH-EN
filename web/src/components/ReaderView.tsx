/**
 * ReaderView 本體（A3 session controller 後）：只呈現——吃 session
 * snapshot＋單一 intents 介面（app/session），本地僅剩呈現狀態
 * （渲染視窗、捲動跟隨、抽屜／草稿）；模式、AI 進度、自動觸發
 * 政策與編輯邏輯皆在 controller。呈現拆至 reader/ 子組件，
 * intents identity 穩定，memo 子組件不因父層重渲染連帶更新。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DocumentRecord, QuotaStatus } from '@reader/shared';
import type { PersistedBlock } from '../domain/types';
import { playerIsPlaying, type PlayerState } from '../core/player';
import { describeNextAiAction } from '../core/ai-decisions';
import {
  getApplicableReadingOptions,
  getDocOptionContext,
  getReadingOption,
  resolveActiveVoiceTier,
  isBlockIncludedByPolicy,
  renderDocumentScript,
  resolveRolePolicy,
} from '../core/speech';
import type { LexiconEntry } from '../types/storage';
import { MiniPlayer } from './MiniPlayer';
import { PuaGlyphDialog } from './PuaGlyphDialog';
import { TocDrawer } from './TocDrawer';
import { AddBlockForm, EditBlock } from './reader/EditBlock';
import { preloadTierLabel } from '../app/offline-preload';
import {
  deriveCurrentBlockIndex,
  derivePuaGlyphs,
  derivePuaSummary,
  deriveReviewQueues,
  deriveSegmentProgress,
  deriveSentencesByBlock,
  type ReaderSessionIntents,
  type ReaderSessionState,
} from '../app/session';
import type { ReaderSettingsSlice } from '../types/settings';
import { PuaBanner } from './reader/PuaBanner';
import { ReaderBlockList } from './reader/ReaderBlock';
import { ReaderNotices, ReaderSubToolbar, ReaderTopBar } from './reader/ReaderToolbar';
import { ReviewBar, type ReviewTab } from './reader/ReviewBar';
import { ScriptView, type ScriptEditSelection, type ScriptFixDraft } from './reader/ScriptView';
import { SegmentLoaderFooter } from './reader/SegmentLoaderFooter';
import { ReaderPanels } from './reader/ReaderPanels';
import { findVisibleAnchorBlock, useInitialReadableScroll } from './reader/visible-anchor';
import { useReaderSearch } from '../hooks/useReaderSearch';
import { useReaderBookmarks } from '../hooks/useReaderBookmarks';
import { useReaderPreload } from '../hooks/useReaderPreload';
import type { ReaderAiProps, ReaderSegmentsProps } from './reader/types';

export interface ReaderViewProps {
  /** session 快照（doc 已由 App 確認非 null 才掛載） */
  session: ReaderSessionState & { doc: DocumentRecord };
  playerState: PlayerState;
  settings: ReaderSettingsSlice;
  userLexicon: readonly LexiconEntry[];
  quota: QuotaStatus | null;
  intents: ReaderSessionIntents;
}

const TOC_WIDE_QUERY = '(min-width: 1120px)';
const RENDER_WINDOW_THRESHOLD = 120;
const RENDER_WINDOW_HALF = 50;
const RENDER_WINDOW_STEP = 60;

export function ReaderView(props: ReaderViewProps) {
  const { session, playerState, settings, userLexicon, quota, intents } = props;
  const doc = session.doc;
  const mode = session.mode;
  const isPlaying = playerIsPlaying(playerState);

  // 工具列／footer 呈現分組：snapshot＋intents 轉接（子組件純呈現）
  const ai: ReaderAiProps = {
    enabled: settings.aiAssistEnabled,
    busy: session.ai.busy,
    notice: session.ai.notice,
    onDismissNotice: intents.dismissAiNotice,
    onClean: intents.cleanAi,
    onRestoreRules: () => intents.requestRestore('rules'),
    onRestorePreviousSnapshot: () => intents.requestRestore('snapshot'),
    onDismissUnmatchedOverrides: intents.dismissUnmatchedOverrides,
    puaBusy: session.ai.puaBusyDocId === doc.id,
    puaError: session.ai.puaError?.docId === doc.id ? session.ai.puaError.message : null,
  };
  const segments: ReaderSegmentsProps = {
    busy: session.segments.busy,
    missingSource: session.segments.missingSourceDocId === doc.id,
    error: session.segments.error,
    saveSourceLocally: settings.saveSourceLocally,
    onLoadNext: intents.loadNextSegment,
    onReuploadSource: intents.reuploadSource,
    onDismissError: intents.dismissSegmentError,
  };

  const [isWide, setIsWide] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(TOC_WIDE_QUERY).matches : false,
  );
  const [tocOpen, setTocOpen] = useState(false);
  const [selectedEdit, setSelectedEdit] = useState<ScriptEditSelection | null>(null);
  const [fixSentenceId, setFixSentenceId] = useState<string | null>(null);
  const [fixDraft, setFixDraft] = useState<ScriptFixDraft>({
    match: '',
    action: 'replace',
    value: '',
  });
  const [addAtStartOpen, setAddAtStartOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewTab, setReviewTab] = useState<ReviewTab>('all');
  const [reviewIndex, setReviewIndex] = useState(0);
  const [puaOpen, setPuaOpen] = useState(false);
  const [expandedSkipped, setExpandedSkipped] = useState<Set<string>>(() => new Set());
  const [autoFollow, setAutoFollow] = useState(true);
  const [nearBottom, setNearBottom] = useState(false);
  const [renderWindow, setRenderWindow] = useState<{ docId: string; start: number; end: number }>(() => {
    const initSentenceIdx = playerState.documentId === doc.id ? playerState.currentIndex : doc.lastSentenceIndex;
    const s = doc.sentences[initSentenceIdx];
    const idx = s ? doc.blocks.findIndex((b) => b.id === s.blockId) : 0;
    const startIdx = idx >= 0 ? idx : 0;
    return {
      docId: doc.id,
      start: Math.max(0, startIdx - RENDER_WINDOW_HALF),
      end: Math.min(doc.blocks.length, startIdx + RENDER_WINDOW_HALF + 20),
    };
  });

  const editMode = mode.kind === 'edit';
  const scriptMode = mode.kind === 'script';

  // 切換文件收合開頭新增表單與已跳過展開狀態（草稿不跨文件）
  useEffect(() => {
    setAddAtStartOpen(false);
    setExpandedSkipped(new Set());
  }, [doc.id]);

  const tocId = useId();
  const tocBtnRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const reviewStickyRef = useRef<HTMLDivElement>(null);
  const reviewBarHeightRef = useRef(0);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const reuploadInputRef = useRef<HTMLInputElement>(null);
  const prevWideRef = useRef(isWide);

  const sentenceRefs = useRef(new Map<number, HTMLElement>());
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

  const sentencesByBlock = useMemo(
    () => deriveSentencesByBlock(doc.sentences),
    [doc.sentences],
  );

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
  const isSkippedDisplay = useCallback(
    (block: PersistedBlock): boolean =>
      block.role === 'noise' || !isBlockIncludedByPolicy(block, rolePolicy) ||
      rolePolicy[block.role] === 'skip',
    [rolePolicy],
  );
  const isSkimMode = getReadingOption(settings, 'reading.preset') === 'skim';

  const reviewQueues = useMemo(() => deriveReviewQueues(doc.blocks), [doc.blocks]);
  const reviewQueue = reviewQueues.all;
  const puaGlyphs = useMemo(() => derivePuaGlyphs(doc), [doc]);
  const puaSummary = useMemo(() => derivePuaSummary(doc), [doc]);
  const reviewIdSet = reviewQueues.idSet;
  const judgmentReviewQueue = reviewQueues.judgment;
  const structureReviewQueue = reviewQueues.structure;
  const effectiveReviewTab: ReviewTab =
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
  const currentBlockIndex = useMemo(
    () => deriveCurrentBlockIndex(doc, playerState.currentIndex),
    [doc, playerState.currentIndex],
  );
  const nextAiAction = useMemo(
    () => describeNextAiAction(doc, currentBlockIndex),
    [doc, currentBlockIndex],
  );

  // 穩定意圖回呼（intents identity 由 controller 保證）：memo 子組件不連帶更新
  const handlePlaySentence = useCallback(
    (pos: number) => {
      setAutoFollow(true);
      intents.playSentence(pos);
    },
    [intents],
  );
  const registerBlockRef = useCallback((blockId: string, el: HTMLElement | null) => {
    if (el) blockRefs.current.set(blockId, el);
    else blockRefs.current.delete(blockId);
  }, []);
  const registerSentenceRef = useCallback((pos: number, el: HTMLElement | null) => {
    if (el) sentenceRefs.current.set(pos, el);
    else sentenceRefs.current.delete(pos);
  }, []);
  const handleUpdateBlock = useCallback(
    (blockId: string, patch: Partial<PersistedBlock>) =>
      intents.updateBlock(doc.id, blockId, patch),
    [intents, doc.id],
  );
  const handleConfirmReviewBlock = useCallback(
    (block: PersistedBlock) => intents.confirmReviewBlock(doc.id, block),
    [intents, doc.id],
  );
  const handleBlockEdit = useCallback(
    (op: Parameters<ReaderSessionIntents['blockEdit']>[1]) => intents.blockEdit(doc.id, op),
    [intents, doc.id],
  );
  const toggleSkipped = useCallback((blockIds: readonly string[], expanded: boolean) => {
    setExpandedSkipped((prev) => {
      const next = new Set(prev);
      if (expanded) blockIds.forEach((id) => next.delete(id));
      else if (blockIds[0]) next.add(blockIds[0]);
      return next;
    });
  }, []);

  // 載入文章且設定開啟 AI 時，延後至首幀繪製後餵入觀察（政策與去重在 controller）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      intents.observeAutoAiOnOpen({
        docId: doc.id,
        enabled: ai.enabled,
        busy: ai.busy,
        aiAutoPaused: doc.aiAutoPaused,
        currentBlockIndex,
        nextAiAction,
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [ai.enabled, doc.id, doc.aiAutoPaused, ai.busy, nextAiAction, currentBlockIndex, intents]);

  const scrollToElement = useCallback((el: HTMLElement | undefined): void => {
    if (!el) return;
    programmaticScrollUntil.current = Date.now() + 900;
    const rect = el.getBoundingClientRect();
    const minTop = 72 + reviewBarHeightRef.current;
    const topOffset = Math.max(minTop, window.innerHeight * 0.25);
    const targetTop = Math.max(0, window.scrollY + rect.top - topOffset);
    window.scrollTo({ top: targetTop, behavior: 'smooth' });
  }, []);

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
  }, [activeReviewBlockId, doc.blocks, doc.id, scrollToElement]);

  // 切換文件或閱讀自動跟隨且目前播放區塊超出視窗時，對齊渲染視窗（編輯模式或手動瀏覽時不搶奪視窗）
  useEffect(() => {
    if (doc.blocks.length <= RENDER_WINDOW_THRESHOLD) return;
    if (!autoFollow || mode.kind !== 'read') return;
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
  }, [doc.id, doc.blocks.length, currentBlockIndex, autoFollow, mode.kind]);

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

  // F1 搜尋／F2 書籤（狀態／跳轉編排在各自 hook，本體只注入呈現相依）
  const panelDeps = {
    doc,
    isScriptMode: scriptMode,
    exitScriptMode: intents.toggleScriptMode,
    locate: intents.locate,
    expandWindowToBlock: (blockIndex: number) => {
      if (!isWindowed || (blockIndex >= visibleStart && blockIndex < visibleEnd)) return;
      setRenderWindow({
        docId: doc.id,
        start: Math.max(0, blockIndex - RENDER_WINDOW_HALF),
        end: Math.min(doc.blocks.length, blockIndex + RENDER_WINDOW_HALF + 20),
      });
    },
    onJump: () => setAutoFollow(true),
    scrollToTarget: (sentenceIndex: number | null, blockId: string) => {
      const el =
        (sentenceIndex !== null ? sentenceRefs.current.get(sentenceIndex) : undefined) ??
        blockRefs.current.get(blockId);
      if (!el) return false;
      requestAnimationFrame(() => scrollToElement(el));
      return true;
    },
    visibleStart,
    visibleEnd,
  };
  const search = useReaderSearch({
    ...panelDeps,
    isSkippedBlock: isSkippedDisplay,
    expandSkippedBlock: (blockId) =>
      setExpandedSkipped((prev) => (prev.has(blockId) ? prev : new Set(prev).add(blockId))),
  });
  const bookmarks = useReaderBookmarks({ ...panelDeps, currentSentenceIndex: playerState.currentIndex });
  const preload = useReaderPreload({
    doc,
    currentSentenceIndex: playerState.currentIndex,
    quota,
    estimatePreload: intents.estimatePreload,
    preload: intents.preload,
    refreshQuota: intents.refreshQuota,
  });

  const script = useMemo(
    () => (scriptMode ? renderDocumentScript(doc, settings, userLexicon) : null),
    [scriptMode, doc, settings, userLexicon],
  );

  const activeVoice = doc.primaryLang === 'en' ? settings.enVoiceName : settings.zhVoiceName;
  const activeTier = resolveActiveVoiceTier(activeVoice, settings.defaultTier);
  const tierUsage = quota?.tiers[activeTier];
  const remainingChars = tierUsage
    ? Math.max(0, tierUsage.hardLimitChars - tierUsage.usedChars)
    : null;
  const exceedsQuota =
    script !== null && remainingChars !== null && script.totalBillableChars > remainingChars;

  const segmentProgress = useMemo(() => deriveSegmentProgress(doc), [doc]);
  const nextPendingChunk = segmentProgress.nextPending;
  const parsedChunkCount = segmentProgress.parsedCount;

  // 偵測視窗捲動靠近底部（距底部 800px 內）以驅動三層自動續載
  useEffect(() => {
    const sentinel = bottomSentinelRef.current;
    if (!sentinel || mode.kind !== 'read' || typeof IntersectionObserver === 'undefined') {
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
  }, [doc.id, mode.kind]);

  // 捲動靠近底部時：1) 自動展開 DOM 渲染視窗  2) 展開到底後自動續載下一內容分段
  useEffect(() => {
    if (!nearBottom || mode.kind !== 'read') return;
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
    intents.observeAutoSegmentNearBottom({
      docId: doc.id,
      nextPendingIndex: nextPendingChunk?.index ?? null,
      busy: segments.busy,
      missingSource: segments.missingSource,
      error: segments.error,
    });
  }, [
    nearBottom,
    mode.kind,
    doc.id,
    doc.blocks.length,
    isWindowed,
    visibleStart,
    visibleEnd,
    nextPendingChunk,
    segments.busy,
    segments.missingSource,
    segments.error,
    intents,
  ]);

  // 播放進度靠近目前最後一句時自動預載下一分段（門檻與去重在 controller）
  useEffect(() => {
    intents.observeAutoSegmentNearPlayback({
      docId: doc.id,
      nextPendingIndex: nextPendingChunk?.index ?? null,
      busy: segments.busy,
      missingSource: segments.missingSource,
      error: segments.error,
      currentIndex: playerState.currentIndex,
      isPlaying,
      sentenceCount: doc.sentences.length,
    });
  }, [
    doc.id,
    doc.sentences.length,
    playerState.currentIndex,
    isPlaying,
    nextPendingChunk,
    segments.busy,
    segments.missingSource,
    segments.error,
    intents,
  ]);

  // 播放進度或捲動靠近未整理區段時自動續跑 AI（判定與去重在 controller）
  useEffect(() => {
    intents.observeAutoAiNear({
      docId: doc.id,
      enabled: ai.enabled,
      busy: ai.busy,
      aiAutoPaused: doc.aiAutoPaused,
      currentBlockIndex,
      nextAiAction,
      nearBottom,
      visibleEnd,
    });
  }, [
    ai.enabled,
    doc.id,
    doc.aiAutoPaused,
    ai.busy,
    nextAiAction,
    currentBlockIndex,
    nearBottom,
    mode.kind,
    visibleEnd,
    intents,
  ]);

  // 視窗掛載完成後補執行跨視窗待捲動目標（統一處理目錄跳轉與待確認跳轉）
  useEffect(() => {
    const targetId = pendingScrollBlockRef.current;
    if (!targetId) return;
    const el = blockRefs.current.get(targetId);
    if (!el) return;
    pendingScrollBlockRef.current = null;
    requestAnimationFrame(() => scrollToElement(el));
  }, [visibleStart, visibleEnd, doc.blocks, scrollToElement]);

  // Auto-follow active sentence when playing or index changes (includes visibleStart/End for cross-window jump)
  useEffect(() => {
    if (!autoFollow || mode.kind !== 'read') return;
    if (skipAutoFollowOnceRef.current) {
      skipAutoFollowOnceRef.current = false;
      return;
    }
    const el = sentenceRefs.current.get(playerState.currentIndex);
    if (el) scrollToElement(el);
  }, [playerState.currentIndex, autoFollow, mode.kind, visibleStart, visibleEnd, scrollToElement]);

  // F2 首屏：開啟捲到第一個未跳過區塊（hook 內每文件一次；排除空標題與 player 時序落差）
  useInitialReadableScroll({
    docId: doc.id, readMode: mode.kind === 'read', blocks: doc.blocks,
    isSkippedDisplay: (b) => isSkippedDisplay(b as PersistedBlock) || ((b as PersistedBlock).role === 'heading' && !/[\p{L}\p{N}\uE000-\uF8FF]/u.test((b as PersistedBlock).text)),
    playerDocId: playerState.documentId, currentIndex: playerState.currentIndex, currentBlockId: currentSentence?.blockId ?? null,
    fallbackLastIndex: doc.lastSentenceIndex, fallbackBlockId: doc.sentences[doc.lastSentenceIndex]?.blockId ?? null,
    blockRefs: blockRefs.current, reviewBarHeight: reviewBarHeightRef.current, expandWindowToBlock: panelDeps.expandWindowToBlock,
    pendingScrollBlockRef, skipAutoFollowOnceRef, programmaticScrollUntil,
  });

  function handleToggleEditMode() {
    if (!scriptMode) {
      pendingAnchorRef.current = findVisibleAnchorBlock({
        visibleBlocks,
        blockRefs: blockRefs.current,
        currentBlockId: currentSentence?.blockId ?? null,
        autoFollow,
        editMode,
      });
    }
    if (editMode) {
      skipAutoFollowOnceRef.current = true;
    }
    intents.toggleEditMode();
  }

  function handleToggleScriptMode() {
    setSelectedEdit(null);
    intents.toggleScriptMode();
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
      intents.playSentence(first.pos);
    }
    const el = blockRefs.current.get(blockId);
    if (el) {
      pendingScrollBlockRef.current = null;
      requestAnimationFrame(() => scrollToElement(el));
    }
  }

  function jumpToReviewBlock(idx: number, queue: readonly PersistedBlock[] = activeReviewQueue) {
    const clamped = Math.min(Math.max(0, idx), Math.max(0, queue.length - 1));
    setReviewIndex(clamped);
    const target = queue[clamped];
    if (target && target.id === activeReviewBlockId) {
      requestAnimationFrame(() => scrollToElement(blockRefs.current.get(target.id)));
    }
  }

  const handleSelectReviewTab = (tab: ReviewTab) => {
    setReviewTab(tab);
    jumpToReviewBlock(
      0,
      tab === 'judgment'
        ? judgmentReviewQueue
        : tab === 'structure'
          ? structureReviewQueue
          : reviewQueue,
    );
  };

  // 朗讀稿修正發音表單（狀態住 ReaderView，切換模式不遺失——與拆分前相同）
  const fixDraftRef = useRef(fixDraft);
  useEffect(() => {
    fixDraftRef.current = fixDraft;
  }, [fixDraft]);
  const handleToggleFix = useCallback((sentenceId: string) => {
    setFixSentenceId((prev) => {
      if (prev === sentenceId) return null;
      setFixDraft({ match: '', action: 'replace', value: '' });
      return sentenceId;
    });
  }, []);
  const handleFixChange = useCallback((patch: Partial<ScriptFixDraft>) => {
    setFixDraft((prev) => ({ ...prev, ...patch }));
  }, []);
  const handleFixSubmit = useCallback(() => {
    const match = fixDraftRef.current.match.trim();
    const value = fixDraftRef.current.value.trim();
    if (!match || !value) return;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `lex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const entry: LexiconEntry = {
      id,
      match,
      action: fixDraftRef.current.action,
      value,
      source: 'user',
    };
    intents.saveLexiconEntry(entry);
    setFixSentenceId(null);
    setFixDraft({ match: '', action: 'replace', value: '' });
  }, [intents]);
  const handleFixCancel = useCallback(() => setFixSentenceId(null), []);

  return (
    <div className="reader-shell">
      <ReaderTopBar
        headerRef={headerRef}
        tocBtnRef={tocBtnRef}
        tocId={tocId}
        tocOpen={tocOpen}
        title={doc.title}
        mode={mode}
        onBack={intents.back}
        onToggleToc={() => setTocOpen((v) => !v)}
        onToggleScript={handleToggleScriptMode}
        onToggleEdit={handleToggleEditMode}
        searchOpen={search.open}
        onToggleSearch={() => { bookmarks.close(); preload.close(); search.toggle(); }}
        bookmarksOpen={bookmarks.open}
        onToggleBookmarks={() => { search.close(); preload.close(); bookmarks.toggle(); }}
        preloadOpen={preload.open}
        onTogglePreload={() => { search.close(); bookmarks.close(); preload.toggle(); }}
        onOpenSettings={intents.openSettings}
      />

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
          <ReaderPanels
            search={search}
            bookmarks={bookmarks}
            preload={preload}
            hasPendingSegments={Boolean(nextPendingChunk)}
          />
          <ReaderSubToolbar
            doc={doc}
            mode={mode}
            settings={settings}
            optionCategory={optionCategory}
            commonOptions={commonOptions}
            categoryOptions={categoryOptions}
            isSkimMode={isSkimMode}
            ai={ai}
            nextAiAction={nextAiAction}
            reviewCount={reviewQueue.length}
            reviewOpen={reviewOpen}
            onChangeReadingOption={intents.changeReadingOption}
            onChangeCategory={intents.changeCategory}
            onToggleReview={() => {
              const nextOpen = !reviewOpen;
              setReviewOpen(nextOpen);
              if (nextOpen) jumpToReviewBlock(safeReviewIndex);
            }}
          />

          <PuaBanner
            glyphKindCount={puaGlyphs.length}
            summary={puaSummary}
            dismissedKey={doc.puaBannerDismissedKey}
            aiEnabled={ai.enabled}
            aiBusy={ai.puaBusy}
            aiError={ai.puaError}
            onOpen={() => setPuaOpen(true)}
            onDismiss={intents.dismissPuaBanner}
          />

          {reviewBlock && (
            <ReviewBar
              stickyRef={reviewStickyRef}
              block={reviewBlock}
              index={safeReviewIndex}
              queueLength={activeReviewQueue.length}
              tab={effectiveReviewTab}
              counts={{
                all: reviewQueue.length,
                judgment: judgmentReviewQueue.length,
                structure: structureReviewQueue.length,
              }}
              onSelectTab={handleSelectReviewTab}
              onJump={(idx) => jumpToReviewBlock(idx)}
              onClose={() => setReviewOpen(false)}
              onPreviewClick={() => scrollToElement(blockRefs.current.get(reviewBlock.id))}
              onConfirm={handleConfirmReviewBlock}
            />
          )}

          <ReaderNotices doc={doc} mode={mode} ai={ai} />

          {scriptMode && script ? (
            <ScriptView
              docId={doc.id}
              docTitle={doc.title}
              script={script}
              currentIndex={playerState.currentIndex}
              remainingChars={remainingChars}
              tierLabel={preloadTierLabel(activeTier)}
              exceedsQuota={exceedsQuota}
              selectedEdit={selectedEdit}
              onSelectEdit={setSelectedEdit}
              onPlaySentence={intents.playSentence}
              fixSentenceId={fixSentenceId}
              fixDraft={fixDraft}
              onToggleFix={handleToggleFix}
              onFixChange={handleFixChange}
              onFixSubmit={handleFixSubmit}
              onFixCancel={handleFixCancel}
            />
          ) : (
            <article className="reader-article" aria-label={doc.title}>
              {editMode && visibleStart === 0 && (
                addAtStartOpen ? (
                  <AddBlockForm
                    label="在文件開頭新增"
                    onCancel={() => setAddAtStartOpen(false)}
                    onSubmit={(input) => {
                      setAddAtStartOpen(false);
                      handleBlockEdit({ kind: 'add', afterBlockId: null, ...input });
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ width: '100%', marginBottom: 12 }}
                    onClick={() => setAddAtStartOpen(true)}
                  >
                    ＋ 在文件開頭新增區塊
                  </button>
                )
              )}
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
              {editMode ? (
                visibleBlocks.map((block) => (
                  <EditBlock
                    key={`${doc.id}:${block.id}`}
                    block={block}
                    isCurrentBlock={block.id === currentSentence?.blockId}
                    needsReview={reviewIdSet.has(block.id)}
                    isFocusedReview={reviewBlock?.id === block.id}
                    canDelete={doc.blocks.length > 1}
                    onUpdateBlock={handleUpdateBlock}
                    onConfirmReview={handleConfirmReviewBlock}
                    onBlockEdit={handleBlockEdit}
                    registerBlockRef={registerBlockRef}
                  />
                ))
              ) : (
                <ReaderBlockList
                  docId={doc.id}
                  blocks={visibleBlocks}
                  sentencesByBlock={sentencesByBlock}
                  currentBlockId={currentSentence?.blockId ?? null}
                  activeSentencePos={playerState.currentIndex}
                  isSkippedDisplay={isSkippedDisplay}
                  expandedSkipped={expandedSkipped}
                  onToggleSkipped={toggleSkipped}
                  onPlaySentence={handlePlaySentence}
                  searchHighlights={search.highlights}
                  registerBlockRef={registerBlockRef}
                  registerSentenceRef={registerSentenceRef}
                />
              )}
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
                <SegmentLoaderFooter
                  nextPending={nextPendingChunk}
                  parsedCount={parsedChunkCount}
                  totalCount={segmentProgress.totalCount}
                  segments={segments}
                  onRequestReupload={() => reuploadInputRef.current?.click()}
                />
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
                  const el = blockRefs.current.get(currentSentence.blockId);
                  if (el) { scrollToElement(el); return; }
                  pendingScrollBlockRef.current = currentSentence.blockId;
                  panelDeps.expandWindowToBlock(doc.blocks.findIndex((b) => b.id === currentSentence.blockId));
                } else { setAutoFollow(true); scrollToElement(sentenceRefs.current.get(playerState.currentIndex)); }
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
        aria-label="重新上傳原始檔案"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) segments.onReuploadSource(file);
        }}
      />

      <PuaGlyphDialog
        open={puaOpen}
        doc={doc}
        glyphs={puaGlyphs}
        contestedCandidates={session.ai.puaContested?.docId === doc.id ? session.ai.puaContested.candidates : undefined}
        loadSourceBuffer={intents.loadSourceBuffer}
        onClose={() => setPuaOpen(false)}
        onApply={intents.applyGlyphMap}
        onRequestReupload={() => {
          setPuaOpen(false);
          reuploadInputRef.current?.click();
        }}
      />

      <div ref={playerRef}>
        <MiniPlayer
          state={playerState}
          totalSentences={doc.sentences.length}
          onTogglePlay={intents.togglePlay}
          onPrev={intents.prevSentence}
          onNext={intents.nextSentence}
          onRateChange={intents.changeRate}
          onSleepTimerChange={intents.changeSleepTimer}
          onDismissError={intents.dismissPlaybackError}
        />
      </div>
    </div>
  );
}
