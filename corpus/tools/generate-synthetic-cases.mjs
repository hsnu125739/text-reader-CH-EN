/**
 * 產生 corpus/public 下合成二進位案例的 source 檔：
 * - docx-prose / epub-prose：固定 zip 時間戳與 STORE 壓縮，重跑位元組一致。
 * - prose-pdf / vertical-pdf（pdf.ts 解構階段 0 T1/T2）：以 web/test/pdf-builder.ts
 *   程式產生真實 PDF 二進位（內容原創合成、license synthetic），產出無時間戳，
 *   重跑位元組一致。真實 prose／直排檔為已知缺口，待使用者提供後替換本合成案例
 *   （屆時依 Q-18 人審 baseline 差異）。匯入 .ts 需 Node >= 22.18（type stripping）；
 *   source.pdf 已提交 git，CI 不需重跑本工具。
 * - 雙欄 A+B+D 案例（2027-01-02）：two-column-narrow-gutter-pdf（欄溝 1.15×字級）、
 *   two-column-partial-table-pdf（跨度約 38% 頁高）、two-column-sidebar-pdf
 *   （75/25 側欄）、toc-leader-guard-pdf（點線目錄誤切護欄）、
 *   slides-two-column-pdf（每側 2 列）、bible-outline-number-guard-pdf
 *   （綱目編號欄誤切護欄）、bible-verse-label-column-pdf（節號窄欄歸位）。
 * - 修法 C 案例（2027-01-02）：mixed-layout-multi-band-pdf（全寬段夾兩個
 *   雙欄帶，遞迴切分逐帶左→右）、framed-table-pdf（線框表格原子化逐列）。
 *   幾何與 web/test/pdf-recursive-cut.test.ts 對應案例一致。
 *   幾何與 web/test/pdf-two-column.test.ts 對應單元測試一致（CJK 單字寬 = 字級，
 *   欄溝／跨度可精確控制；單檔 distinct 字元 < 222）。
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

// ---- 雙欄 A+B+D 合成案例（幾何同 web/test/pdf-two-column.test.ts）----
const cjkOp = (text, x, y, fontSize = 12) => ({ text, x, y, fontSize, font: 'cjk' });

function generateTwoColumnNarrowGutterPdf() {
  // 字級 12，左欄 x72 寬 15 字（至 252），欄溝 13.8pt = 1.15×字級（舊門檻 1.3× 漏切）
  const left = [
    '清晨的河面浮著薄霧，岸邊草葉沾',
    '滿露水，我沿著小路慢慢走，聽水',
    '鳥在蘆葦間輕聲鳴叫，橋影倒映在',
    '水裡隨著微風輕輕晃動。',
    '賣早餐的阿姨擺好攤位，蒸籠冒著',
    '白煙，豆漿香氣飄過街角。',
    '她笑著問我要不要茶葉蛋。',
  ];
  const right = [
    '午後坐在窗邊讀書，陽光落在書頁',
    '上，讀到喜歡的段落，我停下來望',
    '著窗外的雲，生活留一點空白反',
    '而能看見平常忽略的風景。',
    '傍晚走到河邊，天空染成橘紅色',
    '我把散步寫進筆記，提醒自己慢',
    '慢走路，也慢慢看日子。',
  ];
  const ops = [
    ...left.map((t, i) => cjkOp(t, 72, 680 - i * 22)),
    ...right.map((t, i) => cjkOp(t, 265.8, 680 - i * 22)),
  ];
  writePdf([{ ops }], 'two-column-narrow-gutter-pdf/source.pdf');
}

function generateTwoColumnPartialTablePdf() {
  // 內容滿版（y720→92），雙欄表 y608→392，無阻擋跨度約 298pt = 37.6% 頁高
  const proseLine = '河邊的步道在清晨十分安靜，散步的人慢慢走過石橋，看水鳥飛過蘆葦叢。';
  const ops = [];
  for (let i = 0; i < 5; i++) ops.push(cjkOp(proseLine, 72, 720 - i * 18));
  const tableLeft = [
    '左欄表格第一項說明內容在此',
    '左欄表格第二項說明繼續延伸',
    '左欄表格第三項說明保持完整',
    '左欄表格第四項說明逐漸收尾',
    '左欄表格第五項說明告一段落。',
    '左欄表格第六項說明重新開始',
    '左欄表格第七項說明內容充實',
    '左欄表格第八項說明接近尾聲',
    '左欄表格第九項說明最後補充',
    '左欄表格第十項說明全部結束。',
  ];
  const tableRight = tableLeft.map((t) => t.replaceAll('左欄', '右欄'));
  tableLeft.forEach((t, i) => ops.push(cjkOp(t, 72, 608 - i * 24)));
  tableRight.forEach((t, i) => ops.push(cjkOp(t, 276, 608 - i * 24)));
  for (let i = 0; i < 11; i++) {
    ops.push(cjkOp(i === 0 ? `結尾段落${proseLine}` : proseLine, 72, 332 - i * 24));
  }
  writePdf([{ ops }], 'two-column-partial-table-pdf/source.pdf');
}

function generateTwoColumnSidebarPdf() {
  // 字級 11，主欄 x54 寬 32 字（至 406），欄溝 15pt，側欄 x421 寬 9 字（75/25）
  const mainParagraph =
    '河邊的步道在清晨十分安靜，散步的人慢慢走過石橋，看水鳥飛過蘆葦。' +
    '賣早餐的阿姨擺好攤位，蒸籠冒著白煙，豆漿的香氣飄過街角。' +
    '午後坐在窗邊讀書，陽光落在書頁上，生活留一點空白反而能看見風景。' +
    '傍晚走到河邊，天空染成橘紅色，我把散步寫進筆記，提醒自己慢慢走。' +
    '清晨的河面浮著薄霧，岸邊的草葉沾滿露水，心也會慢慢安靜下來。';
  const mainLines = mainParagraph.match(/.{1,32}/g) ?? [];
  const sidebar = [
    '側欄提示第一項內容',
    '側欄提示第二項內容',
    '側欄提示第三項內容',
    '側欄提示第四項內容',
    '側欄提示第五項內容',
    '側欄提示第六項內容',
  ];
  const ops = [
    ...mainLines.map((t, i) => cjkOp(t, 54, 680 - i * 22, 11)),
    ...sidebar.map((t, i) => cjkOp(t, 421, 680 - i * 22, 11)),
  ];
  writePdf([{ ops }], 'two-column-sidebar-pdf/source.pdf');
}

function generateTocLeaderGuardPdf() {
  // 點線目錄：標題／點線／頁碼同列，欄內字距與頁碼閘門應擋下誤切
  const titles = [
    '第一章 緒論與研究背景說明',
    '第二章 文獻回顧與理論基礎',
    '第三章 研究方法與資料來源',
    '第四章 結果分析與討論內容',
    '第五章 結論與未來研究建議',
    '第六章 附錄與參考文獻列表',
    '第七章 索引與名詞對照說明',
    '第八章 後記與致謝名單整理',
  ];
  const pageNums = ['3', '15', '27', '41', '58', '72', '85', '99'];
  const ops = [cjkOp('目錄', 280, 730, 18)];
  titles.forEach((t, i) => {
    const y = 680 - i * 28;
    ops.push(cjkOp(t, 72, y));
    ops.push({ text: '. . . . . . . .', x: 300, y, fontSize: 12 });
    ops.push({ text: pageNums[i], x: 505, y, fontSize: 12 });
  });
  writePdf([{ ops }], 'toc-leader-guard-pdf/source.pdf');
}

function generateSlidesTwoColumnPdf() {
  // 雙欄投影片每側 2 列（A 排除法啟用 slides＋列數放寬為 2）
  const ops = [
    { text: '雙欄投影片標題', x: 80, y: 470, fontSize: 32, font: 'cjk-bold' },
    cjkOp('左側第一條重點說明內容', 80, 360, 20),
    cjkOp('左側第二條重點說明內容', 80, 300, 20),
    cjkOp('右側第一條重點說明內容', 560, 360, 20),
    cjkOp('右側第二條重點說明內容', 560, 300, 20),
  ];
  writePdf([{ ops, width: 960, height: 540 }], 'slides-two-column-pdf/source.pdf');
}

function generateBibleOutlineNumberGuardPdf() {
  // 綱目編號窄欄（x65）＋經文欄（x95）：不得把編號欄誤切成左欄
  const rows = [
    ['壹', '信徒的生活與事奉原則說明'],
    ['一', '耶和華是我的牧者我必不缺'],
    ['二', '祂使我的靈魂甦醒引導我走'],
    ['1', '為自己的名引導我走義路徑'],
    ['2', '行過死蔭的幽谷也不怕遭害'],
    ['三', '祂的杖和祂的竿都安慰著我'],
    ['四', '在我敵人面前為我擺設筵席'],
    ['貳', '教會的建造與配搭原則說明'],
  ];
  const ops = [];
  rows.forEach(([num, text], i) => {
    const y = 680 - i * 30;
    ops.push(cjkOp(num, 65, y));
    ops.push(cjkOp(text, 95, y));
  });
  writePdf([{ ops }], 'bible-outline-number-guard-pdf/source.pdf');
}

function generateBibleVerseLabelColumnPdf() {
  // 節號窄欄（x60）垂直置中、經文欄 x110：D 歸位至本節行首
  const ops = [
    cjkOp('讀經：帖前二章', 60, 690, 14),
    { text: '2:7', x: 60, y: 629, fontSize: 12 },
    cjkOp('我們在你們中間存心溫柔，如同母親', 110, 640),
    cjkOp('乳養自己的孩子一樣照顧你們。', 110, 618),
    { text: '2:8', x: 60, y: 564, fontSize: 12 },
    cjkOp('我們既這樣愛你們，不但願意將福音', 110, 586),
    cjkOp('傳給你們，連自己的性命也願意給，', 110, 564),
    cjkOp('因為你們是我們所疼愛的弟兄。', 110, 542),
    { text: '2:9', x: 60, y: 499, fontSize: 12 },
    cjkOp('弟兄們，你們記念我們的辛苦勞碌，', 110, 510),
    cjkOp('晝夜做工傳道給你們眾人聽。', 110, 488),
    { text: '2:10', x: 60, y: 456, fontSize: 12 },
    cjkOp('我們向你們是何等聖潔公義無可指摘。', 110, 456),
  ];
  writePdf([{ ops }], 'bible-verse-label-column-pdf/source.pdf');
}

// ---- 修法 C 合成案例（幾何同 web/test/pdf-recursive-cut.test.ts）----
const fillOp = (marker, len, x, y) =>
  cjkOp(marker + '文'.repeat(Math.max(0, len - marker.length)), x, y);

function generateMixedLayoutMultiBandPdf() {
  // 全寬段夾兩個雙欄帶：restore 四段模型會把第二帶逐列交錯，
  // 遞迴切分應逐帶左欄讀完才接右欄
  const ops = [];
  const full = (marker, y) => ops.push(fillOp(marker, 36, 72, y));
  const band = (prefix, topY) => {
    for (let i = 0; i < 5; i++) {
      ops.push(fillOp(`${prefix}左第${i + 1}行`, 15, 72, topY - i * 22));
      ops.push(fillOp(`${prefix}右第${i + 1}行`, 15, 300, topY - i * 22));
    }
  };
  full('頂段第一行', 700); full('頂段第二行', 678); full('頂段第三行', 656);
  band('甲帶', 610);
  full('中段第一行', 480); full('中段第二行', 458); full('中段第三行', 436);
  band('乙帶', 390);
  full('底段第一行', 260); full('底段第二行', 238); full('底段第三行', 216);
  writePdf([{ ops }], 'mixed-layout-multi-band-pdf/source.pdf');
}

function generateFramedTablePdf() {
  // 線框表格（外框＋內部網格）夾在全寬段之間：整表原子化逐列還原，
  // 不得沿內部直線／欄溝切成欄序
  const ops = [];
  const full = (marker, y) => ops.push(fillOp(marker, 36, 72, y));
  full('表格前段第一行', 700); full('表格前段第二行', 678); full('表格前段第三行', 656);
  for (let r = 0; r < 10; r++) {
    const y = 585 - r * 30;
    ops.push(fillOp(`框表${r + 1}甲`, 8, 84, y));
    ops.push(fillOp(`框表${r + 1}乙`, 8, 240, y));
    ops.push(fillOp(`框表${r + 1}丙`, 8, 396, y));
  }
  full('表格後段第一行', 240); full('表格後段第二行', 218); full('表格後段第三行', 196);
  const lines = [
    { x1: 72, y1: 600, x2: 540, y2: 600 },
    { x1: 72, y1: 300, x2: 540, y2: 300 },
    { x1: 72, y1: 300, x2: 72, y2: 600 },
    { x1: 540, y1: 300, x2: 540, y2: 600 },
    { x1: 228, y1: 300, x2: 228, y2: 600 },
    { x1: 384, y1: 300, x2: 384, y2: 600 },
    ...Array.from({ length: 9 }, (_, i) => ({
      x1: 72, y1: 330 + i * 30, x2: 540, y2: 330 + i * 30,
    })),
  ];
  writePdf([{ ops, lines }], 'framed-table-pdf/source.pdf');
}

await generateDocxProse();
await generateEpubProse();
generateProsePdf();
generateVerticalPdf();
generateTwoColumnNarrowGutterPdf();
generateTwoColumnPartialTablePdf();
generateTwoColumnSidebarPdf();
generateTocLeaderGuardPdf();
generateSlidesTwoColumnPdf();
generateBibleOutlineNumberGuardPdf();
generateBibleVerseLabelColumnPdf();
generateMixedLayoutMultiBandPdf();
generateFramedTablePdf();
