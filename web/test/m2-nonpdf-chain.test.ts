import type {
  ImportProgress,
  TemplateFingerprintRecord,
} from '@reader/shared';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import type { PipelineNotice } from '../src/app/notices';
import { degradationToNotice } from '../src/app/notices';
import { epubAdapter } from '../src/adapters/formats/non-pdf';
import { FORMAT_CAPABILITIES } from '../src/domain/capabilities';
import {
  loadPendingSegment,
  parseFetchedHtml,
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedText,
  parsePastedTextAsync,
} from '../src/app/orchestrator';
import { getCachedRawBuffer } from '../src/core/staged-loader';

/**
 * M2 非 PDF 全接測試（主流程階段契約設計 §6.2）：
 * 五格式＋url/gdoc 走階段鏈、Classify 分支依 capabilities
 * （supportsTemplate 閘門）、EPUB 分段首段＋續載子集、取消真取消。
 * 與舊路徑逐字等價由 corpus baseline 零差異護航；fake classify，不真打 AI。
 */

function makeFile(data: BlobPart, name: string, type = ''): File {
  return new File([data], name, { type });
}

async function minimalDocx(): Promise<ArrayBuffer> {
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
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>文件主標題</w:t></w:r></w:p><w:p><w:r><w:t>這是正文內容，保留完整語意結構。</w:t></w:r></w:p></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'arraybuffer' });
}

async function epubWithChapters(chapters: string[]): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file(
    'META-INF/container.xml',
    `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );
  const manifest = chapters
    .map((_, i) => `<item id="ch${i + 1}" href="ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('');
  const spine = chapters.map((_, i) => `<itemref idref="ch${i + 1}"/>`).join('');
  zip.file(
    'OEBPS/content.opf',
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>測試電子書</dc:title></metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`,
  );
  chapters.forEach((body, i) => {
    zip.file(
      `OEBPS/ch${i + 1}.xhtml`,
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`,
    );
  });
  return zip.generateAsync({ type: 'arraybuffer' });
}

const ARTICLE_HTML = `<!doctype html><html><head><title>科技專欄</title></head><body>
<nav><a href="/">首頁導覽列連結</a></nav><main><article>
<h1>深層閱讀的未來</h1>
<p>在資訊過載的時代，透過語音朗讀搭配護眼閱讀排版，可以大幅降低雙眼疲勞，讓長篇文章的吸收變得更加從容與專注。</p>
<h2>技術演進</h2>
<p>現代瀏覽器已經具備強大的本地解析能力，不需要把私人文件上傳到遠端伺服器，就能完成多格式轉換與精準斷句，兼顧隱私與速度。</p>
</article></main></body></html>`;

const GDOC_HTML = `<!doctype html><html><head><title>會議簡記 - Google 文件</title></head>
<body><h1>本週目標</h1><p>完成解析器與單元測試。</p></body></html>`;

