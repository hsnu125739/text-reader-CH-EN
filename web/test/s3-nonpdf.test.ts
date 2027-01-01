import JSZip from 'jszip';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  docxAdapter,
  epubAdapter,
  htmlAdapter,
  mdAdapter,
  pasteAdapter,
  txtAdapter,
} from '../src/adapters/formats/non-pdf';
import { capabilitiesOf } from '../src/domain/capabilities';
import {
  assertHardCharLimit,
  assertStorageQuotaForBytes,
  softSizeDegradation,
} from '../src/app/input-boundary';
import { withStorageNotice, type PipelineNotice } from '../src/app/notices';
import {
  parseFetchedHtml,
  parseLocalFile,
  parsePastedText,
  parsePastedTextAsync,
} from '../src/app/orchestrator';
import {
  applyRulesForCategory,
  applyRulesWithContext,
  type BlockRule,
} from '../src/core/rule-registry';
import {
  expandBibleReferencesForSpeech as bibleExpand,
  isValidBibleChapter,
} from '../src/domain/bible';
import {
  PipelineError,
  friendlyErrorMessage,
  wrapUnknownPipelineError,
} from '../src/domain/errors';

import type { TextBlock } from '@reader/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeFile(data: BlobPart, name: string): File {
  return new File([data], name);
}

async function docxBufferWithText(text: string): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'arraybuffer' });
}

const block = (text: string): TextBlock => ({
  id: 'b-001',
  order: 0,
  role: 'body',
  ruleRole: 'body',
  text,
  skipped: false,
});

