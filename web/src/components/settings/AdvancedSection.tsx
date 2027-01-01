/**
 * 進階設定 section（S5 自 SettingsDrawer 拆出）：朗讀文字處理／各角色朗讀／
 * 播放預載／本機儲存與管理。settings 切片＋patch 語意，行為與拆分前相同。
 */
import {
  BUILTIN_LEXICON,
  getDefaultReadingOptionValue,
  getReadingOption,
  getSettingsReadingOptions,
  type ReadingOptionId,
} from '../../core/speech';
import {
  DEFAULT_SETTINGS,
  type AdvancedSettingsSlice,
  type PatchSettings,
} from '../../types/settings';

export interface SettingsStorageProps {
  cacheUsage: { bytes: number; count: number };
  onClearCache: () => void;
  sourcesUsage: { bytes: number; count: number };
  onClearSources: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface AdvancedSectionProps {
  settings: AdvancedSettingsSlice;
  onPatch: PatchSettings;
  storage: SettingsStorageProps;
  templateCount: number;
  lexiconCount: number;
  onManage: (modal: 'templates' | 'lexicon') => void;
  onLock: () => void;
}

export function AdvancedSection({
  settings,
  onPatch,
  storage,
  templateCount,
  lexiconCount,
  onManage,
  onLock,
}: AdvancedSectionProps) {
  const textProcessingOptions = getSettingsReadingOptions('settings-text');
  const roleReadingOptions = getSettingsReadingOptions('settings-role');
  const isSsmlModified = settings.ssmlEnabled !== DEFAULT_SETTINGS.ssmlEnabled;
  const modifiedTextCount =
    (isSsmlModified ? 1 : 0) +
    textProcessingOptions.filter(
      (opt) => getReadingOption(settings, opt.id) !== getDefaultReadingOptionValue(opt.id),
    ).length;
  const modifiedRoleCount = roleReadingOptions.filter(
    (opt) => getReadingOption(settings, opt.id) !== getDefaultReadingOptionValue(opt.id),
  ).length;
  const modifiedAdvancedCount =
    modifiedTextCount +
    modifiedRoleCount +
    (settings.prefetchCount !== DEFAULT_SETTINGS.prefetchCount ? 1 : 0) +
    (settings.saveSourceLocally !== DEFAULT_SETTINGS.saveSourceLocally ? 1 : 0) +
    (settings.templateFingerprintEnabled !== DEFAULT_SETTINGS.templateFingerprintEnabled ? 1 : 0);

  const updateReadingOption = (id: string, value: boolean | string) => {
    onPatch({
      readingOptions: {
        ...settings.readingOptions,
        [id]: value,
      },
    });
  };

  const resetOptionGroup = (ids: readonly ReadingOptionId[], resetSsml = false) => {
    const nextReadingOptions = { ...settings.readingOptions };
    for (const id of ids) {
      const def = getDefaultReadingOptionValue(id);
      if (def !== undefined) nextReadingOptions[id] = def;
    }
    onPatch({
      ...(resetSsml ? { ssmlEnabled: DEFAULT_SETTINGS.ssmlEnabled } : {}),
      readingOptions: nextReadingOptions,
    });
  };

  return (
    <details className="settings-advanced">
      <summary className="settings-advanced-summary">
        <span className="settings-advanced-title">進階設定</span>
        {modifiedAdvancedCount > 0 && (
          <span className="badge badge-modified">已自訂 {modifiedAdvancedCount} 項</span>
        )}
      </summary>

      <div className="settings-advanced-body">
        <section className="settings-subsection">
          <div className="switch-row">
            <h3 className="settings-heading" style={{ margin: 0 }}>朗讀文字處理</h3>
            <button
              type="button"
              className="btn btn-sm"
              disabled={modifiedTextCount === 0}
              onClick={() => resetOptionGroup(textProcessingOptions.map((o) => o.id), true)}
            >
              恢復預設
            </button>
          </div>

          <div className="field">
            <label className="switch-row" htmlFor="ssml-toggle">
              <span className="field-label settings-opt-label">
                SSML 抑揚頓挫
                {isSsmlModified && <span className="badge badge-modified">已自訂</span>}
              </span>
              <input
                id="ssml-toggle"
                type="checkbox"
                checked={settings.ssmlEnabled}
                onChange={(e) => onPatch({ ssmlEnabled: e.target.checked })}
              />
            </label>
            <p className="field-hint">
              提醒：GCP Cloud TTS 會將 SSML 標籤本身計入免費字元數；關閉後改傳純文字，可再省約 15%～25%。
            </p>
          </div>

          {textProcessingOptions.map((opt) => {
            const checked = Boolean(getReadingOption(settings, opt.id));
            const isModified = checked !== Boolean(getDefaultReadingOptionValue(opt.id));
            const inputId = `setting-opt-${opt.id.replace(/\./g, '-')}`;
            return (
              <div className="field" key={opt.id}>
                <label className="switch-row" htmlFor={inputId}>
                  <span className="field-label settings-opt-label">
                    {opt.label}
                    {isModified && <span className="badge badge-modified">已自訂</span>}
                  </span>
                  <input
                    id={inputId}
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => updateReadingOption(opt.id, e.target.checked)}
                  />
                </label>
                {opt.hint && <p className="field-hint">{opt.hint}</p>}
              </div>
            );
          })}
        </section>

        <section className="settings-subsection">
          <div className="switch-row">
            <h3 className="settings-heading" style={{ margin: 0 }}>各角色朗讀</h3>
            <button
              type="button"
              className="btn btn-sm"
              disabled={modifiedRoleCount === 0}
              onClick={() => resetOptionGroup(roleReadingOptions.map((o) => o.id))}
            >
              恢復預設
            </button>
          </div>
          <p className="field-hint" style={{ marginBottom: 10 }}>
            以下選項僅於「完整」朗讀範圍生效；「精讀」會固定略過以下所有角色；「速覽」則僅朗讀標題與有序編號（所以也會略過所有角色）。
          </p>
          {roleReadingOptions.map((opt) => {
            const choices = opt.choices ?? [];
            const currentVal = String(getReadingOption(settings, opt.id) ?? opt.default);
            const selectVal = choices.some((c) => c.value === currentVal)
              ? currentVal
              : String(opt.default);
            const isModified = selectVal !== String(getDefaultReadingOptionValue(opt.id));
            const selectId = `setting-opt-${opt.id.replace(/\./g, '-')}`;
            return (
              <div className="field" key={opt.id}>
                <label htmlFor={selectId} className="field-label settings-opt-label">
                  {opt.label}
                  {isModified && <span className="badge badge-modified">已自訂</span>}
                </label>
                <select
                  id={selectId}
                  className="select"
                  value={selectVal}
                  onChange={(e) => updateReadingOption(opt.id, e.target.value)}
                >
                  {choices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </section>

        <section className="settings-subsection">
          <h3 className="settings-heading">播放預載</h3>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="prefetch-select" className="field-label">預載句數</label>
            <select
              id="prefetch-select"
              className="select"
              value={String(settings.prefetchCount)}
              onChange={(e) => onPatch({ prefetchCount: Number(e.target.value) })}
            >
              <option value="2">預載後 2 句（預設）</option>
              <option value="3">預載後 3 句</option>
            </select>
          </div>
        </section>

        <section className="settings-subsection">
          <h3 className="settings-heading">本機儲存與管理</h3>

          <div className="storage-item">
            <div className="switch-row" style={{ marginBottom: 4 }}>
              <span className="field-label">本機離線音訊快取</span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={storage.cacheUsage.count === 0}
                onClick={storage.onClearCache}
              >
                清除快取
              </button>
            </div>
            <p className="field-hint">
              已使用 {formatBytes(storage.cacheUsage.bytes)}（{storage.cacheUsage.count} 句，上限 200 MB）
            </p>
          </div>

          <div className="storage-item">
            <label className="switch-row" htmlFor="save-source-toggle" style={{ marginBottom: 4 }}>
              <span className="field-label settings-opt-label">
                本機保存原始檔
                {settings.saveSourceLocally !== DEFAULT_SETTINGS.saveSourceLocally && (
                  <span className="badge badge-modified">已自訂</span>
                )}
              </span>
              <input
                id="save-source-toggle"
                type="checkbox"
                checked={settings.saveSourceLocally}
                onChange={(e) => onPatch({ saveSourceLocally: e.target.checked })}
              />
            </label>
            <p className="field-hint">
              僅存於此瀏覽器 IndexedDB，供切換分類或新版管線完整重跑，不會上傳至伺服器。
            </p>
            <div className="switch-row" style={{ marginTop: 6, marginBottom: 0 }}>
              <span className="field-hint">
                已保存 {storage.sourcesUsage.count} 份（{formatBytes(storage.sourcesUsage.bytes)}）
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={storage.sourcesUsage.count === 0}
                onClick={storage.onClearSources}
              >
                刪除全部原始檔
              </button>
            </div>
          </div>

          <div className="storage-item">
            <label className="switch-row" htmlFor="template-fp-toggle" style={{ marginBottom: 4 }}>
              <span className="field-label settings-opt-label">
                自動建立範本指紋
                {settings.templateFingerprintEnabled !== DEFAULT_SETTINGS.templateFingerprintEnabled && (
                  <span className="badge badge-modified">已自訂</span>
                )}
              </span>
              <input
                id="template-fp-toggle"
                type="checkbox"
                checked={settings.templateFingerprintEnabled}
                onChange={(e) => onPatch({ templateFingerprintEnabled: e.target.checked })}
              />
            </label>
            <p className="field-hint">
              同版面連續兩次匯入且無人改判時自動記憶分類（僅存本機），關閉後不再自動學習或沿用。
            </p>
            <div className="switch-row" style={{ marginTop: 6, marginBottom: 0 }}>
              <span className="field-hint">已建立 {templateCount} 筆範本</span>
              <button type="button" className="btn btn-sm" onClick={() => onManage('templates')}>
                管理範本
              </button>
            </div>
          </div>

          <div className="storage-item">
            <div className="switch-row" style={{ marginBottom: 4 }}>
              <span className="field-label">發音詞典</span>
              <button type="button" className="btn btn-sm" onClick={() => onManage('lexicon')}>
                管理詞典
              </button>
            </div>
            <p className="field-hint">
              自訂 {lexiconCount} 筆・內建 {BUILTIN_LEXICON.length} 筆（僅存本機）
            </p>
          </div>

          <div className="storage-item">
            <div className="switch-row" style={{ marginBottom: 4 }}>
              <span className="field-label">存取鎖定</span>
              <button type="button" className="btn btn-sm" onClick={onLock}>
                鎖定（清除通行碼）
              </button>
            </div>
            <p className="field-hint">
              清除本機保存的通行碼並返回解鎖畫面（保留書架與快取）。
            </p>
          </div>
        </section>
      </div>
    </details>
  );
}
