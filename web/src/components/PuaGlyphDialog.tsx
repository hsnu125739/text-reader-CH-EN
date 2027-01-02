import { useEffect, useState } from 'react';
import type { DocumentRecord } from '@reader/shared';
import {
  renderPuaGlyphThumbnails,
  type PuaGlyphInfo,
} from '../core/pua';
import { Dialog } from './Dialog';

interface PuaGlyphDialogProps {
  open: boolean;
  doc: DocumentRecord;
  glyphs: readonly PuaGlyphInfo[];
  /** F3 跨文件對映衝突候選字（char -> [既有值, 挑戰者]） */
  contestedCandidates?: Record<string, string[]>;
  loadSourceBuffer: (doc: DocumentRecord) => Promise<ArrayBuffer | null>;
  onClose: () => void;
  onApply: (glyphMap: Record<string, string>) => void;
  onRequestReupload: () => void;
}

export function PuaGlyphDialog({
  open,
  doc,
  glyphs,
  contestedCandidates,
  loadSourceBuffer,
  onClose,
  onApply,
  onRequestReupload,
}: PuaGlyphDialogProps) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [thumbs, setThumbs] = useState<Map<string, string>>(() => new Map());
  const [thumbStatus, setThumbStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>('idle');

  useEffect(() => {
    if (!open) return;
    const initial: Record<string, string> = {};
    for (const g of glyphs) {
      const confirmed = doc.glyphMap?.[g.char];
      const suggested = doc.glyphSuggestions?.[g.char]?.best;
      if (confirmed) initial[g.char] = confirmed;
      else if (suggested) initial[g.char] = suggested;
    }
    setDraft(initial);
    // 僅在開啟對話框或切換文件時重設草稿，避免背景 AI 回傳覆寫使用者輸入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, doc.id]);

  useEffect(() => {
    if (!open || !doc.glyphSuggestions) return;
    setDraft((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const g of glyphs) {
        if (next[g.char]?.trim()) continue;
        const suggested = doc.glyphSuggestions?.[g.char]?.best;
        if (suggested) {
          next[g.char] = suggested;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, doc.glyphSuggestions, glyphs]);

  useEffect(() => {
    if (!open || glyphs.length === 0 || doc.sourceFormat !== 'pdf') {
      setThumbStatus('idle');
      return;
    }
    let cancelled = false;
    setThumbStatus('loading');

    void (async () => {
      try {
        const buffer = await loadSourceBuffer(doc);
        if (cancelled) return;
        if (!buffer) {
          setThumbs(new Map());
          setThumbStatus('missing');
          return;
        }
        const rendered = await renderPuaGlyphThumbnails(buffer, glyphs);
        if (cancelled) return;
        setThumbs(rendered);
        setThumbStatus('ready');
      } catch {
        if (!cancelled) setThumbStatus('error');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, doc, glyphs, loadSourceBuffer]);

  const mappedCount = glyphs.filter((g) => Boolean(draft[g.char]?.trim())).length;
  const hasSavedMap = Boolean(doc.glyphMap && Object.keys(doc.glyphMap).length > 0);

  return (
    <Dialog open={open} onClose={onClose} title="造字辨識與替換" variant="modal">
      <div className="pua-dialog-intro">
        <p className="field-hint" style={{ margin: 0 }}>
          共偵測到 <strong>{glyphs.length}</strong> 種私用區（PUA）造字，已填入{' '}
          <strong>{mappedCount} / {glyphs.length}</strong> 種。套用後將同步替換全文並重算特徵與朗讀句。
        </p>
        {thumbStatus === 'loading' && (
          <p className="field-hint" style={{ margin: '6px 0 0' }}>正在從原 PDF 繪製字形縮圖…</p>
        )}
        {thumbStatus === 'missing' && (
          <div className="alert alert-info" style={{ margin: '8px 0 0' }}>
            <span>本機找不到原始 PDF 檔，無法顯示字形縮圖；可依上下文填入，或</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ marginLeft: 4 }}
              onClick={onRequestReupload}
            >
              重新選擇原 PDF
            </button>
          </div>
        )}
        {thumbStatus === 'error' && (
          <p className="field-hint" style={{ margin: '6px 0 0' }}>
            字形縮圖繪製失敗，請參考前後文直接填入對應字元。
          </p>
        )}
      </div>

      <div className="pua-glyph-list">
        {glyphs.map((g) => {
          const thumbUrl = thumbs.get(g.char);
          const suggestion = doc.glyphSuggestions?.[g.char];
          const isConfirmed = Boolean(doc.glyphMap?.[g.char]?.trim());
          const contested = contestedCandidates?.[g.char] ?? [];
          const altOptions = Array.from(
            new Set([
              ...contested,
              ...(suggestion ? [suggestion.best, ...suggestion.alts] : []),
            ].filter(Boolean)),
          );
          return (
            <div key={g.codePoint} className="pua-glyph-row">
              <div className="pua-glyph-thumb" aria-hidden="true">
                {thumbUrl ? (
                  <img src={thumbUrl} alt="" width={48} height={48} />
                ) : (
                  <span>{g.codePoint.slice(2)}</span>
                )}
              </div>
              <div className="pua-glyph-meta">
                <div className="pua-glyph-head">
                  <code>{g.codePoint}</code>
                  <span className="badge">{g.count} 次</span>
                  {contested.length > 0 && (
                    <span className="badge badge-warn">對映衝突</span>
                  )}
                  {suggestion?.best && (!isConfirmed || doc.glyphMap?.[g.char] === suggestion.best) && (
                    <span className="badge pua-ai-badge">
                      {isConfirmed ? 'AI 套用' : 'AI 預填'}
                    </span>
                  )}
                  {g.firstPage !== undefined && (
                    <span className="field-hint">首見 p.{g.firstPage}</span>
                  )}
                </div>
                <div className="pua-glyph-samples">
                  {g.samples.map((s, idx) => (
                    <span key={idx} className="pua-glyph-sample">{s}</span>
                  ))}
                </div>
                {altOptions.length > 1 && (
                  <div className="pua-alts" role="group" aria-label={`${g.codePoint} 候選字元`}>
                    <span className="field-hint">{contested.length > 0 ? '衝突候選：' : '候選：'}</span>
                    {altOptions.map((alt) => {
                      const active = (draft[g.char] ?? '') === alt;
                      return (
                        <button
                          key={alt}
                          type="button"
                          className={`pua-alt-btn${active ? ' pua-alt-btn--active' : ''}`}
                          aria-pressed={active}
                          onClick={() => setDraft((prev) => ({ ...prev, [g.char]: alt }))}
                        >
                          {alt}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <input
                type="text"
                className="input pua-glyph-input"
                aria-label={`${g.codePoint} 對應字元`}
                placeholder="對應字"
                maxLength={8}
                value={draft[g.char] ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraft((prev) => ({ ...prev, [g.char]: val }));
                }}
              />
            </div>
          );
        })}
      </div>

      <div className="pua-dialog-actions">
        {hasSavedMap && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              onApply({});
              onClose();
            }}
          >
            還原原文
          </button>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              onApply(draft);
              onClose();
            }}
          >
            套用並重算
          </button>
        </div>
      </div>
    </Dialog>
  );
}
