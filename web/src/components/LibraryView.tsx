import { useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  CURRENT_PIPELINE_VERSION,
  DOC_CATEGORY_LABELS,
  type DocumentRecord,
  type ImportProgress,
  type MixedLangMode,
  type SourceFormat,
  type TemplateFingerprintRecord,
} from '@reader/shared';
import { classifyDocument, classifyDocumentPages, fetchUrl } from '../api/client';
import {
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedTextAsync,
  type DocumentClassifier,
  type DocumentPagesClassifier,
} from '../core/pipeline';
import { getDistinctDocCategories } from '../core/rule-registry';
import { matchTemplate } from '../core/templates';
import { Dialog } from './Dialog';
import { IconMoon, IconPlus, IconSettings, IconSun, IconTrash } from './icons';

const FORMAT_LABELS: Record<SourceFormat, string> = {
  txt: 'TXT',
  md: 'MD',
  pdf: 'PDF',
  docx: 'DOCX',
  epub: 'EPUB',
  gdoc: 'Google Docs',
  url: '網頁',
  paste: '貼上文字',
};

const LAYOUT_LABELS = {
  horizontal: '橫排',
  vertical: '直排偵測',
  mixed: '直橫混排',
} as const;

type ImportTab = 'paste' | 'file' | 'url';

export interface RawSourceInput {
  format: SourceFormat;
  data: Blob | string;
  fileName?: string;
  sourceRef?: string;
  mimeType?: string;
}

interface LibraryViewProps {
  docs: DocumentRecord[];
  templates: TemplateFingerprintRecord[];
  cachedDocIds: Set<string>;
  theme: 'paper' | 'dark';
  aiAssistEnabled: boolean;
  perPageClassify: boolean;
  saveSourceLocally: boolean;
  templateFingerprintEnabled: boolean;
  mixedLangMode: MixedLangMode;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenDoc: (doc: DocumentRecord) => void | Promise<void>;
  onImportComplete: (doc: DocumentRecord, rawSource?: RawSourceInput) => Promise<DocumentRecord>;
  onReanalyzeDoc: (doc: DocumentRecord) => Promise<void>;
  onDeleteDoc: (id: string) => Promise<void>;
}

function formatRemaining(doc: DocumentRecord): string {
  const total = doc.sentences.length > 0 ? doc.sentences.length : (doc.totalSentencesCount ?? 0);
  if (doc.sentences.length === 0 && total > 0) {
    if (doc.totalEstimatedSeconds <= 0) return '已完成';
    const ratio = Math.max(0, 1 - (doc.lastSentenceIndex + 1) / total);
    const estSec = doc.totalEstimatedSeconds * ratio;
    if (estSec <= 0) return '剩餘 < 1 分鐘';
    const estMins = Math.ceil(estSec / 60);
    if (estMins < 60) return `剩餘約 ${estMins} 分鐘`;
    return `剩餘約 ${Math.floor(estMins / 60)} 小時 ${estMins % 60} 分`;
  }
  const remaining = doc.sentences
    .slice(doc.lastSentenceIndex)
    .reduce((sum, s) => sum + s.estimatedSeconds, 0);
  const mins = Math.max(0, Math.ceil(remaining / 60));
  if (remaining <= 0) return '已完成';
  if (mins < 1) return '剩餘 < 1 分鐘';
  if (mins < 60) return `剩餘約 ${mins} 分鐘`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `剩餘約 ${h} 小時 ${m} 分`;
}

