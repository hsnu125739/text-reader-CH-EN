/**
 * 書架匯出/匯入對話框（S8，C-163/C-164）：呈現與檔案挑選/下載在此，
 * 序列化/驗證/寫入在 app/library-transfer＋repository（App 組裝）。
 * UI 明示（Q-16）：匯出不含原始檔與音訊快取，音訊重新合成花 TTS 額度。
 * 匯入兩段式（使用者 2027-01-01 新指示，取代 D-07 另存新 id）：
 * 選檔驗證→書目勾選清單（預設全選）→只匯入勾選的書，同 id 按書覆蓋，
 * 設定/詞典/範本獨立勾選；取消選擇零異動。
 */
import { useRef, useState } from 'react';
import type {
  LibraryImportPreview,
  LibraryImportSelection,
} from '../app/library-transfer';
import { Dialog } from './Dialog';

export interface LibraryImportReport {
  documentCount: number;
  overwrittenDocumentCount: number;
  revivedDocumentCount: number;
  lexiconCount: number;
  templateCount: number;
  /** F2 隨勾選書寫入的書籤數 */
  bookmarkCount: number;
  /** F3 寫入（新增或勝出）的 PUA 對映數 */
  glyphMapCount: number;
  /** 同鍵異值標記 contested、待手動確認的 PUA 對映數 */
  glyphMapContestedCount: number;
  settingsApplied: boolean;
}

export interface LibraryTransferActions {
  /** 回傳匯出檔名與 JSON 文字（App 讀快照＋序列化） */
  onExportLibrary: () => Promise<{ fileName: string; json: string }>;
  /** 全檔驗證＋書目預覽（失敗 throw；零寫入） */
  onInspectLibraryImport: (file: File) => Promise<LibraryImportPreview>;
  /** 依勾選匯入（失敗 throw，訊息直接顯示） */
  onImportLibrary: (
    file: File,
    selection: LibraryImportSelection,
  ) => Promise<LibraryImportReport>;
}

