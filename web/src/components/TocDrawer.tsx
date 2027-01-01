import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { DocumentRecord } from '@reader/shared';
import { getDisplayHeadingLevel, isNavigableHeading } from '../core/speech';
import { IconClose } from './icons';

interface TocDrawerProps {
  id: string;
  open: boolean;
  isWide: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  inertTargets: Array<RefObject<HTMLElement | null>>;
  onClose: () => void;
  doc: DocumentRecord;
  currentBlockId: string | null;
  onJumpToBlock: (blockId: string) => void;
}

const FALLBACK_OPEN_CLASS = 'toc-drawer--fallback-open';
const CLOSING_CLASS = 'toc-drawer--closing';

function supportsPopover(): boolean {
  return typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function TocDrawer({
  id,
  open,
  isWide,
  triggerRef,
  inertTargets,
  onClose,
  doc,
  currentBlockId,
  onJumpToBlock,
}: TocDrawerProps) {
  const titleId = useId();
  const drawerRef = useRef<HTMLElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const onCloseRef = useRef(onClose);
  const inertTargetsRef = useRef(inertTargets);
  // ref 紀律（S5）：render 期不寫 ref，effect 同步最新 props
  useEffect(() => {
    onCloseRef.current = onClose;
    inertTargetsRef.current = inertTargets;
  });
  const closeTimerRef = useRef<number | null>(null);
  const isClosingRef = useRef(false);
  const dragRef = useRef<{ id: number; startX: number; startY: number; active: boolean } | null>(
    null,
  );

  const setBackgroundInert = useCallback((value: boolean) => {
    for (const target of inertTargetsRef.current) {
      if (target.current) target.current.inert = value;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const hideDrawerLayer = useCallback(
    (drawer: HTMLElement) => {
      clearCloseTimer();
      drawer.classList.remove(CLOSING_CLASS);
      if (supportsPopover() && typeof drawer.hidePopover === 'function') {
        if (drawer.matches(':popover-open')) drawer.hidePopover();
      } else {
        drawer.classList.remove(FALLBACK_OPEN_CLASS);
      }
      if (sheetRef.current) {
        sheetRef.current.style.transition = '';
        sheetRef.current.style.translate = '';
      }
      drawer.removeAttribute('aria-modal');
      setBackgroundInert(false);
      isClosingRef.current = false;
      dragRef.current = null;
    },
    [clearCloseTimer, setBackgroundInert],
  );

  const finishClose = useCallback(() => {
    const drawer = drawerRef.current;
    if (!drawer || !drawer.hasAttribute('aria-modal')) return;
    hideDrawerLayer(drawer);
    triggerRef.current?.focus({ preventScroll: true });
    onCloseRef.current();
  }, [hideDrawerLayer, triggerRef]);

  const requestCloseSheet = useCallback(() => {
    const drawer = drawerRef.current;
    if (!drawer || !drawer.hasAttribute('aria-modal') || isClosingRef.current) return;
    isClosingRef.current = true;
    // 立即同步 React open 狀態為 false，避免關閉動畫期間與外部 toggle 競態
    onCloseRef.current();
    if (!supportsPopover() || prefersReducedMotion()) {
      finishClose();
      return;
    }
    drawer.classList.add(CLOSING_CLASS);
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      finishClose();
    }, 190);
  }, [clearCloseTimer, finishClose]);

  // 窄螢幕模式：管理 popover 屬性、點外區關閉、Escape 與 transitionend
  useEffect(() => {
    const drawer = drawerRef.current;
    const sheet = sheetRef.current;
    if (!drawer || !sheet) return;

    if (isWide) {
      drawer.removeAttribute('popover');
      hideDrawerLayer(drawer);
      return;
    }

    drawer.setAttribute('popover', 'manual');

    const onDrawerClick = (event: MouseEvent) => {
      if (!sheet.contains(event.target as Node)) {
        requestCloseSheet();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drawer.hasAttribute('aria-modal')) {
        event.preventDefault();
        requestCloseSheet();
      }
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === sheet && event.propertyName === 'translate' && isClosingRef.current) {
        finishClose();
      }
    };

    drawer.addEventListener('click', onDrawerClick);
    document.addEventListener('keydown', onKeyDown);
    sheet.addEventListener('transitionend', onTransitionEnd);

    return () => {
      drawer.removeEventListener('click', onDrawerClick);
      document.removeEventListener('keydown', onKeyDown);
      sheet.removeEventListener('transitionend', onTransitionEnd);
      hideDrawerLayer(drawer);
    };
  }, [isWide, finishClose, hideDrawerLayer, requestCloseSheet]);

  // 窄螢幕模式：依 open prop 開啟或觸發滑出關閉
  useEffect(() => {
    if (isWide) return;
    const drawer = drawerRef.current;
    if (!drawer) return;

    if (open) {
      const wasClosed = !drawer.hasAttribute('aria-modal');
      clearCloseTimer();
      isClosingRef.current = false;
      drawer.classList.remove(CLOSING_CLASS);
      if (sheetRef.current) {
        sheetRef.current.style.transition = '';
        sheetRef.current.style.translate = '';
      }
      if (supportsPopover() && typeof drawer.showPopover === 'function') {
        if (!drawer.matches(':popover-open')) drawer.showPopover();
      } else {
        drawer.classList.add(FALLBACK_OPEN_CLASS);
      }
      setBackgroundInert(true);
      drawer.setAttribute('aria-modal', 'true');
      if (wasClosed) {
        closeBtnRef.current?.focus({ preventScroll: true });
      }
    } else if (drawer.hasAttribute('aria-modal')) {
      requestCloseSheet();
    }
  }, [open, isWide, clearCloseTimer, setBackgroundInert, requestCloseSheet]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isWide || isClosingRef.current || !event.isPrimary) return;
    dragRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || !sheet || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.active) {
      if (dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        drag.active = true;
        sheet.style.transition = 'none';
      } else {
        return;
      }
    }
    sheet.style.translate = `${Math.min(0, dx)}px 0`;
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.startX;
    const wasActive = drag.active;
    dragRef.current = null;
    if (sheet) {
      sheet.style.transition = '';
      sheet.style.translate = '';
    }
    if (wasActive && dx < -72) {
      requestCloseSheet();
    }
  };

  const headings = doc.blocks.filter(
    (b) => !b.skipped && isNavigableHeading(b),
  );

  // Determine active heading: the last heading whose order <= current block's order
  const currentOrder = currentBlockId
    ? (doc.blocks.find((b) => b.id === currentBlockId)?.order ?? -1)
    : -1;
  let activeHeadingId: string | null = null;
  for (const h of headings) {
    if (h.order <= currentOrder) activeHeadingId = h.id;
  }

  const handleCloseClick = () => {
    if (isWide) onClose();
    else requestCloseSheet();
  };

  return (
    <aside
      ref={drawerRef}
      id={id}
      className={isWide ? 'toc-drawer toc-drawer--sidebar' : 'toc-drawer toc-drawer--sheet'}
      hidden={isWide ? !open : undefined}
      role={isWide ? undefined : 'dialog'}
      aria-label={isWide ? '章節目錄' : undefined}
      aria-labelledby={isWide ? undefined : titleId}
      {...(isWide ? {} : ({ popover: 'manual' } as Record<string, string>))}
    >
      <div
        ref={sheetRef}
        className="toc-drawer-sheet"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        <div className="dialog-header">
          <h2 id={titleId} className="dialog-title">章節目錄</h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={handleCloseClick}
            aria-label="關閉章節目錄"
          >
            <IconClose />
          </button>
        </div>
        <div className="dialog-body">
          {headings.length === 0 ? (
            <p className="field-hint">
              目前文章沒有偵測到標題。可在「編輯／跳過」模式中手動將段落設為標題。
            </p>
          ) : (
            <nav aria-label="章節目錄">
              <ul className="toc-list">
                {headings.map((h) => {
                  const isActive = h.id === activeHeadingId;
                  return (
                    <li key={h.id}>
                      <button
                        type="button"
                        className={`toc-item toc-item--${h.role}${isActive ? ' toc-item--active' : ''}`}
                        data-level={getDisplayHeadingLevel(h)}
                        aria-current={isActive ? 'location' : undefined}
                        onClick={() => {
                          onJumpToBlock(h.id);
                          if (!isWide) requestCloseSheet();
                        }}
                      >
                        {h.text}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
          )}
        </div>
      </div>
    </aside>
  );
}
