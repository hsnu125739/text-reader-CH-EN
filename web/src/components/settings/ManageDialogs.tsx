/**
 * 範本指紋／發音詞典管理對話框（S5 自 SettingsDrawer 拆出）。
 * 詞典新增表單狀態住此組件（常駐掛載，關閉對話框後草稿保留，與拆分前相同）。
 */
import { useState } from 'react';
import {
  DOC_CATEGORY_LABELS,
  type TemplateFingerprintRecord,
} from '@reader/shared';
import { BUILTIN_LEXICON } from '../../core/speech';
import type { LexiconEntry } from '../../types/storage';
import { Dialog } from '../Dialog';

export interface SettingsTemplatesProps {
  items: TemplateFingerprintRecord[];
  onDelete: (id: string) => void;
  onClear: () => void;
}

export interface SettingsLexiconProps {
  items: LexiconEntry[];
  onSave: (entry: LexiconEntry) => void;
  onDelete: (id: string) => void;
  onClear: () => void;
}

interface ManageDialogsProps {
  open: boolean;
  manageModal: 'templates' | 'lexicon' | null;
  onCloseManage: () => void;
  templates: SettingsTemplatesProps;
  lexicon: SettingsLexiconProps;
}

export function ManageDialogs({
  open,
  manageModal,
  onCloseManage,
  templates,
  lexicon,
}: ManageDialogsProps) {
  const [lexMatch, setLexMatch] = useState('');
  const [lexAction, setLexAction] = useState<LexiconEntry['action']>('replace');
  const [lexValue, setLexValue] = useState('');

  return (
    <>
      <Dialog
        open={open && manageModal === 'templates'}
        onClose={onCloseManage}
        title="範本指紋管理"
        variant="modal"
      >
        <div className="switch-row">
          <span className="field-hint">
            共 {templates.items.length} 筆（同版面連續兩次未改判時自動生效，以略過重複 AI 分類）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={templates.items.length === 0}
            onClick={templates.onClear}
          >
            全部清空
          </button>
        </div>
        {templates.items.length === 0 ? (
          <p className="field-hint" style={{ marginTop: 8 }}>
            尚未建立任何本機範本指紋。
          </p>
        ) : (
          <ul className="template-list">
            {templates.items.map((tpl) => {
              const statusLabel = tpl.lastModifiedByUser
                ? '已停用'
                : tpl.confirmed
                  ? '已生效'
                  : `觀察中 (${tpl.hitCount}/2)`;
              return (
                <li key={tpl.id} className="template-item">
                  <div className="template-item-info">
                    <strong className="template-item-name">{tpl.name}</strong>
                    <div className="badge-row">
                      <span className="badge">{tpl.sourceKind === 'pdf' ? 'PDF' : '網頁'}</span>
                      <span className="badge">{DOC_CATEGORY_LABELS[tpl.category]}</span>
                      <span className={`badge${tpl.confirmed ? ' badge-accent' : ''}`}>
                        {statusLabel}
                      </span>
                      <span className="badge">命中 {tpl.hitCount} 次</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => templates.onDelete(tpl.id)}
                  >
                    刪除
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Dialog>

      <Dialog
        open={open && manageModal === 'lexicon'}
        onClose={onCloseManage}
        title="發音詞典管理"
        variant="modal"
      >
        <div className="switch-row">
          <span className="field-hint">
            自訂 {lexicon.items.length} 筆（優先於內建詞典，亦可於「朗讀稿」模式逐句新增）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={lexicon.items.length === 0}
            onClick={lexicon.onClear}
          >
            清空自訂
          </button>
        </div>
        <form
          className="lexicon-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            const match = lexMatch.trim();
            const value = lexValue.trim();
            if (!match || !value) return;
            const id =
              typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `lex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            lexicon.onSave({ id, match, action: lexAction, value, source: 'user' });
            setLexMatch('');
            setLexValue('');
          }}
        >
          <input
            id="lexicon-match-input"
            name="lexiconMatch"
            type="text"
            className="input"
            placeholder="詞語（如：為人）"
            aria-label="新增詞語"
            value={lexMatch}
            onChange={(e) => setLexMatch(e.target.value)}
          />
          <select
            id="lexicon-action-select"
            name="lexiconAction"
            className="select"
            aria-label="詞條方式"
            value={lexAction}
            onChange={(e) => setLexAction(e.target.value as LexiconEntry['action'])}
          >
            <option value="replace">同音字替換</option>
            <option value="phoneme">拼音 (SSML)</option>
            <option value="sub">別名 (SSML)</option>
          </select>
          <input
            id="lexicon-value-input"
            name="lexiconValue"
            type="text"
            className="input"
            placeholder={lexAction === 'phoneme' ? '拼音（如 wei2 ren2）' : '替換文字'}
            aria-label="新增目標值"
            value={lexValue}
            onChange={(e) => setLexValue(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={!lexMatch.trim() || !lexValue.trim()}
          >
            新增
          </button>
        </form>
        {lexicon.items.length === 0 ? (
          <p className="field-hint" style={{ marginTop: 8 }}>
            尚未新增自訂詞條。
          </p>
        ) : (
          <ul className="template-list">
            {lexicon.items.map((entry) => (
              <li key={entry.id} className="template-item">
                <div className="template-item-info">
                  <strong className="template-item-name">
                    {entry.match} → {entry.value}
                  </strong>
                  <div className="badge-row">
                    <span className="badge">
                      {entry.action === 'phoneme'
                        ? '拼音'
                        : entry.action === 'sub'
                          ? '別名'
                          : '替換'}
                    </span>
                    <span className="badge badge-accent">自訂</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => lexicon.onDelete(entry.id)}
                >
                  刪除
                </button>
              </li>
            ))}
          </ul>
        )}
        <details className="lexicon-builtin">
          <summary className="field-hint">
            內建詞典（{BUILTIN_LEXICON.length} 筆，由聽測校準）
          </summary>
          <ul className="template-list">
            {BUILTIN_LEXICON.map((entry) => (
              <li key={entry.id} className="template-item">
                <div className="template-item-info">
                  <strong className="template-item-name">
                    {entry.match} → {entry.value}
                  </strong>
                  <div className="badge-row">
                    <span className="badge">內建</span>
                    {entry.note && <span className="badge">{entry.note}</span>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      </Dialog>
    </>
  );
}
