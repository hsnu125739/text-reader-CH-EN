/**
 * Reader 工具列群（S5 自 ReaderView 拆出）：頂部列、模式子工具列（編輯／閱讀選項）、
 * 文件層級提示（圖片頁／unmatched／AI notice）。純呈現＋意圖回呼。
 */
import type { RefObject } from 'react';
import {
  DOC_CATEGORIES,
  DOC_CATEGORY_LABELS,
  type DocCategory,
  type DocumentRecord,
} from '@reader/shared';
import { getDistinctDocCategories } from '../../core/rule-registry';
import { describeUnmatchedOverride } from '../../core/reanalyze';
import {
  getReadingOption,
  type ReadingOption,
} from '../../core/speech';
import type { ReaderSettingsSlice } from '../../types/settings';
import { IconBack, IconBookmark, IconDownload, IconEdit, IconFileText, IconList, IconSearch, IconSettings, IconSparkle } from '../icons';
import type { ReaderAiProps, ReaderModeState } from './types';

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

function formatCategoryBadge(doc: DocumentRecord): string {
  const label = DOC_CATEGORY_LABELS[doc.category ?? 'prose'];
  const source = doc.categorySource ?? doc.analysis?.categorySource;
  const conf = doc.categoryConfidence ?? doc.analysis?.categoryConfidence;
  if (source === 'ai' && conf !== undefined) {
    return `${label} · AI ${Math.round(conf * 100)}%`;
  }
  if (source === 'ai') return `${label} · AI`;
  if (source === 'fingerprint') return `${label} · 範本沿用`;
  if (source === 'rule') return `${label} · 規則判定`;
  if (source === 'user') return `${label} · 手動`;
  return label;
}

interface ReaderTopBarProps {
  headerRef: RefObject<HTMLElement | null>;
  tocBtnRef: RefObject<HTMLButtonElement | null>;
  tocId: string;
  tocOpen: boolean;
  title: string;
  mode: ReaderModeState;
  onBack: () => void;
  onToggleToc: () => void;
  onToggleScript: () => void;
  onToggleEdit: () => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  bookmarksOpen: boolean;
  onToggleBookmarks: () => void;
  preloadOpen: boolean;
  onTogglePreload: () => void;
  onOpenSettings: () => void;
}

export function ReaderTopBar({
  headerRef,
  tocBtnRef,
  tocId,
  tocOpen,
  title,
  mode,
  onBack,
  onToggleToc,
  onToggleScript,
  onToggleEdit,
  searchOpen,
  onToggleSearch,
  bookmarksOpen,
  onToggleBookmarks,
  preloadOpen,
  onTogglePreload,
  onOpenSettings,
}: ReaderTopBarProps) {
  const editMode = mode.kind === 'edit';
  const scriptMode = mode.kind === 'script';
  return (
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
          onClick={onToggleToc}
          aria-label="章節目錄"
          aria-expanded={tocOpen}
          aria-controls={tocId}
          title={tocOpen ? '收合章節目錄' : '開啟章節目錄'}
        >
          <IconList />
        </button>
        <h1 className="topbar-title">{title}</h1>
      </div>
      <div className="topbar-actions">
        <button
          type="button"
          className={`btn btn-icon${searchOpen ? ' btn-active' : ' btn-ghost'}`}
          onClick={onToggleSearch}
          aria-label="文件內搜尋"
          aria-expanded={searchOpen}
          title="文件內搜尋（Ctrl+F）"
        >
          <IconSearch width={18} height={18} />
        </button>
        <button
          type="button"
          className={`btn btn-icon${bookmarksOpen ? ' btn-active' : ' btn-ghost'}`}
          onClick={onToggleBookmarks}
          aria-label="文件內書籤"
          aria-expanded={bookmarksOpen}
          title="書籤：加於目前句、清單跳轉"
        >
          <IconBookmark width={18} height={18} />
        </button>
        <button
          type="button"
          className={`btn btn-icon${preloadOpen ? ' btn-active' : ' btn-ghost'}`}
          onClick={onTogglePreload}
          aria-label="離線預載"
          aria-expanded={preloadOpen}
          title="離線預載：預先合成音訊進快取（先估算額度）"
        >
          <IconDownload width={18} height={18} />
        </button>
        <button
          type="button"
          className={`btn btn-sm${scriptMode ? ' btn-active' : ' btn-ghost'}`}
          onClick={onToggleScript}
          aria-pressed={scriptMode}
          title="朗讀稿預覽與字元估算"
        >
          <IconFileText width={16} height={16} />
          <span className="hide-xs">朗讀稿</span>
        </button>
        <button
          type="button"
          className={`btn btn-sm${editMode ? ' btn-active' : ' btn-ghost'}`}
          onClick={onToggleEdit}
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
  );
}

