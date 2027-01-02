import type {
  DocumentRecord,
  SegmentMeta,
  SegmentPayload,
} from '@reader/shared';
import { assignBlockAnchors } from '../../core/anchors';
import { detectBlockQualityFlags } from '../../core/confidence';
import { mergePuaFonts } from '../../core/glyph-map';
import { applyGlyphMapToBlocks } from '../../core/pua';
import { mergeSegmentIntoDocument } from '../../core/rebuild';
import { buildSentencesFromBlocks } from '../../core/sentences';
import { resolveRolePolicy } from '../../core/speech';
import {
  fromFinalBlock,
  toExtractedDoc,
  toStructuredDoc,
} from '../../domain/block-boundary';
import { PipelineError } from '../../domain/errors';
import type { StructuredBlock } from '../../domain/types';
import type { MixedLangMode } from '../../types/settings';
import { specifiedOrDefaultDecision } from '../classification';
import { runCleanStructureStages } from './entries';
import { resolveSegmentRoute } from './routing';

/**
 * 分段續載入口（A1 自 orchestrator.ts 逐字搬移）：adapter 資格判定
 * 歸 routing 路由表，Clean→Structure 子集經同步階段圖執行
 * （graph CLEAN_STRUCTURE_GRAPH，設計 §1.2 部分進入）。
 */

/**
 * 解析單一 pending Chunk（PDF 頁碼範圍或 EPUB 單章），回傳更新後的文件與新 Chunk 紀錄。
 * 既有已解析區塊、手動覆寫與閱讀進度完全保持不變。
 */
export async function loadPendingSegment(
  doc: DocumentRecord,
  buffer: ArrayBuffer,
  chunkIndex: number,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): Promise<{ doc: DocumentRecord; segmentPayload: SegmentPayload; meta: SegmentMeta }> {
  const segments = doc.segments;
  const target = segments?.find((c) => c.index === chunkIndex);
  if (!segments || !target || target.parseStatus !== 'pending') {
    throw new PipelineError('SEGMENT_NOT_FOUND', 'segment', `找不到可載入的分段（index=${chunkIndex}）。`);
  }
  const start = target.pageStart ?? 1;
  const end = target.pageEnd ?? start;
  const category = doc.category ?? 'prose';
  const fileName = doc.sourceRef || `${doc.title}.${doc.sourceFormat}`;

  // S7：續載同樣查 registry——supportsStagedLoad 宣告可續載格式，
  // structuredOutput 宣告產出是否已結構化，編排層不寫格式名分支。
  const { adapter, structuredOutput } = resolveSegmentRoute(doc.sourceFormat);
  const { degradations: _degradations, ...parsed } = await adapter.extract(
    { buffer, fileName },
    {
      range: { start, end },
      category,
      ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
      ...(doc.detectedLayout === 'horizontal' || doc.detectedLayout === 'vertical'
        ? { layoutDirection: doc.detectedLayout }
        : {}),
      ...(doc.styleState ? { priorStyleState: doc.styleState } : {}),
      // F2：首段已判定簡體並轉換，續載段強制同轉（不逐段重判比例）
      ...(doc.convertedFromSimplified ? { forceSimplifiedConversion: true } : {}),
    }
  );
  // 非 structured 格式續載走 Clean→Structure 階段子集（沿用既定
  // 類別與前段樣式）；structured 複合格式（PDF）產出經邊界型別
  // 轉換直通（M4，§4.4），錨點／旗標由下方合併邏輯補齊。
  const rawBlocks: StructuredBlock[] = structuredOutput
    ? toStructuredDoc(parsed, category).blocks.map((b) => ({ ...b }))
    : runCleanStructureStages(
        toExtractedDoc(parsed),
        { ...specifiedOrDefaultDecision(category), source: doc.categorySource ?? 'default' },
        { priorStyleState: doc.styleState },
      ).map((b) => ({ ...b }));
  const chunkSkippedImagePages = parsed.skippedImagePages ?? [];
  const chunkLargeImagePages = parsed.largeImagePages ?? [];

  const prevMaxOrder = doc.blocks.reduce((max, b) => Math.max(max, b.order), -1);
  const orderBase = Math.max(chunkIndex * 10_000, prevMaxOrder + 1);
  const glyphAppliedRaw =
    doc.glyphMap && Object.keys(doc.glyphMap).length > 0
      ? applyGlyphMapToBlocks(rawBlocks, doc.glyphMap)
      : rawBlocks;
  const prefixedBlocks = detectBlockQualityFlags(
    assignBlockAnchors(
      glyphAppliedRaw.map((b, i) => ({
        ...b,
        id: `c${chunkIndex}-${b.id || `b-${String(i + 1).padStart(3, '0')}`}`,
        order: orderBase + i,
      }))
    ),
    category
  );

  const rolePolicy =
    readingOptions !== undefined ? resolveRolePolicy({ readingOptions }) : undefined;
  const { sentences: rawSentences } = buildSentencesFromBlocks(
    prefixedBlocks,
    doc.primaryLang,
    mixedLangMode,
    rolePolicy,
    {
      category,
      repeatChorus: Boolean(readingOptions?.['sheet.repeatChorus']),
    }
  );
  // FinalBlock → 持久化形狀只在 SegmentPayload 邊界還原（空 flags 刪鍵，
  // 與舊路徑逐字一致）；中間流通為 Structured→Final（M5 型別強制）。
  const rawSegment: SegmentPayload = {
    index: chunkIndex,
    blocks: prefixedBlocks.map((b) =>
      fromFinalBlock({ ...b, anchor: b.anchor ?? '', flags: b.flags ?? [] }),
    ),
    sentences: rawSentences,
  };
  const { doc: mergedDoc, mergedSegment, updatedMeta } = mergeSegmentIntoDocument(
    doc,
    rawSegment,
    target,
    chunkSkippedImagePages,
    chunkLargeImagePages
  );
  // F3：續載段 PUA 字體紀錄聯集（同字元跨段多字體→歧義降級，不猜）
  const puaFonts = mergePuaFonts(doc.puaFonts, parsed.puaFonts);
  const nextDoc: DocumentRecord = puaFonts
    ? { ...mergedDoc, puaFonts }
    : mergedDoc;
  return { doc: nextDoc, segmentPayload: mergedSegment, meta: updatedMeta };
}
