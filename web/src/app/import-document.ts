/**
 * 匯入用例（S5：LibraryView 只轉發匯入意圖，編排下沉 application 層，
 * 架構書 §8.2）。分類器／範本比對注入、進度回報、取消檢查集中於此；
 * 行為（進度文案、原始檔形狀）與移出前 LibraryView handler 逐字相同。
 * 取消：fetchUrl 真取消；本機解析無 signal 介面，於步驟間檢查 aborted
 * 並丟棄結果（不存檔、不開書），使用者面取消語意完整。
 */
import type {
  DocumentRecord,
  FingerprintSignature,
  ImportProgress,
  SourceFormat,
  TemplateFingerprintRecord,
} from '@reader/shared';
import { classifyDocument, classifyDocumentPages, fetchUrl } from '../api/client';
import {
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedTextAsync,
  type DocumentClassifier,
  type DocumentPagesClassifier,
} from '../core/pipeline';
import { matchTemplate } from '../core/templates';
import type { MixedLangMode } from '../types/settings';
import type { PipelineNotice } from './notices';

export interface RawSourceInput {
  format: SourceFormat;
  data: Blob | string;
  fileName?: string;
  sourceRef?: string;
  mimeType?: string;
}

/** 匯入意圖判別聯合：LibraryView 收集、use case 執行 */
export type ImportIntent =
  | { kind: 'paste'; text: string; title?: string }
  | { kind: 'file'; file: File }
  | { kind: 'url'; url: string };

export interface ImportPorts {
  aiAssistEnabled: boolean;
  perPageClassify: boolean;
  templateFingerprintEnabled: boolean;
  templates: TemplateFingerprintRecord[];
  mixedLangMode: MixedLangMode;
  onNotice?: (notice: PipelineNotice) => void;
  onProgress: (progress: ImportProgress) => void;
  signal?: AbortSignal;
  /** 測試注入點（fake classifier／fetch，永不真打 AI） */
  classify?: DocumentClassifier;
  classifyPages?: DocumentPagesClassifier;
  fetchUrlFn?: typeof fetchUrl;
}

export interface ImportResult {
  doc: DocumentRecord;
  rawSource: RawSourceInput;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('匯入已取消', 'AbortError');
  }
}

export async function executeImport(
  intent: ImportIntent,
  ports: ImportPorts,
): Promise<ImportResult> {
  const classifier: DocumentClassifier | undefined = ports.aiAssistEnabled
    ? (ports.classify ?? classifyDocument)
    : undefined;
  // 即使未開啟逐頁分類，仍提供 classifyPages 供低信心多頁 PDF 自適應升級
  const pageClassifier: DocumentPagesClassifier | undefined = ports.aiAssistEnabled
    ? (ports.classifyPages ?? classifyDocumentPages)
    : undefined;
  const templateMatcher = ports.templateFingerprintEnabled
    ? (cand: FingerprintSignature) => matchTemplate(cand, ports.templates)
    : undefined;
  const { onNotice, onProgress, signal } = ports;

  switch (intent.kind) {
    case 'paste': {
      if (ports.aiAssistEnabled) {
        onProgress({ stage: 'analyzing', message: '正在辨識文件類別…' });
      }
      const doc = await parsePastedTextAsync(intent.text, intent.title, {
        classify: classifier,
        mixedLangMode: ports.mixedLangMode,
        onNotice,
      });
      throwIfAborted(signal);
      return { doc, rawSource: { format: 'paste', data: intent.text } };
    }
    case 'file': {
      const { file } = intent;
      onProgress({ stage: 'reading', message: `正在讀取 ${file.name}…` });
      const doc = await parseLocalFile(file, onProgress, {
        classify: classifier,
        classifyPages: pageClassifier,
        perPageClassify: ports.perPageClassify,
        matchTemplate: templateMatcher,
        mixedLangMode: ports.mixedLangMode,
        onNotice,
      });
      throwIfAborted(signal);
      return {
        doc,
        rawSource: {
          format: doc.sourceFormat,
          data: file,
          fileName: file.name,
          ...(file.type ? { mimeType: file.type } : {}),
        },
      };
    }
    case 'url': {
      onProgress({ stage: 'reading', message: '正在擷取網頁內容…' });
      const res = await (ports.fetchUrlFn ?? fetchUrl)(intent.url, { signal });
      throwIfAborted(signal);
      onProgress({
        stage: 'parsing',
        message: ports.aiAssistEnabled ? '正在辨識類別並抽取正文…' : '正在抽取正文並去噪…',
      });
      const doc = await parseFetchedHtmlAsync(res.html, res.sourceFormat, res.finalUrl, {
        classify: classifier,
        matchTemplate: templateMatcher,
        mixedLangMode: ports.mixedLangMode,
        onNotice,
      });
      throwIfAborted(signal);
      return {
        doc,
        rawSource: {
          format: res.sourceFormat,
          data: res.html,
          sourceRef: res.finalUrl,
          mimeType: 'text/html;charset=utf-8',
        },
      };
    }
  }
}