interface ReaderSubToolbarProps {
  doc: DocumentRecord;
  mode: ReaderModeState;
  settings: ReaderSettingsSlice;
  optionCategory: DocCategory;
  commonOptions: ReadingOption[];
  categoryOptions: ReadingOption[];
  isSkimMode: boolean;
  ai: ReaderAiProps;
  nextAiAction: { mode: string; label: string; remainingCount: number; startBlockIndex: number };
  reviewCount: number;
  reviewOpen: boolean;
  onChangeReadingOption: (id: string, value: boolean | string) => void;
  onChangeCategory: (category: DocCategory) => void;
  onToggleReview: () => void;
}

export function ReaderSubToolbar({
  doc,
  mode,
  settings,
  optionCategory,
  commonOptions,
  categoryOptions,
  isSkimMode,
  ai,
  nextAiAction,
  reviewCount,
  reviewOpen,
  onChangeReadingOption,
  onChangeCategory,
  onToggleReview,
}: ReaderSubToolbarProps) {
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

  const renderOptionControl = (opt: ReadingOption, disabled = false, disabledReason?: string) => {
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
  };

  if (mode.kind === 'edit') {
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
          <button type="button" className="btn btn-sm" onClick={ai.onRestoreRules}>
            還原規則判斷
          </button>
        )}
        {ai.enabled ? (
          nextAiAction.mode !== 'done' ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={ai.busy}
              onClick={() => ai.onClean({ trigger: 'manual', fromBlockIndex: nextAiAction.startBlockIndex })}
              title={`剩餘 ${nextAiAction.remainingCount} 個待整理區塊（依 50K TPM 安全分段執行）`}
            >
              <IconSparkle width={15} height={15} />
              {ai.busy ? 'AI 整理中…' : nextAiAction.label}
            </button>
          ) : (
            <span className="badge">本篇 AI 已整理完畢</span>
          )
        ) : (
          <span className="badge">AI 整理已關閉（僅通用規則）</span>
        )}
        {doc.previousSnapshot && (
          <button type="button" className="btn btn-sm" onClick={ai.onRestorePreviousSnapshot}>
            還原上一版分析
          </button>
        )}
        {reviewCount > 0 && (
          <button
            type="button"
            className={`btn btn-sm${reviewOpen ? ' btn-active' : ''}`}
            aria-expanded={reviewOpen}
            onClick={onToggleReview}
          >
            待確認 {reviewCount} 處
          </button>
        )}
        {ai.enabled && nextAiAction.mode !== 'done' && (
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
        {ai.busy && <span className="badge badge-accent">AI 整理中…</span>}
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
}

interface ReaderNoticesProps {
  doc: DocumentRecord;
  mode: ReaderModeState;
  ai: ReaderAiProps;
}

export function ReaderNotices({ doc, mode, ai }: ReaderNoticesProps) {
  return (
    <>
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
      {doc.unmatchedOverrides && doc.unmatchedOverrides.length > 0 && (
        <div className="reader-toolbar-sub">
          <div
            className="alert alert-warn"
            style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 0 }}
            role="status"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong>重新分析後有 {doc.unmatchedOverrides.length} 筆手動修正未能自動對應</strong>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={ai.onDismissUnmatchedOverrides}
              >
                清除提示
              </button>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.84rem' }}>
              {doc.unmatchedOverrides.map((item) => (
                <li key={item.anchor}>
                  <span style={{ color: 'var(--text-muted)' }}>原段開頭「{item.preview}」：</span>
                  {describeUnmatchedOverride(item)}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {ai.notice && (mode.kind === 'edit' || ai.notice.type === 'error') && (
        <div className="reader-toolbar-sub">
          <div
            className={`alert ${ai.notice.type === 'error' ? 'alert-error' : 'alert-info'}`}
            style={{ width: '100%', display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 0 }}
            role={ai.notice.type === 'error' ? 'alert' : 'status'}
          >
            <span>{ai.notice.message}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={ai.onDismissNotice}>
              關閉
            </button>
          </div>
        </div>
      )}
    </>
  );
}
