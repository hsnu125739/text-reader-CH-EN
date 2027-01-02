import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  parseFetchedHtml,
  parseLocalFile,
  parsePastedText,
} from '../src/app/orchestrator';

function makeFile(data: BlobPart, name: string, type = ''): File {
  return new File([data], name, { type });
}

async function createMinimalDocxBuffer(): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`
  );
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
      <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
      <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style>
    </w:styles>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>文件主標題</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>副標題區塊</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>這是一段引言文字。</w:t></w:r></w:p>
        <w:p><w:r><w:t>這是正文內容，保留完整語意結構。</w:t></w:r></w:p>
      </w:body>
    </w:document>`
  );
  return zip.generateAsync({ type: 'arraybuffer' });
}

async function createMinimalEpubBuffer(options?: {
  drm?: boolean;
  fontObfuscationOnly?: boolean;
}): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles>
        <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
      </rootfiles>
    </container>`
  );

  if (options?.drm) {
    zip.file(
      'META-INF/encryption.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
        <enc:EncryptedData>
          <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
          <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
        </enc:EncryptedData>
      </encryption>`
    );
  } else if (options?.fontObfuscationOnly) {
    zip.file(
      'META-INF/encryption.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
        <enc:EncryptedData>
          <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
          <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/custom.ttf"/></enc:CipherData>
        </enc:EncryptedData>
      </encryption>`
    );
  }

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>測試電子書</dc:title>
      </metadata>
      <manifest>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine>
        <itemref idref="ch1"/>
        <itemref idref="ch2"/>
      </spine>
    </package>`
  );

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml">
      <body>
        <h1>第一章 啟程</h1>
        <p>這是第一章的內容。</p>
      </body>
    </html>`
  );
  zip.file(
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml">
      <body>
        <h2>第二章 探索</h2>
        <blockquote>名言佳句在此。</blockquote>
        <p>這是第二章的正文。</p>
      </body>
    </html>`
  );

  return zip.generateAsync({ type: 'arraybuffer' });
}