describe('S3 非 PDF 管線統一', () => {
  it('五 adapter capabilities 與 registry 一致、分類時機 post-extract（Q-01）', () => {
    for (const a of [txtAdapter, mdAdapter, docxAdapter, epubAdapter, pasteAdapter, htmlAdapter('url'), htmlAdapter('gdoc')]) {
      expect(a.capabilities).toBe(capabilitiesOf(a.format));
      expect(a.capabilities.classifyTiming).toBe('post-extract');
    }
    expect(txtAdapter.capabilities.inputLimit).toEqual({ kind: 'hard-chars', maxChars: 500_000 });
    expect(epubAdapter.capabilities.inputLimit.kind).toBe('soft-bytes');
  });

  it('空內容全格式報錯不建文件（C-171）', async () => {
    await expect(parseLocalFile(makeFile('', 'empty.txt'))).rejects.toMatchObject({
      name: 'PipelineError',
      code: 'EMPTY_CONTENT',
    });
    await expect(parseLocalFile(makeFile('  \n\n ', 'empty.md'))).rejects.toBeInstanceOf(PipelineError);
    expect(() => parsePastedText('   ')).toThrow(PipelineError);
    await expect(parsePastedTextAsync('')).rejects.toMatchObject({ code: 'EMPTY_CONTENT' });
    await expect(parseLocalFile(makeFile(new ArrayBuffer(0), 'empty.docx'))).rejects.toMatchObject({
      code: 'EMPTY_CONTENT',
    });
    await expect(parseLocalFile(makeFile(new ArrayBuffer(0), 'empty.epub'))).rejects.toMatchObject({
      code: 'EMPTY_CONTENT',
    });
    await expect(parseFetchedHtml('', 'url', 'https://example.com')).rejects.toMatchObject({
      code: 'EMPTY_CONTENT',
    });
    // 僅裝飾線亦視為無可讀內容
    expect(() => parsePastedText('──────────')).toThrow(/未包含可讀取/);
  });

  it('50 萬字硬上限：txt/md/貼上/docx 抽出/網頁抽出（D-05）', async () => {
    const over = '字'.repeat(500_001);
    await expect(parseLocalFile(makeFile(over, 'big.txt'))).rejects.toMatchObject({
      code: 'INPUT_TOO_LARGE',
    });
    await expect(parseLocalFile(makeFile(over, 'big.md'))).rejects.toMatchObject({
      code: 'INPUT_TOO_LARGE',
    });
    expect(() => parsePastedText(over)).toThrow(/500,000/);
    const docx = await docxBufferWithText(over);
    await expect(parseLocalFile(makeFile(docx, 'big.docx'))).rejects.toMatchObject({
      code: 'INPUT_TOO_LARGE',
    });
    const gdocHtml = `<html><head><title>t</title></head><body><p>${over}</p></body></html>`;
    await expect(
      parseFetchedHtml(gdocHtml, 'gdoc', 'https://docs.google.com/x'),
    ).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE' });
    // 恰 50 萬字不誤擋（邊界單元斷言，避免整份 finalize 成本）
    expect(() => assertHardCharLimit(500_000, '貼上文字')).not.toThrow();
    expect(() => assertHardCharLimit(500_001, '貼上文字')).toThrow(PipelineError);
  });

  it('PDF/EPUB 100MB 軟警告介面：超門檻回 degradation 不 throw、未超為 null', () => {
    const over = 100 * 1024 * 1024 + 1;
    expect(softSizeDegradation('epub', over)).toMatchObject({
      stage: 'probe',
      code: 'SOFT_SIZE_WARNING',
    });
    expect(softSizeDegradation('pdf', over)?.stage).toBe('probe');
    expect(softSizeDegradation('epub', 1024)).toBeNull();
    expect(softSizeDegradation('txt', over)).toBeNull();
  });

  it('IDB 配額檢查介面：不足明確報錯、足夠/無法估計放行', async () => {
    await expect(
      assertStorageQuotaForBytes(1000, async () => ({ usage: 900, quota: 1000 })),
    ).rejects.toMatchObject({ code: 'STORAGE_FAILED' });
    await expect(
      assertStorageQuotaForBytes(50, async () => ({ usage: 900, quota: 1000 })),
    ).resolves.toBeUndefined();
    await expect(
      assertStorageQuotaForBytes(1000, async () => {
        throw new Error('no estimate');
      }),
    ).resolves.toBeUndefined();
  });

  it('友善訊息：未知例外包裝、原始錯誤留 console、UI 只見友善訊息', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrapped = wrapUnknownPipelineError(new Error('mammoth internal stack'), {
      code: 'EXTRACT_FAILED',
      stage: 'extract',
      userMessage: '無法讀取此檔案，請確認後再試。',
    });
    expect(wrapped).toBeInstanceOf(PipelineError);
    expect(wrapped.userMessage).not.toContain('mammoth');
    expect(spy).toHaveBeenCalled();
    expect(friendlyErrorMessage(wrapped, 'fallback')).toBe('無法讀取此檔案，請確認後再試。');
    expect(friendlyErrorMessage(new Error('raw'), '通用失敗訊息')).toBe('通用失敗訊息');
    spy.mockRestore();
  });

  it('不支援格式為 PipelineError（舊分派碼已刪）', async () => {
    await expect(parseLocalFile(makeFile('x', 'a.xyz'))).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
    });
    await expect(parseLocalFile(makeFile('x', 'a.doc'))).rejects.toMatchObject({
      code: 'LEGACY_DOC',
    });
  });

  it('分類降級 notice 觸發（C-167）：AI 分類失敗非阻斷提示', async () => {
    const notices: PipelineNotice[] = [];
    const doc = await parsePastedTextAsync('這是一段測試內容，用於分類降級。', '測試', {
      classify: async () => {
        throw new Error('ai down');
      },
      onNotice: (n) => notices.push(n),
    });
    expect(doc.category).toBe('prose');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'classify', code: 'CLASSIFY_FAILED' });
  });

  it('儲存失敗 notice 觸發（C-167）：失敗回 ok:false＋提示、成功透傳', async () => {
    const notices: PipelineNotice[] = [];
    const fail = await withStorageNotice(
      async () => {
        throw new Error('quota');
      },
      (n) => notices.push(n),
    );
    expect(fail.ok).toBe(false);
    expect(notices[0]).toMatchObject({ kind: 'storage', code: 'STORAGE_FAILED' });
    const ok = await withStorageNotice(async () => 42, (n) => notices.push(n));
    expect(ok).toEqual({ ok: true, value: 42 });
    expect(notices).toHaveLength(1);
  });

  it('規則 throw 跳過該條＋降級提示（D-04），其餘規則照常', () => {
    const seenCtx: unknown[] = [];
    const rules: BlockRule[] = [
      {
        id: 'test.boom',
        description: 'throw',
        appliesTo: 'common',
        apply: () => {
          throw new Error('boom');
        },
      },
      {
        id: 'test.mark',
        description: 'mark',
        appliesTo: 'common',
        apply: (blocks, ctx) => {
          seenCtx.push({ category: ctx.category, features: ctx.features });
          return blocks.map((b) => ({ ...b, role: 'quote' as const, ruleRole: 'quote' as const }));
        },
      },
    ];
    const degradations: unknown[] = [];
    const out = applyRulesForCategory([block('正文內容。')], 'academic', ['code'], {
      rules,
      onDegradation: (d) => degradations.push(d),
    });
    expect(out[0].role).toBe('quote');
    expect(out[0].text).toBe('正文內容。');
    expect(degradations).toHaveLength(1);
    expect(degradations[0]).toMatchObject({ stage: 'rule', code: 'RULE_SKIPPED' });
    // RuleContext 等價傳遞 category/features
    expect(seenCtx[0]).toEqual({ category: 'academic', features: ['code'] });

    const withCtx = applyRulesWithContext([block('正文。')], { category: 'prose', features: [] }, rules);
    expect(withCtx.degradations).toHaveLength(1);
    expect(withCtx.blocks[0].text).toBe('正文。');
  });

  it('bible.ts 單一住所：M3 起 cleaner re-export 已刪，消費者直 import domain', () => {
    expect(existsSync(path.join(HERE, '../src/core/cleaner.ts'))).toBe(false);
    expect(isValidBibleChapter('羅', 8)).toBe(true);
    expect(isValidBibleChapter('羅', 99)).toBe(false);
    expect(bibleExpand('（彼前三18）')).toContain('彼得前書');
  });

  it('shadow 等價：txt/md/html 經 adapter 產出與舊路徑相同區塊文字', async () => {
    const txt = await parseLocalFile(makeFile('第一章 導論\n\n正文一句。', 'a.txt'));
    expect(txt.blocks.map((b) => b.text)).toEqual(['第一章 導論', '正文一句。']);
    const md = await parseLocalFile(makeFile('# 標題\n\n正文一句。', 'a.md'));
    expect(md.blocks.map((b) => b.text)).toEqual(['標題', '正文一句。']);
    const html = await parseFetchedHtml(
      '<html><head><title>文件</title></head><body><h1>標題</h1><p>正文一句，內容足夠長以通過擷取。</p></body></html>',
      'gdoc',
      'https://docs.google.com/x',
    );
    expect(html.blocks.map((b) => b.text)).toContain('正文一句，內容足夠長以通過擷取。');
  });
});
