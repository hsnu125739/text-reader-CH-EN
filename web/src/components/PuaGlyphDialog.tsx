import { useEffect, useState } from 'react';
import type { DocumentRecord } from '@reader/shared';
import {
  renderPuaGlyphThumbnails,
  type PuaGlyphInfo,
} from '../core/pua';
import { resolveSourceBuffer } from '../core/staged-loader';
import { Dialog } from './Dialog';

interface PuaGlyphDialogProps {
  open: boolean;
  doc: DocumentRecord;
  glyphs: readonly PuaGlyphInfo[];
  onClose: () => void;
  onApply: (glyphMap: Record<string, string>) => void;
  onRequestReupload: () => void;
}

export function PuaGlyphDialog({
  open,
  doc,
  glyphs,
  onClose,
  onApply,
  onRequestReupload,
}: PuaGlyphDialogProps) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [thumbs, setThumbs] = useState<Map<string, string>>(() => new Map());
  const [thumbStatus, setThumbStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>('idle');

  useEffect(() => {
    if (!open) return;
    setDraft({ ...(doc.glyphMap ?? {}) });
  }, [open, doc.id, doc.glyphMap]);

  useEffect(() => {
    if (!open || glyphs.length === 0 || doc.sourceFormat !== 'pdf') {
      setThumbStatus('idle');
      return;
    }
    let cancelled = false;
    setThumbStatus('loading');

    void (async () => {
      try {
        const buffer = await resolveSourceBuffer(doc);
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
  }, [open, doc, glyphs]);

  const mappedCount = glyphs.filter((g) => Boolean(draft[g.char]?.trim())).length;
  const hasSavedMap = Boolean(doc.glyphMap && Object.keys(doc.glyphMap).length > 0);

  return (
    <Dialog open={open} onClose={onClose} title="造字辨識與替換" variant="modal">
      <div className="pua-dialog-intro">
        <p className="hint-text" style={{ margin: 0 }}>
          共偵測到 <strong>{glyphs.length}</strong> 種私用區（PUA）造字，已填入{' '}
          <strong>{mappedCount} / {glyphs.length}</strong> 種。套用後將同步替換全文並重算特徵與朗讀句。
        </p>
        {thumbStatus === 'loading' && (
          <p className="hint-text" style={{ margin: '6px 0 0' }}>正在從原 PDF 繪製字形縮圖…</p>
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
          <p className="hint-text" style={{ margin: '6px 0 0' }}>
            字形縮圖繪製失敗，請參考前後文直接填入對應字元。
          </p>
        )}
      </div>

      <div className="pua-glyph-list">
        {glyphs.map((g) => {
          const thumbUrl = thumbs.get(g.char);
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
                  {g.firstPage !== undefined && (
                    <span className="hint-text">首見 p.{g.firstPage}</span>
                  )}
                </div>
                <div className="pua-glyph-samples">
                  {g.samples.map((s, idx) => (
                    <span key={idx} className="pua-glyph-sample">{s}</span>
                  ))}
                </div>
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
