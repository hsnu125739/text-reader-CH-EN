/**
 * 後續分段載入 footer（S5 自 ReaderView 拆出）：純呈現＋意圖回呼，
 * 續載編排在 app/segment-loading（S4），此處不持有載入邏輯。
 */
import type { SegmentMeta } from '@reader/shared';
import type { ReaderSegmentsProps } from './types';

interface SegmentLoaderFooterProps {
  nextPending: SegmentMeta;
  parsedCount: number;
  totalCount: number;
  segments: ReaderSegmentsProps;
  onRequestReupload: () => void;
}

export function SegmentLoaderFooter({
  nextPending,
  parsedCount,
  totalCount,
  segments,
  onRequestReupload,
}: SegmentLoaderFooterProps) {
  return (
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
      {segments.error && (
        <div
          className="alert alert-error"
          role="alert"
          style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 0 }}
        >
          <span>{segments.error}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={segments.onDismissError}>
            關閉
          </button>
        </div>
      )}
      {segments.missingSource ? (
        <div
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
        >
          <span role="status" style={{ fontSize: '0.92rem' }}>
            未找到原始檔案資料，請重新上傳以載入後續內容
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={segments.busy}
            onClick={onRequestReupload}
          >
            {segments.busy ? '核對載入中…' : '重新上傳'}
          </button>
        </div>
      ) : (
        <div
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
        >
          <span className="field-hint" style={{ margin: 0 }}>
            {segments.busy
              ? `正在自動載入下一段（${nextPending.label}）…`
              : `已載入 ${parsedCount} / ${totalCount} 段・捲動或朗讀到底將自動載入`}
            {!segments.saveSourceLocally
              ? '・未保存原始檔，重開頁面後需重新上傳同一檔案才能載入後續內容'
              : ''}
          </span>
          {segments.error && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={segments.busy}
              onClick={() => segments.onLoadNext()}
            >
              重試載入下一段
            </button>
          )}
        </div>
      )}
    </section>
  );
}