describe('M2 五格式＋url/gdoc 接階段鏈', () => {
  it('md：進度序列與文案同舊路徑，fake classify 決策流入文件', async () => {
    const progress: ImportProgress[] = [];
    const doc = await parseLocalFile(
      makeFile('# 標題\n\n正文一句，內容足夠長。\n\n## 小節\n\n另一段正文。', 'guide.md'),
      (p) => progress.push(p),
      { classify: async () => ({ category: 'academic', confidence: 0.9 }) },
    );
    expect(progress).toEqual([
      { stage: 'reading', message: '正在讀取 guide.md…' },
      { stage: 'parsing', message: '正在解析 guide.md…' },
      { stage: 'analyzing', message: '正在進行分句與語系分析…' },
      { stage: 'done', message: '匯入完成' },
    ]);
    expect(doc.sourceFormat).toBe('md');
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('ai');
    expect(doc.blocks.some((b) => b.role === 'heading')).toBe(true);
    expect(doc.sentences.length).toBeGreaterThan(0);
  });

  it('docx：階段鏈產出文件，指定類別跳過 AI 分類', async () => {
    const classify = vi.fn(async () => ({ category: 'slides' as const, confidence: 0.9 }));
    const doc = await parseLocalFile(makeFile(await minimalDocx(), 'sample.docx'), undefined, {
      category: 'prose',
      classify,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(doc.sourceFormat).toBe('docx');
    expect(doc.categorySource).toBe('specified');
    expect(doc.blocks.map((b) => b.text)).toContain('這是正文內容，保留完整語意結構。');
  });

  it('epub（非分段）：章節進度逐章回報，產出同舊路徑形狀', async () => {
    const buf = await epubWithChapters([
      '<h1>第一章 啟程</h1><p>這是第一章的內容。</p>',
      '<h2>第二章 探索</h2><p>這是第二章的正文。</p>',
    ]);
    const progress: ImportProgress[] = [];
    const doc = await parseLocalFile(makeFile(buf, 'book.epub'), (p) => progress.push(p));
    expect(doc.sourceFormat).toBe('epub');
    expect(doc.segments).toBeUndefined();
    expect(progress.map((p) => p.message)).toEqual([
      '正在讀取 book.epub…',
      '正在解析 book.epub…',
      '正在解析 EPUB 第 1 / 2 章…',
      '正在解析 EPUB 第 2 / 2 章…',
      '正在進行分句與語系分析…',
      '匯入完成',
    ]);
    expect(progress[2]).toMatchObject({ current: 1, total: 2 });
    expect(doc.blocks.map((b) => b.pageNumber)).toEqual([1, 1, 2, 2]);
  });

  it('paste：async 分類與 sync 指定類別同走階段本體', async () => {
    const asyncDoc = await parsePastedTextAsync('第一章 導論\n\n這是一段正文內容。', '貼上', {
      classify: async () => ({ category: 'slides', confidence: 0.8 }),
    });
    expect(asyncDoc.sourceFormat).toBe('paste');
    expect(asyncDoc.category).toBe('slides');

    const syncDoc = parsePastedText('第一章 導論\n\n這是一段正文內容。', '貼上', {
      category: 'academic',
    });
    expect(syncDoc.category).toBe('academic');
    expect(syncDoc.categorySource).toBe('specified');
    expect(syncDoc.blocks.map((b) => b.text)).toEqual(asyncDoc.blocks.map((b) => b.text));
  });

  it('url/gdoc：階段鏈產出，gdoc 標題與區塊同舊路徑', async () => {
    const url = await parseFetchedHtmlAsync(ARTICLE_HTML, 'url', 'https://example.com/article', {
      classify: async () => ({ category: 'prose', confidence: 0.9 }),
    });
    expect(url.sourceFormat).toBe('url');
    expect(url.blocks.some((b) => b.text.includes('深層閱讀的未來'))).toBe(true);

    const gdoc = await parseFetchedHtml(GDOC_HTML, 'gdoc', 'https://docs.google.com/document/d/abc/edit');
    expect(gdoc.title).toBe('會議簡記');
    expect(gdoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '本週目標'],
      ['body', '完成解析器與單元測試。'],
    ]);
  });
});

describe('M2 Classify 分支依 capabilities', () => {
  it('supportsTemplate 閘門：url 啟用範本比對，txt/gdoc 不傳 matchTemplate', async () => {
    const matched = {
      id: 'tpl-1',
      category: 'academic',
    } as unknown as TemplateFingerprintRecord;
    const matchTemplate = vi.fn(() => matched);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));

    const url = await parseFetchedHtmlAsync(ARTICLE_HTML, 'url', 'https://example.com/a', {
      matchTemplate,
      classify,
    });
    expect(matchTemplate).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(url.category).toBe('academic');
    expect(url.categorySource).toBe('fingerprint');
    expect(url.analysis?.templateId).toBe('tpl-1');

    matchTemplate.mockClear();
    await parseLocalFile(makeFile('第一章 導論\n\n正文一句。', 'a.txt'), undefined, {
      matchTemplate,
      classify,
    });
    expect(matchTemplate).not.toHaveBeenCalled();

    await parseFetchedHtmlAsync(GDOC_HTML, 'gdoc', 'https://docs.google.com/x', {
      matchTemplate,
      classify,
    });
    expect(matchTemplate).not.toHaveBeenCalled();
  });

  it('capabilities 審計：每項宣告皆有消費端形狀（aiWindow／inputLimit／unitKind）', () => {
    expect(FORMAT_CAPABILITIES.pdf.aiWindow).toEqual({ kind: 'pages', pages: 20 });
    expect(FORMAT_CAPABILITIES.epub.aiWindow).toEqual({ kind: 'chapter' });
    expect(FORMAT_CAPABILITIES.txt.aiWindow).toEqual({ kind: 'blocks', blocks: 60, chars: 5_000 });
    expect(FORMAT_CAPABILITIES.epub.unitKind).toBe('chapter');
    expect(FORMAT_CAPABILITIES.pdf.supportsGlyphOcr).toBe(true);
    for (const [format, cap] of Object.entries(FORMAT_CAPABILITIES)) {
      if (format !== 'pdf') expect(cap.supportsGlyphOcr).toBe(false);
      expect(cap.inputLimit.kind).toBe(
        format === 'pdf' || format === 'epub' ? 'soft-bytes' : 'hard-chars',
      );
    }
  });

  it('Probe degradations 形狀：軟警告經 notice 映射可見化', async () => {
    const over = { byteLength: 100 * 1024 * 1024 + 1 } as ArrayBuffer;
    const probe = await epubAdapter.probe({ buffer: over, fileName: 'big.epub' });
    expect(probe.degradations).toEqual([
      expect.objectContaining({ stage: 'probe', code: 'SOFT_SIZE_WARNING' }),
    ]);
    expect(degradationToNotice(probe.degradations[0])).toMatchObject({
      kind: 'input',
      code: 'SOFT_SIZE_WARNING',
    });
    const small = await epubAdapter.probe({
      buffer: await epubWithChapters(['<p>短章。</p>']),
      fileName: 'small.epub',
    });
    expect(small.degradations).toEqual([]);
  });
});

