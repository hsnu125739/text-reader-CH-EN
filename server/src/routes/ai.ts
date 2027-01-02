import type { Hono } from 'hono';
import { HttpError } from '../errors.js';
import {
  classifyBlocksWithGemini,
  classifyDocumentCategoryWithGemini,
  classifyHierarchyWithGemini,
  classifyMergePairsWithGemini,
  classifyPagesWithGemini,
  isValidHierarchyKind,
  MAX_BLOCKS_PER_BATCH,
  MAX_CLASSIFY_TEXT_CHARS,
  MAX_PAGE_SAMPLE_CHARS,
  MAX_PAGES_PER_BATCH,
  MAX_PUA_ITEMS_PER_BATCH,
  MAX_PUA_SAMPLE_CHARS,
  MAX_PUA_SAMPLES_PER_ITEM,
  recognizePuaGlyphsWithGemini,
  type AiClassifyPageInput,
  type AiCleanBlockInput,
  type AiHierarchyItemInput,
  type AiMergePairInput,
  type PuaOcrItemInput,
} from '../gemini.js';
import { IMAGE_MAX_JSON_BYTES, parseJsonObject, type RouteContext } from './context.js';

/** AI 路由（O1 自 app.ts 拆分）：六個 ai-* 端點的輸入驗證＋Gemini 代理 */

const MAX_AI_TEXT_FIELD_CHARS = 500;
const MAX_AI_META_FIELD_CHARS = 128;

