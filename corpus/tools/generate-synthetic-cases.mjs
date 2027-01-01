/**
 * 產生 corpus/public 下合成二進位案例（docx-prose / epub-prose）的 source 檔。
 * 內容皆為合成繁體中文；固定 zip 時間戳與 STORE 壓縮，讓重跑產出位元組一致。
 *
 * 用法（repo 根目錄）：node corpus/tools/generate-synthetic-cases.mjs
 * 之後若內容有變，需依 Q-18 流程更新 baseline（見 corpus/README.md）。
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const FIXED_DATE = new Date('1980-01-01T00:00:00Z');

function addFile(zip, name, content) {
  zip.file(name, content, { date: FIXED_DATE });
}

async function writeZip(zip, relativePath) {
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  const target = path.join(PUBLIC_DIR, relativePath);
  writeFileSync(target, buffer);
  console.log(`wrote ${target} (${buffer.length} bytes)`);
}

async function generateDocxProse() {
  const zip = new JSZip();
  addFile(
    zip,
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`
  );
  addFile(
    zip,
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`
  );
  addFile(
    zip,
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
      <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
      <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style>
    </w:styles>`
  );
  addFile(
    zip,
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>社區讀書會年度回顧</w:t></w:r></w:p>
      <w:p><w:r><w:t>今年讀書會共聚會二十四次，成員從八人成長到十五人。大家輪流導讀，從散文、小說到科普著作，討論的深度與廣度都明顯提升。</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>最受歡迎的三本書</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>閱讀不是逃避生活，而是為了更清楚地回到生活。</w:t></w:r></w:p>
      <w:p><w:r><w:t>明年我們計畫加入朗讀分享環節，讓每位成員都能用聲音詮釋自己最喜歡的段落，也邀請社區長輩一同參與。</w:t></w:r></w:p>
    </w:body></w:document>`
  );
  await writeZip(zip, 'docx-prose/source.docx');
}

async function generateEpubProse() {
  const zip = new JSZip();
  addFile(zip, 'mimetype', 'application/epub+zip');
  addFile(
    zip,
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`
  );
  addFile(
    zip,
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>燈塔守望者</dc:title><dc:language>zh-Hant</dc:language></metadata>
      <manifest>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
    </package>`
  );
  addFile(
    zip,
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>第一章 海霧</h1>
      <p>海霧在黃昏時漫上礁石，燈塔的光束一圈又一圈掃過海面。守望者老陳把茶杯放在窗邊，靜靜聽著遠處的霧笛聲。</p>
      <p>這是他守塔的第三十年。每一盞燈、每一道階梯，他都熟悉得像自己的掌紋。</p>
    </body></html>`
  );
  addFile(
    zip,
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>第二章 來信</h1>
      <blockquote>燈光所到之處，就是回家的方向。</blockquote>
      <p>郵差送來一封沒有署名的信，信裡只有一張泛黃的照片。老陳看著照片，久久沒有說話，窗外的海浪輕輕拍打著礁石。</p>
    </body></html>`
  );
  await writeZip(zip, 'epub-prose/source.epub');
}

await generateDocxProse();
await generateEpubProse();
