/**
 * 產生 corpus/public 下合成二進位案例的 source 檔：
 * - docx-prose / epub-prose：固定 zip 時間戳與 STORE 壓縮，重跑位元組一致。
 * - prose-pdf / vertical-pdf（pdf.ts 解構階段 0 T1/T2）：以 web/test/pdf-builder.ts
 *   程式產生真實 PDF 二進位（內容原創合成、license synthetic），產出無時間戳，
 *   重跑位元組一致。真實 prose／直排檔為已知缺口，待使用者提供後替換本合成案例
 *   （屆時依 Q-18 人審 baseline 差異）。匯入 .ts 需 Node >= 22.18（type stripping）；
 *   source.pdf 已提交 git，CI 不需重跑本工具。
 *
 * 用法（repo 根目錄）：node corpus/tools/generate-synthetic-cases.mjs
 * 之後若內容有變，需依 Q-18 流程更新 baseline（見 corpus/README.md）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { buildPdfBytes } from '../../web/test/pdf-builder.ts';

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

// ---- prose-pdf（T1）：三頁橫排散文，含重複頁首、頁碼、標題層級與段落間距 ----
function prosePage(pageNumber, heading, headingSize, paragraphs) {
  const ops = [
    // 重複頁首（top band、偏小字級）與獨立頁碼（bottom band）：應除噪
    { text: '河畔散步手記', x: 72, y: 752, fontSize: 10, font: 'cjk' },
    { text: `- ${pageNumber} -`, x: 295, y: 38, fontSize: 10 },
    { text: heading, x: 72, y: 705, fontSize: headingSize, font: 'cjk-bold' },
  ];
  let y = 662;
  for (const paragraph of paragraphs) {
    // 以 34 字折行模擬真實散文排版（末行自然較短）
    const lines = paragraph.match(/.{1,34}/g) ?? [];
    for (const line of lines) {
      ops.push({ text: line, x: 72, y, fontSize: 12, font: 'cjk' });
      y -= 22;
    }
    y -= 16; // 段落間距
  }
  return { ops };
}

function generateProsePdf() {
  // 注意：pdf-builder CJK 以單字節 CID 編碼，單檔 distinct 字元須 < 222，故文案刻意重用詞彙
  const pages = [
    prosePage(1, '清晨的河畔', 20, [
      '清晨的河面浮著薄霧，岸邊的草葉沾滿露水。我沿著小路慢慢走，聽水鳥在蘆葦間輕聲鳴叫。橋影倒映在水裡，隨著微風輕輕晃動。這樣的早晨不需要趕路，心也會慢慢安靜下來。',
      '賣早餐的阿姨擺好攤位，蒸籠冒著白煙。豆漿的香氣飄過街角，她笑著問我要不要茶葉蛋。我點點頭，在小桌邊坐下，慢慢吃早餐。',
    ]),
    prosePage(2, '橋邊的市集', 16, [
      '週末市集很熱鬧，農夫帶來新鮮蔬菜。孩子圍著賣花的人，我買了一束向日葵。攤販說今年雨水充足，瓜果長得特別好。',
      '回家路上遇見陳伯伯，他牽著小狗走過石橋。我們聊起河岸步道，希望秋天前能整理完成。',
    ]),
    prosePage(3, '把日子過慢一點', 16, [
      '午後坐在窗邊讀書，陽光落在書頁上。讀到喜歡的段落，我停下來望著窗外的雲。生活留一點空白，反而能看見平常忽略的風景。',
      '傍晚走到河邊，天空染成橘紅色。我把散步寫進筆記，提醒自己慢慢走路。',
    ]),
  ];
  writePdf(pages, 'prose-pdf/source.pdf');
}

// ---- vertical-pdf（T2）：兩頁直排書信，右至左欄序、段落大欄距、橫排頁碼 ----
function verticalPage(pageNumber, title, columnGroups) {
  const ops = [{ text: `- ${pageNumber} -`, x: 295, y: 38, fontSize: 10 }];
  if (title) {
    Array.from(title).forEach((ch, i) => {
      ops.push({ text: ch, x: 525, y: 700 - i * 30, fontSize: 20, font: 'cjk-bold' });
    });
  }
  let x = 455;
  for (const columns of columnGroups) {
    for (const column of columns) {
      Array.from(column).forEach((ch, i) => {
        ops.push({ text: ch, x, y: 700 - i * 23, fontSize: 16, font: 'cjk' });
      });
      x -= 38;
    }
    x -= 34; // 段落大欄距
  }
  // 串流刻意以左至右寫入，證明還原依賴座標而非串流順序（同 pdf.test.ts 直排案例）
  ops.sort((a, b) => a.x - b.x || b.y - a.y);
  return { ops };
}

function generateVerticalPdf() {
  const pages = [
    verticalPage(1, '山間書信', [
      [
        '親愛的朋友好久沒有寫信給你了',
        '近來可好嗎山裡的秋天來得早',
        '楓葉已經紅了一半清晨推開窗',
        '霧氣從溪谷慢慢升起鳥聲清脆',
      ],
      [
        '每天傍晚我沿著山路散步看夕陽',
        '把遠山染成金色心裡十分平靜',
        '希望你有空來山裡住幾天一起',
        '喝茶看雲聊聊這些年的變化。',
      ],
    ]),
    verticalPage(2, null, [
      [
        '收到你的回信我很高興知道你',
        '一切安好工作也漸漸穩定下來',
        '城市的生活雖然忙碌但你總能',
        '找到屬於自己的小小快樂真好',
      ],
      [
        '等到冬天第一場雪落下時我會',
        '再寫信給你附上山裡的照片',
        '願你平安健康我們春天再相見',
        '祝福你每天都有好心情與好夢。',
      ],
    ]),
  ];
  writePdf(pages, 'vertical-pdf/source.pdf');
}

function writePdf(pages, relativePath) {
  const target = path.join(PUBLIC_DIR, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  const buffer = Buffer.from(buildPdfBytes(pages));
  writeFileSync(target, buffer);
  console.log(`wrote ${target} (${buffer.length} bytes)`);
}

await generateDocxProse();
await generateEpubProse();
generateProsePdf();
generateVerticalPdf();
