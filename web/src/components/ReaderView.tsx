/**
 * ReaderView 本體（S5 拆分後）：只剩模式組裝、渲染視窗、捲動跟隨與
 * 背景觸發 effect；呈現拆至 reader/ 子組件（Toolbar/ReviewBar/PuaBanner/
 * ScriptView/ReaderBlock/EditBlock/SegmentLoaderFooter），props 分組傳遞。
 * 穩定回呼經 ref 讀最新 props（ref 紀律：render 期不寫 ref），
 * 使 memo 子組件不因父層重渲染而連帶重渲染。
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
import type { PersistedBlock } from '../domain/types';
import type { SentenceItem } from '@reader/shared';
import { getBlockFlagGroup, getReviewQueueBlocks } from '../core/confidence';
import { playerIsPlaying } from '../core/player';
import { assignBlockAnchors, recordUserOverride } from '../core/reanalyze';
import { describeNextAiAction } from '../domain/ai-decisions';
import { collectPuaGlyphs } from '../core/pua';
import {
  getApplicableReadingOptions,
  getDocOptionContext,
  getReadingOption,
  inferVoiceTier,
  isBlockIncludedByPolicy,
  renderDocumentScript,
  resolveRolePolicy,
} from '../core/speech';
import type { LexiconEntry } from '../types/storage';
import { MiniPlayer } from './MiniPlayer';
import { PuaGlyphDialog } from './PuaGlyphDialog';
import { TocDrawer } from './TocDrawer';
import { AddBlockForm, EditBlock } from './reader/EditBlock';
import type { BlockEditOp } from '../app/edit-document';
import { PuaBanner } from './reader/PuaBanner';
import { ReaderBlock } from './reader/ReaderBlock';
import { ReaderNotices, ReaderSubToolbar, ReaderTopBar } from './reader/ReaderToolbar';
import { ReviewBar, type ReviewTab } from './reader/ReviewBar';
import { ScriptView, type ScriptEditSelection, type ScriptFixDraft } from './reader/ScriptView';
import { SegmentLoaderFooter } from './reader/SegmentLoaderFooter';
import type { PuaSummary, ReaderModeState, ReaderViewProps } from './reader/types';

export type { ReaderViewProps } from './reader/types';

const TOC_WIDE_QUERY = '(min-width: 1120px)';
const RENDER_WINDOW_THRESHOLD = 120;
const RENDER_WINDOW_HALF = 50;
const RENDER_WINDOW_STEP = 60;

const TIER_LABELS = {
  wavenet: 'WaveNet',
  neural2: 'Neural2',
  chirp3_hd: 'Chirp 3: HD',
} as const;

export function ReaderView(props: ReaderViewProps) {
  const { doc, settings, userLexicon, quota, playback, ai, segments, editing } = props;
  const playerState = playback.state;
  const isPlaying = playerIsPlaying(playerState);

  // 最新 props ref（effect 內寫入，render 期不寫）：穩定回呼讀此 ref
  const propsRef = useRef(props);
  useEffect(() => {
    propsRef.current = props;
  });

  const [isWide, setIsWide] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(TOC_WIDE_QUERY).matches : false,
  );
  const [tocOpen, setTocOpen] = useState(false);
  const [mode, setMode] = useState<ReaderModeState>({ kind: 'read' });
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

  const editMode = mode.kind === 'edit';
  const scriptMode = mode.kind === 'script';

  // 切換文件收合開頭新增表單（草稿不跨文件）
  useEffect(() => {
    setAddAtStartOpen(false);
  }, [doc.id]);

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
  const puaSummary = useMemo<PuaSummary>(() => {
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
  const currentBlockIndex = useMemo(() => {
    if (!currentSentence) return 0;
    const idx = doc.blocks.findIndex((b) => b.id === currentSentence.blockId);
    return idx >= 0 ? idx : 0;
  }, [currentSentence, doc.blocks]);
  const nextAiAction = useMemo(
    () => describeNextAiAction(doc, currentBlockIndex),
    [doc, currentBlockIndex],
  );

  // 穩定意圖回呼（讀 propsRef 最新值）：memo 子組件不因父層重渲染連帶更新
  const handleAiClean = useCallback(
    (options: { trigger: 'on-open' | 'near-playback' | 'manual'; fromBlockIndex?: number }) =>
      propsRef.current.ai.onClean(options),
    [],
  );
  const handleLoadNextChunk = useCallback(
    () => propsRef.current.segments.onLoadNext(),
    [],
  );
  const handlePlaySentence = useCallback((pos: number) => {
    setAutoFollow(true);
    propsRef.current.playback.onPlaySentence(pos);
  }, []);
  const handleScriptPlaySentence = useCallback((pos: number) => {
    propsRef.current.playback.onPlaySentence(pos);
  }, []);
  const registerBlockRef = useCallback((blockId: string, el: HTMLElement | null) => {
    if (el) blockRefs.current.set(blockId, el);
    else blockRefs.current.delete(blockId);
  }, []);
  const registerSentenceRef = useCallback((pos: number, el: HTMLElement | null) => {
    if (el) sentenceRefs.current.set(pos, el);
    else sentenceRefs.current.delete(pos);
  }, []);
  const toggleSkippedPeek = useCallback((blockId: string) => {
    setExpandedSkipped((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return next;
    });
  }, []);

  const updateBlock = useCallback((blockId: string, patch: Partial<PersistedBlock>) => {
    const currentDoc = propsRef.current.doc;
    // 舊版文件若尚無 anchor，先於首次編輯時固定基準錨點，避免每次輸入產生不同覆寫
    const baseBlocks = currentDoc.blocks.every((b) => b.anchor)
      ? currentDoc.blocks
      : assignBlockAnchors(currentDoc.blocks);
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== blockId) return b;
      const next: PersistedBlock = { ...b, ...patch };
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
    const overridePatch: Partial<Pick<PersistedBlock, 'role' | 'level' | 'skipped' | 'text'>> = {};
    if (patch.role !== undefined) overridePatch.role = patch.role;
    if (patch.level !== undefined) overridePatch.level = patch.level;
    if (patch.skipped !== undefined) overridePatch.skipped = patch.skipped;
    if (patch.text !== undefined) overridePatch.text = patch.text;
    const nextOverrides =
      Object.keys(overridePatch).length > 0
        ? recordUserOverride({ ...currentDoc, blocks: baseBlocks }, blockId, overridePatch)
        : currentDoc.overrides;
    propsRef.current.editing.onUpdateBlocks(currentDoc.id, nextBlocks, nextOverrides);
  }, []);

  const confirmReviewBlock = useCallback((block: PersistedBlock) => {
    const currentDoc = propsRef.current.doc;
    const baseBlocks = currentDoc.blocks.every((b) => b.anchor)
      ? currentDoc.blocks
      : assignBlockAnchors(currentDoc.blocks);
    const isStructural = block.role === 'heading' || block.role === 'numbered';
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== block.id) return b;
      const next: PersistedBlock = { ...b, roleSource: 'user' as const };
      if (isStructural && next.level !== undefined) next.levelSource = 'user';
      delete next.flags;
      return next;
    });
    const nextOverrides = recordUserOverride(
      { ...currentDoc, blocks: baseBlocks },
      block.id,
      {
        role: block.role,
        skipped: block.skipped,
        ...(isStructural && block.level !== undefined ? { level: block.level } : {}),
      },
    );
    propsRef.current.editing.onUpdateBlocks(currentDoc.id, nextBlocks, nextOverrides);
  }, []);

  // S8 區塊編輯意圖轉發（用例在 App/edit-document，穩定回呼保 memo）
  const handleBlockEdit = useCallback((op: BlockEditOp) => {
    propsRef.current.editing.onBlockEdit(propsRef.current.doc.id, op);
  }, []);

  // 載入文章且設定開啟 AI 時，只要仍有未檢查區塊／配對／層級，延後至首幀繪製後自動觸發一次（保留手動暫停與冷卻防重試）
  useEffect(() => {
    if (!ai.enabled || doc.aiAutoPaused || ai.busy || nextAiAction.mode === 'done') return;
    if (autoAttemptedDocsRef.current.has(doc.id)) return;
    const timer = window.setTimeout(() => {
      if (autoAttemptedDocsRef.current.has(doc.id)) return;
      if (handleAiClean({ trigger: 'on-open', fromBlockIndex: nextAiAction.startBlockIndex })) {
        autoAttemptedDocsRef.current.add(doc.id);
        lastAutoBlockRef.current.set(doc.id, currentBlockIndex);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [ai.enabled, doc.id, doc.aiAutoPaused, ai.busy, nextAiAction.mode, nextAiAction.startBlockIndex, currentBlockIndex, handleAiClean]);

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
    if (!nextPendingChunk || segments.busy || segments.missingSource || segments.error) return;
    const key = `${doc.id}:${nextPendingChunk.index}`;
    if (autoChunkRequestedRef.current.has(key)) return;
    if (handleLoadNextChunk()) {
      autoChunkRequestedRef.current.add(key);
    }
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
    handleLoadNextChunk,
  ]);

  // 播放進度靠近目前最後一句（剩餘 <= 15 句，且非剛開書尚未播放）時，自動預載下一個 pending Chunk
  useEffect(() => {
    if (!nextPendingChunk || segments.busy || segments.missingSource || segments.error) return;
    if (playerState.currentIndex === 0 && !isPlaying) return;
    const remaining = doc.sentences.length - playerState.currentIndex;
    if (remaining > 15) return;
    const key = `${doc.id}:${nextPendingChunk.index}`;
    if (autoChunkRequestedRef.current.has(key)) return;
    if (handleLoadNextChunk()) {
      autoChunkRequestedRef.current.add(key);
    }
  }, [
    doc.id,
    doc.sentences.length,
    playerState.currentIndex,
    isPlaying,
    nextPendingChunk,
    segments.busy,
    segments.missingSource,
    segments.error,
    handleLoadNextChunk,
  ]);

  // 播放進度或捲動靠近未整理區段時，自動續跑下一安全 Decision AI 視窗（去重防連鎖／防失敗重打）
  useEffect(() => {
    if (!ai.enabled || doc.aiAutoPaused || ai.busy || nextAiAction.mode === 'done') {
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
      mode.kind === 'read' &&
      nextAiAction.startBlockIndex <= visibleEnd + 15 &&
      lastAutoAiStartRef.current.get(doc.id) !== nextAiAction.startBlockIndex;

    if (!playbackNear && !scrollNear) return;
    if (handleAiClean({ trigger: 'near-playback', fromBlockIndex: nextAiAction.startBlockIndex })) {
      lastAutoAiStartRef.current.set(doc.id, nextAiAction.startBlockIndex);
      if (playbackNear) lastAutoBlockRef.current.set(doc.id, currentBlockIndex);
    }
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
    handleAiClean,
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
      setMode({ kind: 'read' });
    } else {
      setMode({ kind: 'edit' });
    }
  }

  function handleToggleScriptMode() {
    setSelectedEdit(null);
    setMode((prev) => (prev.kind === 'script' ? { kind: 'read' } : { kind: 'script' }));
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
      playback.onPlaySentence(first.pos);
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
    propsRef.current.editing.onSaveLexiconEntry(entry);
    setFixSentenceId(null);
    setFixDraft({ match: '', action: 'replace', value: '' });
  }, []);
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
        onBack={props.onBack}
        onToggleToc={() => setTocOpen((v) => !v)}
        onToggleScript={handleToggleScriptMode}
        onToggleEdit={handleToggleEditMode}
        onOpenSettings={props.onOpenSettings}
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
            onChangeReadingOption={editing.onChangeReadingOption}
            onChangeCategory={editing.onChangeCategory}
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
            onDismiss={editing.onDismissPuaBanner}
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
              onConfirm={confirmReviewBlock}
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
              tierLabel={TIER_LABELS[activeTier]}
              exceedsQuota={exceedsQuota}
              selectedEdit={selectedEdit}
              onSelectEdit={setSelectedEdit}
              onPlaySentence={handleScriptPlaySentence}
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
              {visibleBlocks.map((block) =>
                editMode ? (
                  <EditBlock
                    key={`${doc.id}:${block.id}`}
                    block={block}
                    isCurrentBlock={block.id === currentSentence?.blockId}
                    needsReview={reviewIdSet.has(block.id)}
                    isFocusedReview={reviewBlock?.id === block.id}
                    canDelete={doc.blocks.length > 1}
                    onUpdateBlock={updateBlock}
                    onConfirmReview={confirmReviewBlock}
                    onBlockEdit={handleBlockEdit}
                    registerBlockRef={registerBlockRef}
                  />
                ) : (
                  <ReaderBlock
                    key={`${doc.id}:${block.id}`}
                    block={block}
                    sentences={sentencesByBlock.get(block.id)}
                    activeSentencePos={
                      block.id === currentSentence?.blockId ? playerState.currentIndex : -1
                    }
                    skipped={
                      block.role === 'noise' ||
                      !isBlockIncludedByPolicy(block, rolePolicy) ||
                      rolePolicy[block.role] === 'skip'
                    }
                    expanded={expandedSkipped.has(block.id)}
                    onToggleSkipped={toggleSkippedPeek}
                    onPlaySentence={handlePlaySentence}
                    registerBlockRef={registerBlockRef}
                    registerSentenceRef={registerSentenceRef}
                  />
                ),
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
                  totalCount={doc.segments?.length ?? 0}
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
        onClose={() => setPuaOpen(false)}
        onApply={editing.onApplyGlyphMap}
        onRequestReupload={() => {
          setPuaOpen(false);
          reuploadInputRef.current?.click();
        }}
      />

      <div ref={playerRef}>
        <MiniPlayer
          state={playerState}
          totalSentences={doc.sentences.length}
          onTogglePlay={playback.onTogglePlay}
          onPrev={playback.onPrev}
          onNext={playback.onNext}
          onRateChange={playback.onRateChange}
          onSleepTimerChange={playback.onSleepTimerChange}
          onDismissError={playback.onDismissError}
        />
      </div>
    </div>
  );
}