export function LibraryView({
  docs,
  templates,
  cachedDocIds,
  theme,
  aiAssistEnabled,
  perPageClassify,
  saveSourceLocally,
  templateFingerprintEnabled,
  mixedLangMode,
  onToggleTheme,
  onOpenSettings,
  onOpenDoc,
  onImportComplete,
  onReanalyzeDoc,
  onDeleteDoc,
}: LibraryViewProps) {
  const [importOpen, setImportOpen] = useState(false);
  const [tab, setTab] = useState<ImportTab>('paste');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DocumentRecord | null>(null);
  const [reanalyzingId, setReanalyzingId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function resetImportState() {
    setError(null);
    setProgress(null);
    setBusy(false);
  }

  function openImport() {
    resetImportState();
    setImportOpen(true);
  }

  async function finalizeImport(doc: DocumentRecord, rawSource?: RawSourceInput) {
    const savedDoc = await onImportComplete(doc, rawSource);
    setPasteTitle('');
    setPasteText('');
    setUrlInput('');
    setImportOpen(false);
    resetImportState();
    onOpenDoc(savedDoc);
  }

  const classifier: DocumentClassifier | undefined = aiAssistEnabled
    ? classifyDocument
    : undefined;

  // 即使未開啟逐頁分類，仍提供 classifyPages 供低信心多頁 PDF 自適應升級
  const pageClassifier: DocumentPagesClassifier | undefined = aiAssistEnabled
    ? classifyDocumentPages
    : undefined;

  const templateMatcher = templateFingerprintEnabled
    ? (cand: { sourceKind: 'pdf' | 'url'; name: string; signature: Record<string, unknown> }) =>
        matchTemplate(cand, templates)
    : undefined;

  async function handlePasteSubmit(e: FormEvent) {
    e.preventDefault();
    if (!pasteText.trim()) {
      setError('請貼上要朗讀的文字內容');
      return;
    }
    setBusy(true);
    setError(null);
    if (aiAssistEnabled) {
      setProgress({ stage: 'analyzing', message: '正在辨識文件類別…' });
    }
    try {
      const doc = await parsePastedTextAsync(pasteText, pasteTitle.trim() || undefined, {
        classify: classifier,
        mixedLangMode,
      });
      await finalizeImport(doc, { format: 'paste', data: pasteText });
    } catch (err) {
      setError(err instanceof Error ? err.message : '文字解析失敗');
      setBusy(false);
      setProgress(null);
    }
  }

  async function handleFile(file: File) {
    setBusy(true);
    setError(null);
    setProgress({ stage: 'reading', message: `正在讀取 ${file.name}…` });
    try {
      const doc = await parseLocalFile(file, (p) => setProgress(p), {
        classify: classifier,
        classifyPages: pageClassifier,
        perPageClassify,
        matchTemplate: templateMatcher,
        mixedLangMode,
      });
      await finalizeImport(doc, {
        format: doc.sourceFormat,
        data: file,
        fileName: file.name,
        ...(file.type ? { mimeType: file.type } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '檔案解析失敗');
      setBusy(false);
      setProgress(null);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) void handleFile(file);
  }

  async function handleUrlSubmit(e: FormEvent) {
    e.preventDefault();
    const url = urlInput.trim();
    if (!url) {
      setError('請輸入公開網頁或 Google Docs 連結');
      return;
    }
    setBusy(true);
    setError(null);
    setProgress({ stage: 'reading', message: '正在擷取網頁內容…' });
    try {
      const res = await fetchUrl(url);
      setProgress({
        stage: 'parsing',
        message: aiAssistEnabled ? '正在辨識類別並抽取正文…' : '正在抽取正文並去噪…',
      });
      const doc = await parseFetchedHtmlAsync(res.html, res.sourceFormat, res.finalUrl, {
        classify: classifier,
        matchTemplate: templateMatcher,
        mixedLangMode,
      });
      await finalizeImport(doc, {
        format: res.sourceFormat,
        data: res.html,
        sourceRef: res.finalUrl,
        mimeType: 'text/html;charset=utf-8',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '連結匯入失敗');
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <>
      <header className="topbar">
        <h1 className="topbar-title">文字朗讀器</h1>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? '切換米白紙質主題' : '切換深色夜間主題'}
          >
            {theme === 'dark' ? <IconSun /> : <IconMoon />}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onOpenSettings}
            aria-label="設定與額度"
          >
            <IconSettings />
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openImport}>
            <IconPlus width={16} height={16} />
            匯入
          </button>
        </div>
      </header>

      <main className="library-main">
        {docs.length === 0 ? (
          <section className="library-empty">
            <p>書架目前是空的，匯入文章、書籍或貼上文字即可開始朗讀。</p>
            <button type="button" className="btn btn-primary" onClick={openImport}>
              <IconPlus width={18} height={18} />
              匯入第一篇文章
            </button>
          </section>
        ) : (
          <div className="doc-grid">
            {docs.map((doc) => {
              const total =
                doc.sentences.length > 0 ? doc.sentences.length : (doc.totalSentencesCount ?? 0);
              const pct = total > 0 ? Math.min(100, ((doc.lastSentenceIndex + 1) / total) * 100) : 0;
              const isCached = cachedDocIds.has(doc.id);
              return (
                <article className="doc-card" key={doc.id}>
                  <div className="doc-card-head">
                    <button
                      type="button"
                      className="doc-card-title"
                      onClick={() => onOpenDoc(doc)}
                    >
                      {doc.title}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      aria-label={`刪除 ${doc.title}`}
                      onClick={() => setDeleteTarget(doc)}
                    >
                      <IconTrash width={17} height={17} />
                    </button>
                  </div>

                  <div className="badge-row">
                    <span className="badge">{FORMAT_LABELS[doc.sourceFormat]}</span>
                    {doc.category && (
                      <span className="badge">
                        {getDistinctDocCategories(doc).length > 1
                          ? '多類別混排'
                          : DOC_CATEGORY_LABELS[doc.category]}
                      </span>
                    )}
                    {doc.sourceFormat === 'pdf' && (
                      <span className="badge badge-accent">{LAYOUT_LABELS[doc.detectedLayout]}</span>
                    )}
                    {isCached && <span className="badge badge-accent">離線可聽</span>}
                    {doc.aiCleaned && <span className="badge">AI 已整理</span>}
                    {(doc.analysis?.pipelineVersion ?? 0) < CURRENT_PIPELINE_VERSION && (
                      <>
                        <span className="badge">有較新解析版本可用</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={reanalyzingId === doc.id}
                          onClick={async () => {
                            setReanalyzingId(doc.id);
                            try {
                              await onReanalyzeDoc(doc);
                            } finally {
                              setReanalyzingId(null);
                            }
                          }}
                        >
                          {reanalyzingId === doc.id ? '分析中…' : '重新分析'}
                        </button>
                      </>
                    )}
                  </div>

                  <div>
                    <progress className="app-progress" max={100} value={pct}>
                      {pct.toFixed(0)}%
                    </progress>
                    <div className="doc-meta" style={{ marginTop: 4 }}>
                      <span>
                        進度 {total > 0 ? `${doc.lastSentenceIndex + 1} / ${total} 句` : '0 句'}
                      </span>
                      <span>{formatRemaining(doc)}</span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>

      <Dialog
        open={importOpen}
        onClose={() => {
          if (!busy) setImportOpen(false);
        }}
        title="匯入內容"
      >
        <div className="tabs" role="tablist" aria-label="匯入方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'paste'}
            className={`tab${tab === 'paste' ? ' tab-active' : ''}`}
            onClick={() => { setTab('paste'); setError(null); }}
          >
            貼上文字
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'file'}
            className={`tab${tab === 'file' ? ' tab-active' : ''}`}
            onClick={() => { setTab('file'); setError(null); }}
          >
            檔案匯入
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'url'}
            className={`tab${tab === 'url' ? ' tab-active' : ''}`}
            onClick={() => { setTab('url'); setError(null); }}
          >
            公開連結
          </button>
        </div>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        {progress && (
          <div className="alert alert-info" role="status">
            {progress.message}
            {progress.current !== undefined && progress.total !== undefined
              ? ` (${progress.current}/${progress.total})`
              : ''}
          </div>
        )}

        {tab === 'paste' && (
          <form onSubmit={handlePasteSubmit}>
            <div className="field">
              <label htmlFor="paste-title" className="field-label">標題（選填）</label>
              <input
                id="paste-title"
                className="input"
                type="text"
                placeholder="自動從首行擷取"
                value={pasteTitle}
                onChange={(e) => setPasteTitle(e.target.value)}
                disabled={busy}
              />
            </div>
            <div className="field">
              <label htmlFor="paste-text" className="field-label">內容</label>
              <textarea
                id="paste-text"
                className="textarea"
                placeholder="貼上繁中、簡中或英文文章，支援簡易標題行（如「第一章 導論」、「一、背景」）…"
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                disabled={busy}
                autoFocus
                data-autofocus
              />
            </div>
            <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy}>
              {busy ? '解析中…' : '匯入並閱讀'}
            </button>
          </form>
        )}

        {tab === 'file' && (
          <div>
            <div
              className={`dropzone${dragging ? ' dropzone-active' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <p>拖放檔案到此處，或點擊選擇檔案</p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.pdf,.docx,.doc,.epub"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleFile(file);
                }}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                {busy ? '解析中…' : '選擇本機檔案'}
              </button>
            </div>
            <p className="field-hint" style={{ marginTop: 10 }}>
              支援：<code>.txt</code>（UTF-8 / Big5）、<code>.md</code>、<code>.pdf</code>（文字型，自動辨識直／橫排）、<code>.docx</code>、<code>.epub</code>。檔案完全於瀏覽器端解析，不會上傳至伺服器。
            </p>
            {!saveSourceLocally && (
              <div className="alert alert-warn" style={{ marginTop: 10 }} role="note">
                目前未開啟「保存原始檔」：若文章較長，下次重新開啟頁面後可能無法載入尚未解析的後續內容（屆時可重新上傳同一檔案接續）。可在「設定 → 進階設定 → 本機儲存與管理」開啟。
              </div>
            )}
          </div>
        )}

        {tab === 'url' && (
          <form onSubmit={handleUrlSubmit}>
            <div className="field">
              <label htmlFor="url-input" className="field-label">網頁或 Google Docs 連結</label>
              <input
                id="url-input"
                className="input"
                type="url"
                placeholder="https://..."
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                disabled={busy}
                autoFocus
                data-autofocus
              />
              <p className="field-hint">
                匯入 Google Docs 時，請先將分享權限設為「知道連結的任何人可檢視」。
              </p>
            </div>
            <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy}>
              {busy ? '擷取中…' : '擷取並匯入'}
            </button>
          </form>
        )}
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="確認刪除文章"
      >
        <p style={{ margin: '0 0 16px', lineHeight: 1.6 }}>
          確定要刪除「<strong>{deleteTarget?.title}</strong>」及該文章的離線音訊快取嗎？此動作無法復原。
        </p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="btn"
            autoFocus
            data-autofocus
            onClick={() => setDeleteTarget(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={async () => {
              if (!deleteTarget) return;
              const id = deleteTarget.id;
              setDeleteTarget(null);
              await onDeleteDoc(id);
            }}
          >
            確認刪除
          </button>
        </div>
      </Dialog>
    </>
  );
}
