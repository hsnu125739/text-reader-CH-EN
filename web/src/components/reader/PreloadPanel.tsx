/**
 * 離線預載面板（F3）：範圍選擇、預載前估算（待合成句數／字元，
 * 已快取不計）、額度警告與確認、進度／取消、完成回報。
 * 純呈現＋意圖回呼：狀態編排在 hooks/useReaderPreload，範圍與
 * 額度政策在 app/offline-preload，合成在播放器門面。
 *
 * 無障礙：範圍為 radio 群組、進度以 progress＋aria-live 播報、
 * 警告 role=alert、Esc 關閉面板（進行中批次不因關閉而取消）。
 */
import {
  PRELOAD_SCOPE_OPTIONS,
  preloadTierLabel,
} from '../../app/offline-preload';
import type { ReaderPreload } from '../../hooks/useReaderPreload';
import { IconClose, IconDownload } from '../icons';

export interface PreloadPanelProps {
  preload: ReaderPreload;
  /** 尚有未載入分段（預載僅涵蓋已載入句子） */
  hasPendingSegments: boolean;
}

function fmt(n: number): string {
  return n.toLocaleString('zh-TW');
}

export function PreloadPanel({ preload, hasPendingSegments }: PreloadPanelProps) {
  const {
    phase,
    scopeId,
    estimate,
    assessment,
    progress,
    result,
    error,
  } = preload;
  const running = phase === 'running';
  const confirming = phase === 'confirming';

  return (
    <section
      className="preload-panel"
      aria-label="離線預載"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          preload.close();
        }
      }}
    >
      <div className="preload-panel-bar">
        <span className="preload-panel-title">
          <IconDownload width={16} height={16} />
          離線預載
        </span>
        <span className="preload-panel-spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={preload.close}
          aria-label="關閉離線預載"
          title="關閉離線預載（Esc）"
        >
          <IconClose width={18} height={18} />
        </button>
      </div>

      <fieldset className="preload-panel-scopes" disabled={running}>
        <legend className="sr-only">預載範圍</legend>
        {PRELOAD_SCOPE_OPTIONS.map((option) => (
          <label key={option.id} className="preload-panel-scope">
            <input
              type="radio"
              name="preload-scope"
              value={option.id}
              checked={scopeId === option.id}
              onChange={() => preload.selectScope(option.id)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </fieldset>

      {hasPendingSegments && (
        <p className="preload-panel-note" role="status">
          本文件尚有未載入分段，預載僅涵蓋目前已載入的句子。
        </p>
      )}
      {error && (
        <p className="preload-panel-error" role="alert">
          {error}
        </p>
      )}

      {phase === 'estimating' && (
        <p className="preload-panel-note" role="status">
          估算中（只查快取，不耗額度）…
        </p>
      )}

      {estimate && phase !== 'estimating' && !running && phase !== 'done' && (
        <div className="preload-panel-estimate">
          {estimate.total === 0 ? (
            <p className="preload-panel-note">此範圍沒有可朗讀的句子。</p>
          ) : (
            <>
              <p className="preload-panel-note">
                第 {estimate.range.fromIndex + 1}–{estimate.range.toIndex + 1} 句：
                可朗讀 {fmt(estimate.total)} 句，已快取 {fmt(estimate.cached)} 句
                {estimate.inFlight > 0
                  ? `，合成中 ${fmt(estimate.inFlight)} 句`
                  : ''}
                ，待合成 {fmt(estimate.pending)} 句（預估{' '}
                {fmt(estimate.pendingChars)} 字元
                {Object.entries(estimate.pendingCharsByTier).length > 1
                  ? `：${Object.entries(estimate.pendingCharsByTier)
                      .map(
                        ([tier, chars]) =>
                          `${preloadTierLabel(tier as Parameters<typeof preloadTierLabel>[0])} ${fmt(chars ?? 0)}`,
                      )
                      .join('、')}`
                  : ''}
                ）。
                {estimate.skipped > 0
                  ? `不可朗讀 ${fmt(estimate.skipped)} 句將跳過。`
                  : ''}
              </p>
              {assessment &&
                assessment.tiers.map((t) => (
                  <p key={t.tier} className="preload-panel-note">
                    {preloadTierLabel(t.tier)} 本月剩餘安全額度：
                    {t.remainingChars === null
                      ? '未知'
                      : `${fmt(t.remainingChars)} 字元`}
                  </p>
                ))}
            </>
          )}
        </div>
      )}

      {confirming && assessment && (
        <div className="alert alert-warn preload-panel-warning" role="alert">
          <strong>額度警告</strong>
          {assessment.reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
          <div className="preload-panel-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={preload.confirmStart}
            >
              仍要預載
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={preload.cancelConfirm}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {(phase === 'ready' || confirming) && estimate && estimate.total > 0 && (
        <div className="preload-panel-actions">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={preload.requestStart}
            disabled={confirming}
          >
            {estimate.pending === 0 ? '確認離線可用' : '開始預載'}
          </button>
          <span className="preload-panel-note">
            已快取句不重合成、不耗額度；暫停播放不會取消預載。
          </span>
        </div>
      )}

      {running && progress && (
        <div className="preload-panel-progress">
          <progress
            className="app-progress"
            max={Math.max(1, progress.total)}
            value={progress.completed}
            aria-label="預載進度"
          />
          <p className="preload-panel-note" role="status" aria-live="polite">
            預載中 {fmt(progress.completed)} / {fmt(progress.total)} 句（已快取{' '}
            {fmt(progress.cached)}、新合成 {fmt(progress.synthesized)}
            {progress.failed > 0 ? `、失敗 ${fmt(progress.failed)}` : ''}）
          </p>
          <div className="preload-panel-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={preload.cancelRun}
            >
              取消預載
            </button>
          </div>
        </div>
      )}

      {phase === 'done' && result && (
        <div className="preload-panel-result">
          <p
            className="preload-panel-note"
            role="status"
            aria-live="polite"
          >
            {result.fatalError
              ? `預載停止：${result.fatalError}`
              : result.cancelled
                ? '預載已取消，已完成部分保留在快取。'
                : '預載完成，此範圍可離線播放。'}
            共 {fmt(result.total)} 句：已快取 {fmt(result.cached)}、新合成{' '}
            {fmt(result.synthesized)}（{fmt(result.synthesizedChars)} 字元）
            {result.failed > 0 ? `、失敗 ${fmt(result.failed)}` : ''}
            {result.completed < result.total
              ? `、未處理 ${fmt(result.total - result.completed)}`
              : ''}
            。
          </p>
          <div className="preload-panel-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={preload.reestimate}
            >
              重新估算
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
