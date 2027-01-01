/**
 * 書架集合 hook（S4 自 App 抽出）：摘要清單／範本／詞典／快取統計。
 * 書架只讀摘要層（兩層模型 Q-07）；摘要為完整文件的衍生，單一 commit 入口
 * upsertSummary 保證清單與文件一致。目前文件本體仍由 App 組裝持有。
 */
import { useCallback, useState } from 'react';
import type { DocumentRecord, TemplateFingerprintRecord } from '@reader/shared';
import {
  deriveSummary,
  getCachedDocumentIds,
  getCacheUsage,
  getSourcesUsage,
} from '../adapters/db';
import type { DocumentSummary } from '../domain/types';
import type { LexiconEntry } from '../types/storage';

export interface UsageStats {
  bytes: number;
  count: number;
}

export function useLibrary() {
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [templates, setTemplates] = useState<TemplateFingerprintRecord[]>([]);
  const [lexicon, setLexicon] = useState<LexiconEntry[]>([]);
  const [cachedDocIds, setCachedDocIds] = useState<Set<string>>(() => new Set());
  const [cacheUsage, setCacheUsage] = useState<UsageStats>({ bytes: 0, count: 0 });
  const [sourcesUsage, setSourcesUsage] = useState<UsageStats>({ bytes: 0, count: 0 });

  const refreshCacheStats = useCallback(async () => {
    const [usage, ids, srcUsage] = await Promise.all([
      getCacheUsage(),
      getCachedDocumentIds(),
      getSourcesUsage(),
    ]);
    setCacheUsage(usage);
    setCachedDocIds(ids);
    setSourcesUsage(srcUsage);
  }, []);

  /** 摘要單一 commit 入口：由完整文件衍生後 upsert（moveToTop 用於匯入/開啟）。 */
  const upsertSummary = useCallback((doc: DocumentRecord, moveToTop = false) => {
    const summary = deriveSummary(doc);
    setDocs((prev) => {
      if (moveToTop || !prev.some((d) => d.id === summary.id)) {
        return [summary, ...prev.filter((d) => d.id !== summary.id)];
      }
      return prev.map((d) => (d.id === summary.id ? summary : d));
    });
    return summary;
  }, []);

  const removeDoc = useCallback((id: string) => {
    setDocs((prev) => prev.filter((d) => d.id !== id));
  }, []);

  const upsertTemplate = useCallback((template: TemplateFingerprintRecord) => {
    setTemplates((prev) => [template, ...prev.filter((t) => t.id !== template.id)]);
  }, []);

  const upsertLexiconEntry = useCallback((entry: LexiconEntry) => {
    setLexicon((prev) => [entry, ...prev.filter((item) => item.id !== entry.id)]);
  }, []);

  return {
    docs,
    setDocs,
    templates,
    setTemplates,
    lexicon,
    setLexicon,
    cachedDocIds,
    cacheUsage,
    sourcesUsage,
    refreshCacheStats,
    upsertSummary,
    removeDoc,
    upsertTemplate,
    upsertLexiconEntry,
  };
}
