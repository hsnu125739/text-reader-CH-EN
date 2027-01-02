/**
 * PUA 造字提示 banner（S5 自 ReaderView 拆出）：依彙總狀態呈現五種文案，
 * 行為與拆分前逐字相同（characterization 測試守護）。
 */
import type { PuaSummary } from './types';

interface PuaBannerProps {
  glyphKindCount: number;
  summary: PuaSummary;
  dismissedKey: string | undefined;
  aiEnabled: boolean;
  aiBusy: boolean;
  aiError: string | null;
  onOpen: () => void;
  onDismiss: (dismissedKey: string) => void;
}

export function PuaBanner({
  glyphKindCount,
  summary,
  dismissedKey,
  aiEnabled,
  aiBusy,
  aiError,
  onOpen,
  onDismiss,
}: PuaBannerProps) {
  if (glyphKindCount === 0) return null;
  const errorText = aiError?.trim() || null;
  // 有衝突或錯誤時優先顯示，不受已略過 key 或其他狀態分支遮蔽
  if (errorText) {
    return (
      <div className="reader-toolbar-sub">
        <div className="alert alert-warn pua-banner" role="alert">
          <span>{errorText}</span>
          <div className="pua-banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>
              查看並確認
            </button>
          </div>
        </div>
      </div>
    );
  }
  const visible =
    summary.unmapped === 0
      ? dismissedKey !== summary.appliedKey
      : dismissedKey !== summary.unmappedKey;
  if (!visible) return null;

  return (
    <div className="reader-toolbar-sub">
      {summary.unmapped === 0 ? (
        <div className="alert alert-info pua-banner" role="status">
          <span>
            {aiEnabled && summary.autoApplied > 0
              ? `AI 已自動套用 ${summary.autoApplied} / ${glyphKindCount} 種造字（共 ${summary.total} 處），若有誤可隨時修改`
              : `已套用 ${summary.mapped} / ${glyphKindCount} 種造字對映（共 ${summary.total} 處）`}
          </span>
          <div className="pua-banner-actions">
            <button type="button" className="btn btn-sm" onClick={onOpen}>
              {aiEnabled && summary.autoApplied > 0 ? '查看／修改' : '修改造字對映'}
            </button>
            {aiEnabled && summary.autoApplied > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onDismiss(summary.appliedKey)}
              >
                忽略
              </button>
            )}
          </div>
        </div>
      ) : !aiEnabled ? (
        <div className="alert alert-error pua-banner pua-banner--strong" role="alert">
          <span>
            <strong>提醒：</strong>偵測到 {summary.unmapped} 種造字（共 {summary.unmappedTotal} 處）尚未填入。若不填上，畫面保留原字，朗讀遇到這些造字時會改以停頓帶過。
          </span>
          <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>
            查看並替換
          </button>
        </div>
      ) : aiBusy && summary.suggested === 0 ? (
        <div className="alert alert-info pua-banner" role="status">
          <span>
            偵測到 {summary.unmapped} 種造字，AI 正在背景辨識預填中（不影響閱讀）…
          </span>
          <div className="pua-banner-actions">
            <button type="button" className="btn btn-sm" onClick={onOpen}>
              查看
            </button>
          </div>
        </div>
      ) : summary.suggested > 0 ? (
        <div className="alert alert-info pua-banner" role="status">
          <span>
            AI 已在背景預填 {summary.suggested} / {summary.unmapped} 種造字，請查看確認後套用
          </span>
          <div className="pua-banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>
              查看
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onDismiss(summary.unmappedKey)}
            >
              忽略
            </button>
          </div>
        </div>
      ) : (
        <div className="alert alert-warn pua-banner" role="status">
          <span>
            偵測到 {summary.unmapped} 種造字未對映（
            {errorText || '畫面保留原字，朗讀時會改以停頓帶過'}
            ）
          </span>
          <div className="pua-banner-actions">
            <button type="button" className="btn btn-sm" onClick={onOpen}>
              查看
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onDismiss(summary.unmappedKey)}
            >
              忽略
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