interface PendingImport {
  file: File;
  preview: LibraryImportPreview;
  selectedIds: ReadonlySet<string>;
  includeSettings: boolean;
  includeLexicon: boolean;
  includeTemplates: boolean;
  includeGlyphMap: boolean;
}

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function LibraryTransferDialog({
  open,
  onClose,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  actions: LibraryTransferActions;
}) {
  const [busy, setBusy] = useState<'export' | 'inspect' | 'import' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingImport | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleExport() {
    setBusy('export');
    setError(null);
    setReport(null);
    try {
      const { fileName, json } = await actions.onExportLibrary();
      const url = URL.createObjectURL(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      link.click();
      // 延遲釋放，避免部分瀏覽器下載尚未開始即失效
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setReport('已匯出書架備份檔。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '匯出失敗，請稍後再試。');
    } finally {
      setBusy(null);
    }
  }

  async function handleInspectFile(file: File) {
    setBusy('inspect');
    setError(null);
    setReport(null);
    setPending(null);
    try {
      const preview = await actions.onInspectLibraryImport(file);
      setPending({
        file,
        preview,
        selectedIds: new Set(preview.books.map((b) => b.id)),
        includeSettings: true,
        includeLexicon: true,
        includeTemplates: true,
        includeGlyphMap: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '匯入失敗，未匯入任何資料。');
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmImport() {
    if (!pending) return;
    setBusy('import');
    setError(null);
    try {
      const result = await actions.onImportLibrary(pending.file, {
        documentIds: pending.selectedIds,
        includeSettings: pending.includeSettings,
        includeLexicon: pending.includeLexicon,
        includeTemplates: pending.includeTemplates,
        includeGlyphMap: pending.includeGlyphMap,
      });
      const notes: string[] = [];
      if (result.overwrittenDocumentCount > 0) {
        notes.push(`覆蓋既有 ${result.overwrittenDocumentCount} 本`);
      }
      if (result.revivedDocumentCount > 0) {
        notes.push(`復活已刪除 ${result.revivedDocumentCount} 本`);
      }
      if (result.glyphMapContestedCount > 0) {
        notes.push(
          `${result.glyphMapContestedCount} 筆造字對映衝突、已停止自動套用待手動確認`,
        );
      }
      if (result.settingsApplied) notes.push('設定已套用備份檔設定');
      setReport(
        `已匯入 ${result.documentCount} 本文件、${result.bookmarkCount} 個書籤、${result.lexiconCount} 筆詞典、${result.templateCount} 筆範本、${result.glyphMapCount} 筆造字對映。${notes.join('；')}`,
      );
      setPending(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '匯入失敗，未匯入任何資料。');
    } finally {
      setBusy(null);
    }
  }

  const overwriteCount = pending
    ? pending.preview.books.filter(
        (b) => pending.selectedIds.has(b.id) && b.overwritesExisting,
      ).length
    : 0;
  const reviveCount = pending
    ? pending.preview.books.filter(
        (b) => pending.selectedIds.has(b.id) && b.revivesDeleted,
      ).length
    : 0;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title="書架備份（匯出／匯入）"
    >
      <div style={{ lineHeight: 1.7 }}>
        <p style={{ marginTop: 0 }}>
          匯出檔包含全部文件的內容與結構、朗讀進度、書籤、設定、詞典、範本與造字對映表，可用於備份或換裝置還原書架。
        </p>
        <div className="alert alert-warn" role="note">
          匯出<strong>不含原始檔</strong>（PDF/EPUB 等原檔）與<strong>音訊快取</strong>：
          還原後若需重新分析或載入未解析段落，須重新上傳原始檔；音訊需重新合成，會花費 TTS 額度。
        </div>
        <p>
          匯入時可勾選要匯入的書（預設全選）：勾選的書若與書架既有文件相同，
          將按書覆蓋該書與其進度、書籤；未勾選的書與其書籤不動。舊版備份無書籤資料時，
          匯入不會動到既有書籤。設定、詞典、範本可獨立勾選，
          未勾選不取代目前資料。檔案損毀或版本不符時不會匯入任何資料。
        </p>
        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
        {report && (
          <div className="alert alert-info" role="status">
            {report}
          </div>
        )}
        {pending && (
          <fieldset style={{ marginTop: 12 }}>
            <legend>
              選擇要匯入的書（備份匯出於 {formatUpdatedAt(pending.preview.exportedAt)}）
            </legend>
            {pending.preview.books.length === 0 && <p>備份中沒有文件。</p>}
            {pending.preview.books.map((book) => (
              <label key={book.id} style={{ display: 'block' }}>
                <input
                  type="checkbox"
                  checked={pending.selectedIds.has(book.id)}
                  disabled={busy !== null}
                  onChange={(e) => {
                    const next = new Set(pending.selectedIds);
                    if (e.target.checked) next.add(book.id);
                    else next.delete(book.id);
                    setPending({ ...pending, selectedIds: next });
                  }}
                />{' '}
                {book.title}（{book.sentenceCount} 句
                {book.bookmarkCount !== null && `、${book.bookmarkCount} 個書籤`}
                ，更新於 {formatUpdatedAt(book.updatedAt)}）
                {book.overwritesExisting && <strong>［將覆蓋現有書］</strong>}
                {book.revivesDeleted && <strong>［已刪除，將復活］</strong>}
              </label>
            ))}
            <label style={{ display: 'block', marginTop: 8 }}>
              <input
                type="checkbox"
                checked={pending.includeSettings}
                disabled={busy !== null}
                onChange={(e) =>
                  setPending({ ...pending, includeSettings: e.target.checked })
                }
              />{' '}
              設定（取代目前設定）
            </label>
            <label style={{ display: 'block' }}>
              <input
                type="checkbox"
                checked={pending.includeLexicon}
                disabled={busy !== null}
                onChange={(e) =>
                  setPending({ ...pending, includeLexicon: e.target.checked })
                }
              />{' '}
              詞典（{pending.preview.lexiconCount} 筆，同 id 覆蓋）
            </label>
            <label style={{ display: 'block' }}>
              <input
                type="checkbox"
                checked={pending.includeTemplates}
                disabled={busy !== null}
                onChange={(e) =>
                  setPending({ ...pending, includeTemplates: e.target.checked })
                }
              />{' '}
              範本（{pending.preview.templateCount} 筆，同 id 覆蓋）
            </label>
            {pending.preview.glyphMapCount !== null && (
              <label style={{ display: 'block' }}>
                <input
                  type="checkbox"
                  checked={pending.includeGlyphMap}
                  disabled={busy !== null}
                  onChange={(e) =>
                    setPending({ ...pending, includeGlyphMap: e.target.checked })
                  }
                />{' '}
                造字對映表（{pending.preview.glyphMapCount} 筆，合併不覆蓋既有確認）
              </label>
            )}
            {(overwriteCount > 0 || reviveCount > 0) && (
              <div className="alert alert-warn" role="note">
                {overwriteCount > 0 &&
                  `將覆蓋 ${overwriteCount} 本現有書（進度以備份為準）。`}
                {reviveCount > 0 && `將復活 ${reviveCount} 本已刪除的書。`}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy !== null}
                onClick={() => void handleConfirmImport()}
              >
                {busy === 'import'
                  ? '匯入中…'
                  : `匯入勾選的 ${pending.selectedIds.size} 本書`}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy !== null}
                onClick={() => setPending(null)}
              >
                取消選擇
              </button>
            </div>
          </fieldset>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null}
            data-autofocus
            onClick={() => void handleExport()}
          >
            {busy === 'export' ? '匯出中…' : '匯出書架備份'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={() => fileInputRef.current?.click()}
          >
            {busy === 'inspect' ? '驗證中…' : '匯入書架備份'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            aria-label="選擇書架備份檔"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void handleInspectFile(file);
            }}
          />
        </div>
      </div>
    </Dialog>
  );
}