describe('多格式本機與網頁解析器（AC-04 / AC-06）', () => {
  it('TXT 支援 UTF-8、Big5、簡易標題偵測、裝飾線除噪與 500,000 字上限', async () => {
    const utf8Text = [
      '第一章 導論',
      '',
      '這是第一段正文。',
      '',
      '──────────',
      '',
      '一、背景說明',
      '',
      '這是第二段正文。',
    ].join('\n');

    const utf8Doc = await parseLocalFile(makeFile(utf8Text, 'notes.txt', 'text/plain'));
    expect(utf8Doc.sourceFormat).toBe('txt');
    // F2：章節編號升 heading（第一章／第二章），其餘角色不變
    expect(utf8Doc.blocks.map((b) => b.role)).toEqual(['heading', 'body', 'noise', 'numbered', 'body']);
    expect(utf8Doc.blocks[2].skipped).toBe(true);

    // Big5 編碼位元組：「中文測試」= A4 A4 A4 E5 B4 FA B8 D5
    const big5Bytes = new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5, 0xb4, 0xfa, 0xb8, 0xd5]);
    const big5Doc = await parseLocalFile(makeFile(big5Bytes, 'legacy-big5.txt'));
    expect(big5Doc.blocks[0].text).toBe('中文測試');

    // 超過 500,000 字元提示分檔
    expect(() => parsePastedText('字'.repeat(500_001))).toThrow(/500,000|分/);

    // 直接貼上支援簡易 Markdown 標題前綴（# / ## / ###）並去除前導 #
    const pastedMd = parsePastedText(
      '# 主標題\n\n## 副標題\n\n### 三級標題\n\n這是一段中英混排正文，含 API 說明。'
    );
    expect(pastedMd.title).toBe('主標題');
    expect(pastedMd.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '主標題'],
      ['heading', '副標題'],
      ['heading', '三級標題'],
      ['body', '這是一段中英混排正文，含 API 說明。'],
    ]);
  });

  it('Markdown 正確映射 h1-h3、quote、移除圖片與連結 URL、跳過程式碼區塊', async () => {
    const md = [
      '# 主標題',
      '',
      '## 次標題',
      '',
      '### 三級標題',
      '',
      '> 這是引言內容',
      '',
      '請參考 [官方文件](https://example.com/very/long/path) 以及 ![示意圖](https://example.com/img.png) 說明。',
      '',
      '```ts',
      'const secretCode = 42;',
      'console.log(secretCode);',
      '```',
      '',
      '結尾正文。',
    ].join('\n');

    const doc = await parseLocalFile(makeFile(md, 'guide.md', 'text/markdown'));
    expect(doc.sourceFormat).toBe('md');
    expect(doc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '主標題'],
      ['heading', '次標題'],
      ['heading', '三級標題'],
      ['quote', '這是引言內容'],
      ['body', '請參考 官方文件 以及 說明。'],
      ['body', '結尾正文。'],
    ]);
  });

  it('DOCX 保留語意結構，舊版 .doc 立即給予轉檔友善錯誤', async () => {
    await expect(
      parseLocalFile(makeFile(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]), 'old.doc'))
    ).rejects.toThrow(/另存為 \.docx/);

    const docxBuffer = await createMinimalDocxBuffer();
    const doc = await parseLocalFile(makeFile(docxBuffer, 'sample.docx'));
    expect(doc.sourceFormat).toBe('docx');
    expect(doc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '文件主標題'],
      ['heading', '副標題區塊'],
      ['quote', '這是一段引言文字。'],
      ['body', '這是正文內容，保留完整語意結構。'],
    ]);

    // 全粗體短段（無句末句號、非括號出處）自動升格 h1/h2 並成為書名
    const boldZip = new JSZip();
    boldZip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`
    );
    boldZip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    boldZip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>關懷者成全聚會</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>不照自己的個性照顧初信者</w:t></w:r></w:p>
          <w:p><w:r><w:t>一般正文內容。</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>（第二十二篇）</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    );
    const boldDoc = await parseLocalFile(
      makeFile(await boldZip.generateAsync({ type: 'arraybuffer' }), 'bold-headings.docx')
    );
    expect(boldDoc.title).toBe('關懷者成全聚會');
    expect(boldDoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '關懷者成全聚會'],
      ['heading', '不照自己的個性照顧初信者'],
      ['body', '一般正文內容。'],
      ['body', '（第二十二篇）'],
    ]);
  });

  it('EPUB 依 spine 順序解析章節、攔截 DRM 加密並放行僅字型混淆檔案', async () => {
    const epubBuf = await createMinimalEpubBuffer();
    const doc = await parseLocalFile(makeFile(epubBuf, 'book.epub'));
    expect(doc.title).toBe('測試電子書');
    expect(doc.blocks.map((b) => [b.pageNumber, b.role, b.text])).toEqual([
      [1, 'heading', '第一章 啟程'], // F2 章節編號升 heading
      [1, 'body', '這是第一章的內容。'],
      [2, 'heading', '第二章 探索'], // F2 章節編號升 heading
      [2, 'quote', '名言佳句在此。'],
      [2, 'body', '這是第二章的正文。'],
    ]);

    const drmBuf = await createMinimalEpubBuffer({ drm: true });
    await expect(parseLocalFile(makeFile(drmBuf, 'drm.epub'))).rejects.toThrow(
      /不支援受 DRM 保護的電子書/
    );

    const fontOnlyBuf = await createMinimalEpubBuffer({ fontObfuscationOnly: true });
    const fontDoc = await parseLocalFile(makeFile(fontOnlyBuf, 'font-obf.epub'));
    expect(fontDoc.blocks.length).toBe(5);
  });

  it('HTML Readability 去噪、SPA 空殼偵測與 Google Docs 語意提取', async () => {
    const articleHtml = `<!doctype html>
      <html>
        <head><title>科技專欄</title></head>
        <body>
          <nav><a href="/">首頁導覽列連結</a><a href="/about">關於我們</a></nav>
          <aside class="sidebar">熱門廣告推薦內容請立即購買</aside>
          <main>
            <article>
              <h1>深層閱讀的未來</h1>
              <p>在資訊過載的時代，透過語音朗讀搭配護眼閱讀排版，可以大幅降低雙眼疲勞，讓長篇文章的吸收變得更加從容與專注。</p>
              <h2>技術演進</h2>
              <blockquote>好的工具應當隱身於內容之後，只留下純粹的思考與聆聽。</blockquote>
              <p>現代瀏覽器已經具備強大的本地解析能力，不需要把私人文件上傳到遠端伺服器，就能完成多格式轉換與精準斷句，兼顧隱私與速度。</p>
            </article>
          </main>
          <footer>版權所有 2026</footer>
        </body>
      </html>`;

    const webDoc = await parseFetchedHtml(articleHtml, 'url', 'https://example.com/article');
    expect(webDoc.sourceFormat).toBe('url');
    const joined = webDoc.blocks.map((b) => b.text).join('\n');
    expect(joined).toContain('深層閱讀的未來');
    expect(joined).toContain('現代瀏覽器已經具備強大的本地解析能力');
    expect(joined).not.toContain('首頁導覽列連結');
    expect(joined).not.toContain('熱門廣告推薦');

    const spaHtml = `<!doctype html><html><body><div id="root">Loading...</div></body></html>`;
    await expect(
      parseFetchedHtml(spaHtml, 'url', 'https://spa.example.com')
    ).rejects.toThrow(/動態載入|複製內文貼上/);

    // Google Docs 短文件不應被 Readability 誤刪
    const gdocHtml = `<!doctype html>
      <html>
        <head><title>會議簡記 - Google 文件</title></head>
        <body>
          <h1>本週目標</h1>
          <p>完成解析器與單元測試。</p>
        </body>
      </html>`;
    const gdoc = await parseFetchedHtml(
      gdocHtml,
      'gdoc',
      'https://docs.google.com/document/d/abc/edit'
    );
    expect(gdoc.title).toBe('會議簡記');
    expect(gdoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '本週目標'],
      ['body', '完成解析器與單元測試。'],
    ]);
  });

  it('EPUB 濾除 Gutenberg 授權區塊、修正中文折行空白並升格章回標題；網頁濾除尾端電子報／相關文章', async () => {
    // 1. Gutenberg EPUB
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip');
    zip.file(
      'META-INF/container.xml',
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      'OEBPS/content.opf',
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>西遊記測試</dc:title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`
    );
    zip.file(
      'OEBPS/c1.xhtml',
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <div class="pg-boilerplate" id="pg-header"><h2>The Project Gutenberg eBook</h2><p>License header text.</p></div>
        <p>第一回 靈根育孕源流出</p>
        <p>將一元分為十二會，乃子、丑、寅\n、卯、辰、巳、午、未、申、酉、戌、亥。</p>
        <div class="pg-boilerplate" id="pg-footer"><p>End of Project Gutenberg license.</p></div>
      </body></html>`
    );
    const epubBuf = await zip.generateAsync({ type: 'arraybuffer' });
    const epubDoc = await parseLocalFile(makeFile(epubBuf, 'xyj.epub'));
    expect(epubDoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '第一回 靈根育孕源流出'], // F2 章回編號升 heading
      ['body', '將一元分為十二會，乃子、丑、寅、卯、辰、巳、午、未、申、酉、戌、亥。'],
    ]);

    // 2. 雜誌網頁：移除 #newsletter / #comments 與尾端 Also in / Next article
    const magHtml = `<!doctype html><html><head><title>Feature Story</title></head><body><article>
      <h1>Understanding Infinite Sets</h1>
      <p>Georg Cantor discovered that infinity comes in multiple distinct sizes, transforming modern mathematics and changing how scholars reason about sets and cardinality across analysis and logic.</p>
      <p>Historians examining nineteenth century correspondence recently uncovered new context about how the ideas were shared, debated, refined, and published in leading European journals of that era.</p>
      <div id="newsletter"><p>The Quanta Newsletter</p><p>Subscribe now</p></div>
      <h2>Also in Mathematics</h2>
      <p>Unrelated card link</p>
      <section id="comments"><h2>Comment on this article</h2></section>
      <h2>Next article</h2>
      <p>Another Story Title</p>
    </article></body></html>`;
    const magDoc = await parseFetchedHtml(magHtml, 'url', 'https://example.com/feature');
    const activeJoined = magDoc.blocks.filter((b) => !b.skipped).map((b) => b.text).join('\n');
    expect(activeJoined).toContain('Georg Cantor discovered');
    expect(activeJoined).not.toContain('Quanta Newsletter');
    expect(activeJoined).not.toContain('Also in Mathematics');
    expect(activeJoined).not.toContain('Next article');
  });

  it('HTML / Google Docs 巢狀清單保留母項純文字與行內節點不遺失', async () => {
    const nestedHtml = `<!doctype html>
      <html>
        <head><title>綱目 - Google 文件</title></head>
        <body>
          <ol>
            <li>母項純文字<ol><li>子項一</li><li>子項二</li></ol></li>
            <li><span>母項行內</span>文字<ol><li>子項三</li></ol></li>
          </ol>
        </body>
      </html>`;
    const gdoc = await parseFetchedHtml(
      nestedHtml,
      'gdoc',
      'https://docs.google.com/document/d/nested/edit'
    );
    expect(gdoc.blocks.map((b) => b.text)).toEqual([
      '母項純文字',
      '子項一',
      '子項二',
      '母項行內文字',
      '子項三',
    ]);
  });

  it('DOCX 還原段落直接與樣式繼承的自動編號前綴及 outlineLvl／經文／大點角色', async () => {
    // 1. 段落直接 <w:numPr>：壹/貳 + 一/二 + 插入另一 numId decimal 1/2 後接續三 + 貳重置為一
    const directZip = new JSZip();
    directZip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
      </Types>`
    );
    directZip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    directZip.file(
      'word/numbering.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseLegalSimplified"/><w:lvlText w:val="%1"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="taiwaneseCountingThousand"/><w:lvlText w:val="%2"/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`
    );
    directZip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第一大點：</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>中點甲</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>中點乙</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>細項甲</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>細項乙</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>中點丙</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第二大點：</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>重置中點</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    );
    const directDoc = await parseLocalFile(
      makeFile(await directZip.generateAsync({ type: 'arraybuffer' }), 'direct-num.docx')
    );
    expect(directDoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['numbered', '壹 第一大點：'],
      ['numbered', '一 中點甲'],
      ['numbered', '二 中點乙'],
      ['numbered', '1 細項甲'],
      ['numbered', '2 細項乙'],
      ['numbered', '三 中點丙'],
      ['numbered', '貳 第二大點：'],
      ['numbered', '一 重置中點'],
    ]);
    expect(directDoc.blocks.map((b) => b.level)).toEqual([1, 2, 2, 3, 3, 2, 1, 2]);

    // 2. 樣式繼承 <w:numPr> + <w:outlineLvl w:val="0"/> + 經文樣式
    const styleZip = new JSZip();
    styleZip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
        <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
      </Types>`
    );
    styleZip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    styleZip.file(
      'word/styles.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="WF1"><w:name w:val="標題"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="WF2"><w:name w:val="經文"/></w:style>
        <w:style w:type="paragraph" w:styleId="WF3"><w:name w:val="大點"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="12"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="WF4"><w:name w:val="abc點"/><w:pPr><w:numPr><w:ilvl w:val="3"/><w:numId w:val="12"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="WF5"><w:name w:val="括號一"/><w:pPr><w:numPr><w:ilvl w:val="4"/><w:numId w:val="12"/></w:numPr></w:pPr></w:style>
      </w:styles>`
    );
    styleZip.file(
      'word/numbering.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="11">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseLegalSimplified"/><w:lvlText w:val="%1"/></w:lvl>
          <w:lvl w:ilvl="3"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%4"/></w:lvl>
          <w:lvl w:ilvl="4"><w:start w:val="1"/><w:numFmt w:val="taiwaneseCountingThousand"/><w:lvlText w:val="(%5)"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="12"><w:abstractNumId w:val="11"/></w:num>
      </w:numbering>`
    );
    styleZip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="WF1"/></w:pPr><w:r><w:t>清晨系列</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="WF2"/></w:pPr><w:r><w:t>彼前三18 經文內容</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="WF3"/></w:pPr><w:r><w:t>關於主的所是：</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="WF4"/></w:pPr><w:r><w:t>先有敬拜</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="WF5"/></w:pPr><w:r><w:t>向己死</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    );
    const styleDoc = await parseLocalFile(
      makeFile(await styleZip.generateAsync({ type: 'arraybuffer' }), 'style-num.docx')
    );
    expect(styleDoc.title).toBe('清晨系列');
    expect(styleDoc.blocks.map((b) => [b.role, b.text])).toEqual([
      ['heading', '清晨系列'],
      ['quote', '彼前三18 經文內容'],
      ['numbered', '壹 關於主的所是：'],
      ['numbered', 'a 先有敬拜'],
      ['numbered', '(一) 向己死'],
    ]);
  });

  it('HTML 正確保留 pre(code)、table(欄名：內容) 與各類註腳容器(footnote)', async () => {
    const html = `<!doctype html>
      <html>
        <head><title>技術文件 - Google 文件</title></head>
        <body>
          <h1>系統說明</h1>
          <pre><code>const x = 1;\nconsole.log(x);</code></pre>
          <table>
            <thead><tr><th>項目</th><th>數值</th></tr></thead>
            <tbody>
              <tr><td>速度</td><td>120ms</td></tr>
              <tr><td>快取</td><td>200MB</td></tr>
            </tbody>
          </table>
          <table>
            <tr><td>無標頭A</td><td>無標頭B</td></tr>
          </table>
          <aside role="doc-footnote">側邊註腳說明</aside>
          <section class="footnotes">
            <ol>
              <li id="fn:1">第一條註腳</li>
              <li id="footnote-2">第二條註腳</li>
            </ol>
          </section>
          <div class="reflist">
            <ol><li>參考文獻一</li></ol>
          </div>
          <ol>
            <li id="fn3">獨立註腳項</li>
          </ol>
          <div>內嵌正文<aside role="doc-footnote">內嵌註腳</aside></div>
        </body>
      </html>`;
    const doc = await parseFetchedHtml(html, 'gdoc', 'https://docs.google.com/document/d/tech/edit');
    expect(doc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['heading', false, '系統說明'],
      ['code', true, 'const x = 1;\nconsole.log(x);'],
      ['table', false, '項目：速度；數值：120ms'],
      ['table', false, '項目：快取；數值：200MB'],
      ['table', false, '無標頭A；無標頭B'],
      ['footnote', true, '側邊註腳說明'],
      ['footnote', true, '第一條註腳'],
      ['footnote', true, '第二條註腳'],
      ['footnote', true, '參考文獻一'],
      ['footnote', true, '獨立註腳項'],
      ['body', false, '內嵌正文'],
      ['footnote', true, '內嵌註腳'],
    ]);
  });

  it('DOCX 從 footnotes.xml / endnotes.xml 擷取註腳且不誤將表格或 mammoth 註腳清單當正文', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
        <Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>
      </Types>`
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
        <Relationship Id="rIdEn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>
      </Relationships>`
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>主文內容</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:trPr><w:tblHeader/></w:trPr>
              <w:tc><w:p><w:r><w:t>欄位</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>內容</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>作者</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>測試</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`
    );
    zip.file(
      'word/footnotes.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
        <w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:t>...</w:t></w:r></w:p></w:footnote>
        <w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>這是真實註腳一。</w:t></w:r></w:p></w:footnote>
      </w:footnotes>`
    );
    zip.file(
      'word/endnotes.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:endnote>
        <w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t>這是真實尾註一。</w:t></w:r></w:p></w:endnote>
      </w:endnotes>`
    );
    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const doc = await parseLocalFile(makeFile(buf, 'notes-table.docx'));
    expect(doc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['body', false, '主文內容'],
      ['table', false, '欄位：作者；內容：測試'],
      ['footnote', true, '[1] 這是真實註腳一。'],
      ['footnote', true, '[1] 這是真實尾註一。'],
    ]);
  });

  it('P7 DOCX 內建 Caption / TOC 樣式與 core.xml 作者 meta 區塊（預設跳過）', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      </Types>`
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    zip.file(
      'docProps/core.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">
        <dc:creator>王小明</dc:creator>
        <dcterms:created>2026-12-01T10:00:00Z</dcterms:created>
      </cp:coreProperties>`
    );
    zip.file(
      'word/styles.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="H1"><w:name w:val="Heading 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="Cap"><w:name w:val="Caption"/></w:style>
        <w:style w:type="paragraph" w:styleId="Toc1"><w:name w:val="TOC 1"/></w:style>
      </w:styles>`
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>報告主標</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="Toc1"/></w:pPr><w:r><w:t>目錄項目一</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="Cap"/></w:pPr><w:r><w:t>系統架構圖說明</w:t></w:r></w:p>
          <w:p><w:r><w:t>正文內容。</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    );
    const doc = await parseLocalFile(
      makeFile(await zip.generateAsync({ type: 'arraybuffer' }), 'meta-cap-toc.docx')
    );
    expect(doc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['heading', false, '報告主標'],
      ['meta', true, '作者：王小明（2026-12-01）'],
      ['toc', true, '目錄項目一'],
      ['caption', false, '系統架構圖說明'],
      ['body', false, '正文內容。'],
    ]);
  });

  it('P7 HTML 支援 figcaption(caption)、doc-toc(toc)、短 aside(sidenote) 與 byline(meta)', async () => {
    const gdocHtml = `<!doctype html>
      <html>
        <head><title>語意測試 - Google 文件</title></head>
        <body>
          <h1>主標題</h1>
          <nav role="doc-toc"><ul><li>第一章 簡介</li><li>第二章 方法</li></ul></nav>
          <figure><figcaption>效能對照圖</figcaption></figure>
          <aside>這是一段簡短旁註說明。</aside>
          <aside><nav><a href="/">忽略含導覽的側欄</a></nav></aside>
          <p>正文句子。</p>
        </body>
      </html>`;
    const gdoc = await parseFetchedHtml(
      gdocHtml,
      'gdoc',
      'https://docs.google.com/document/d/p7/edit'
    );
    expect(gdoc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['heading', false, '主標題'],
      ['toc', true, '第一章 簡介'],
      ['toc', true, '第二章 方法'],
      ['caption', false, '效能對照圖'],
      ['sidenote', false, '這是一段簡短旁註說明。'],
      ['body', false, '正文句子。'],
    ]);

    const articleHtml = `<!doctype html>
      <html>
        <head><title>Author Byline Article</title></head>
        <body>
          <article>
            <h1>Deep Reading Design</h1>
            <p class="byline" rel="author">Jane Doe</p>
            <p>Modern reading interfaces benefit greatly from structural metadata extracted cleanly from semantic HTML documents and presented thoughtfully to the user without cluttering spoken audio.</p>
            <p>By preserving captions, side notes, and table of contents entries as distinct block roles, listeners can choose precisely the level of detail they prefer during each session.</p>
          </article>
        </body>
      </html>`;
    const webDoc = await parseFetchedHtml(articleHtml, 'url', 'https://example.com/byline');
    expect(webDoc.blocks.some((b) => b.role === 'meta' && b.skipped && b.text.includes('Jane Doe'))).toBe(true);
  });

  it('P7 EPUB3 nav / EPUB2 ncx 內建目錄升格章節標題並將目錄頁標記為 toc', async () => {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip');
    zip.file(
      'META-INF/container.xml',
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      'OEBPS/content.opf',
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB目錄測試</dc:title></metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
          <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine>
          <itemref idref="toc"/>
          <itemref idref="c1"/>
        </spine>
      </package>`
    );
    zip.file(
      'OEBPS/nav.xhtml',
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
        <nav epub:type="toc"><ol>
          <li><a href="ch1.xhtml">序曲與起點</a><ol><li><a href="ch1.xhtml#s1">小節甲</a></li></ol></li>
        </ol></nav>
        <nav epub:type="landmarks"><ol><li><a epub:type="toc" href="toc.xhtml">目錄</a></li></ol></nav>
      </body></html>`
    );
    zip.file(
      'OEBPS/toc.xhtml',
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>目錄</p><p>序曲與起點</p></body></html>`
    );
    zip.file(
      'OEBPS/ch1.xhtml',
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>序曲與起點</p><p>小節甲</p><p>章節正文。</p></body></html>`
    );
    const doc = await parseLocalFile(
      makeFile(await zip.generateAsync({ type: 'arraybuffer' }), 'nav-test.epub')
    );
    expect(doc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['toc', true, '目錄'],
      ['toc', true, '序曲與起點'],
      ['heading', false, '序曲與起點'],
      ['heading', false, '小節甲'],
      ['body', false, '章節正文。'],
    ]);
  });
});