describe('M2 EPUB 分段首段＋續載', () => {
  it('長篇 EPUB 首段走階段鏈（range 參數），續載走 Clean/Structure 子集', async () => {
    const para = `<p>${'這是一段用於分段測試的正文內容，長度足夠觸發章節預算切分。'.repeat(4)}</p>`;
    const chapter = (title: string) => `<h1>${title}</h1>${para.repeat(900)}`;
    const buf = await epubWithChapters([chapter('第一章 長篇'), chapter('第二章 長篇')]);
    const progress: ImportProgress[] = [];
    const notices: PipelineNotice[] = [];
    const doc = await parseLocalFile(makeFile(buf, 'long.epub'), (p) => progress.push(p), {
      onNotice: (n) => notices.push(n),
    });
    expect(doc.segments?.length).toBe(2);
    expect(doc.segments?.map((c) => c.parseStatus)).toEqual(['parsed', 'pending']);
    expect(doc.segments?.map((c) => c.label)).toEqual(['第 1 章', '第 2 章']);
    expect(doc.sourceTotalUnits).toBe(2);
    expect(doc.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.blocks.every((b) => b.pageNumber === 1)).toBe(true);
    expect(progress[1]).toEqual({
      stage: 'parsing',
      message: '長篇 EPUB（共 2 章），優先解析第 1–1 章…',
    });
    expect(getCachedRawBuffer(doc.id)).toBeDefined();

    const { doc: after, segmentPayload } = await loadPendingSegment(
      doc,
      buf,
      1,
      'auto_per_sentence',
    );
    expect(after.segments?.map((c) => c.parseStatus)).toEqual(['parsed', 'parsed']);
    expect(segmentPayload.blocks.length).toBeGreaterThan(0);
    expect(segmentPayload.blocks.every((b) => b.id.startsWith('c1-'))).toBe(true);
    expect(after.blocks.some((b) => b.pageNumber === 2)).toBe(true);
    expect(new Set(after.blocks.map((b) => b.id)).size).toBe(after.blocks.length);
    expect(after.sentences.map((s) => s.index)).toEqual(after.sentences.map((_, i) => i));
  });

  it('取消：md 分類途中 abort 不產出文件；paste 預先 abort 不進分類', async () => {
    const controller = new AbortController();
    await expect(
      parseLocalFile(makeFile('# 標題\n\n正文。', 'a.md'), undefined, {
        signal: controller.signal,
        classify: async () => {
          controller.abort();
          return { category: 'slides', confidence: 0.9 };
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const classify = vi.fn(async () => ({ category: 'slides' as const, confidence: 0.9 }));
    const pre = new AbortController();
    pre.abort();
    await expect(
      parsePastedTextAsync('正文內容一句。', '貼上', { signal: pre.signal, classify }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(classify).not.toHaveBeenCalled();
  });
});