export function registerAiRoutes(app: Hono, ctx: RouteContext): void {
  app.post('/api/ai-clean', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!Array.isArray(body.blocks) || body.blocks.length === 0 || body.blocks.length > MAX_BLOCKS_PER_BATCH) {
      throw new HttpError(400, 'INVALID_INPUT', `blocks 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`);
    }

    const blocks: AiCleanBlockInput[] = body.blocks.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'blocks 元素格式錯誤。');
      }
      const { id, preview, charCount, pageNumber, prevTail } = item as Record<string, unknown>;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '區塊缺少有效 id。');
      }
      if (typeof preview !== 'string' || preview.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 preview 無效或過長。`);
      }
      if (
        typeof charCount !== 'number' ||
        !Number.isInteger(charCount) ||
        charCount < 0
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 charCount 無效。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 pageNumber 無效。`);
      }
      if (
        prevTail !== undefined &&
        (typeof prevTail !== 'string' || prevTail.length > MAX_AI_TEXT_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 prevTail 無效或過長。`);
      }
      return {
        id,
        preview,
        charCount,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
        ...(prevTail !== undefined ? { prevTail } : {}),
      };
    });

    const decisions = await classifyBlocksWithGemini(blocks, {
      apiKey: ctx.deps.geminiApiKey,
      model: ctx.deps.geminiModel,
      fetchFn: ctx.deps.fetchFn,
    });
    await ctx.noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-merge-pairs', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (
      !Array.isArray(body.pairs) ||
      body.pairs.length === 0 ||
      body.pairs.length > MAX_BLOCKS_PER_BATCH
    ) {
      throw new HttpError(400, 'INVALID_INPUT', `pairs 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`);
    }

    const pairs: AiMergePairInput[] = body.pairs.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'pairs 元素格式錯誤。');
      }
      const { id, prevTail, nextHead, pageNumber } = item as Record<string, unknown>;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '組別缺少有效 id。');
      }
      if (typeof prevTail !== 'string' || prevTail.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 prevTail 無效或過長。`);
      }
      if (typeof nextHead !== 'string' || nextHead.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 nextHead 無效或過長。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 pageNumber 無效。`);
      }
      return {
        id,
        prevTail,
        nextHead,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
      };
    });

    const decisions = await classifyMergePairsWithGemini(pairs, {
      apiKey: ctx.deps.geminiApiKey,
      model: ctx.deps.geminiModel,
      fetchFn: ctx.deps.fetchFn,
    });
    await ctx.noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-hierarchy', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!isValidHierarchyKind(body.kind)) {
      throw new HttpError(400, 'INVALID_INPUT', 'kind 必須為 heading 或 numbered。');
    }
    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > MAX_BLOCKS_PER_BATCH
    ) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `items 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`
      );
    }

    const items: AiHierarchyItemInput[] = body.items.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'items 元素格式錯誤。');
      }
      const { id, text, prefix, pageNumber, styleHint, groupId, groupCount } = item as Record<
        string,
        unknown
      >;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '項目缺少有效 id。');
      }
      if (typeof text !== 'string' || text.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 text 無效或過長。`);
      }
      if (
        prefix !== undefined &&
        (typeof prefix !== 'string' || prefix.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 prefix 無效或過長。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 pageNumber 無效。`);
      }
      if (
        styleHint !== undefined &&
        (typeof styleHint !== 'string' || styleHint.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 styleHint 無效或過長。`);
      }
      if (
        groupId !== undefined &&
        (typeof groupId !== 'string' || groupId.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 groupId 無效或過長。`);
      }
      if (
        groupCount !== undefined &&
        (typeof groupCount !== 'number' || !Number.isInteger(groupCount) || groupCount < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 groupCount 無效。`);
      }
      return {
        id,
        text,
        ...(prefix !== undefined ? { prefix } : {}),
        ...(pageNumber !== undefined ? { pageNumber } : {}),
        ...(styleHint !== undefined ? { styleHint } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(groupCount !== undefined ? { groupCount } : {}),
      };
    });

    const decisions = await classifyHierarchyWithGemini(body.kind, items, {
      apiKey: ctx.deps.geminiApiKey,
      model: ctx.deps.geminiModel,
      fetchFn: ctx.deps.fetchFn,
    });
    await ctx.noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-classify', async (c) => {
    const body = await parseJsonObject(c.req.raw, IMAGE_MAX_JSON_BYTES);
    if (typeof body.sampleText !== 'string' || body.sampleText.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', 'sampleText 必須為非空字串。');
    }
    if (body.sampleText.length > MAX_CLASSIFY_TEXT_CHARS) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `sampleText 長度不可超過 ${MAX_CLASSIFY_TEXT_CHARS} 字元。`
      );
    }

    let imageBase64: string | undefined;
    let imageMimeType: 'image/jpeg' | 'image/png' | undefined;
    if (body.imageBase64 !== undefined) {
      if (
        typeof body.imageBase64 !== 'string' ||
        body.imageBase64.length === 0 ||
        body.imageBase64.length > 300_000
      ) {
        throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 格式無效或超過大小上限。');
      }
      if (body.imageMimeType !== 'image/jpeg' && body.imageMimeType !== 'image/png') {
        throw new HttpError(400, 'INVALID_INPUT', 'imageMimeType 必須為 image/jpeg 或 image/png。');
      }
      imageBase64 = body.imageBase64;
      imageMimeType = body.imageMimeType;
    }

    const result = await classifyDocumentCategoryWithGemini(
      { sampleText: body.sampleText, imageBase64, imageMimeType },
      {
        apiKey: ctx.deps.geminiApiKey,
        model: ctx.deps.geminiModel,
        fetchFn: ctx.deps.fetchFn,
      }
    );
    await ctx.noteAiRequest();
    return c.json(result);
  });

  app.post('/api/ai-classify-pages', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!Array.isArray(body.pages) || body.pages.length === 0 || body.pages.length > MAX_PAGES_PER_BATCH) {
      throw new HttpError(400, 'INVALID_INPUT', `pages 必須為 1 至 ${MAX_PAGES_PER_BATCH} 筆的陣列。`);
    }

    const seenPages = new Set<number>();
    const pages: AiClassifyPageInput[] = body.pages.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'pages 元素格式錯誤。');
      }
      const { pageNumber, sampleText } = item as Record<string, unknown>;
      if (
        typeof pageNumber !== 'number' ||
        !Number.isInteger(pageNumber) ||
        pageNumber < 1 ||
        seenPages.has(pageNumber)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', 'pageNumber 必須為不重複的正整數。');
      }
      seenPages.add(pageNumber);
      if (
        typeof sampleText !== 'string' ||
        sampleText.trim().length === 0 ||
        sampleText.length > MAX_PAGE_SAMPLE_CHARS
      ) {
        throw new HttpError(
          400,
          'INVALID_INPUT',
          `第 ${pageNumber} 頁的 sampleText 必須為非空字串且不超過 ${MAX_PAGE_SAMPLE_CHARS} 字元。`
        );
      }
      return { pageNumber, sampleText };
    });

    const results = await classifyPagesWithGemini(pages, {
      apiKey: ctx.deps.geminiApiKey,
      model: ctx.deps.geminiModel,
      fetchFn: ctx.deps.fetchFn,
    });
    await ctx.noteAiRequest();
    return c.json({ pages: results });
  });

  app.post('/api/ai-ocr-glyphs', async (c) => {
    const body = await parseJsonObject(c.req.raw, IMAGE_MAX_JSON_BYTES);
    if (typeof body.imageBase64 !== 'string' || body.imageBase64.length === 0 || body.imageBase64.length > 300_000) {
      throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 格式無效或超過大小上限。');
    }
    if (body.imageMimeType !== 'image/png' && body.imageMimeType !== 'image/jpeg') {
      throw new HttpError(400, 'INVALID_INPUT', 'imageMimeType 必須為 image/png 或 image/jpeg。');
    }
    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > MAX_PUA_ITEMS_PER_BATCH
    ) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `items 必須為 1 至 ${MAX_PUA_ITEMS_PER_BATCH} 筆的陣列。`
      );
    }

    const seenNums = new Set<number>();
    const items: PuaOcrItemInput[] = body.items.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'items 元素格式錯誤。');
      }
      const { num, samples } = item as Record<string, unknown>;
      if (
        typeof num !== 'number' ||
        !Number.isInteger(num) ||
        num < 1 ||
        num > MAX_PUA_ITEMS_PER_BATCH ||
        seenNums.has(num)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', 'item.num 必須為不重複的正整數。');
      }
      seenNums.add(num);
      if (!Array.isArray(samples) || samples.length > MAX_PUA_SAMPLES_PER_ITEM) {
        throw new HttpError(
          400,
          'INVALID_INPUT',
          `#${num} 的 samples 必須為最多 ${MAX_PUA_SAMPLES_PER_ITEM} 筆的陣列。`
        );
      }
      const cleanSamples = samples.map((s) => {
        if (typeof s !== 'string' || s.length > MAX_PUA_SAMPLE_CHARS) {
          throw new HttpError(
            400,
            'INVALID_INPUT',
            `#${num} 的前後文範例無效或超過 ${MAX_PUA_SAMPLE_CHARS} 字元。`
          );
        }
        return s.trim();
      });
      return { num, samples: cleanSamples };
    });

    const result = await recognizePuaGlyphsWithGemini(
      {
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
        items,
      },
      {
        apiKey: ctx.deps.geminiApiKey,
        visionModel: ctx.deps.geminiVisionModel,
        visionFallbackModel: ctx.deps.geminiVisionFallbackModel,
        fetchFn: ctx.deps.fetchFn,
      }
    );
    await ctx.noteAiRequest();
    return c.json(result);
  });
}
