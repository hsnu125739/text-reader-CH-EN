import { describe, expect, it } from 'vitest';
import { parseLocalFile } from '../src/app/orchestrator';
import { buildPdfBytes, type PdfPageSpec, type PdfTextDrawOp } from './pdf-builder';

/**
 * 雙欄 A+B+D（2027-01-02 量測後定案）：
 * A 排除法——除 sheet_music 外全類別套用雙欄切分（含 slides、bible_outline）。
 * B 門檻——欄溝 1.1×字級、無阻擋跨度 min(35%頁高, max(50%內容高, 4字級))、
 *   掃描中央 20–80%、行尾逗號閘門 ≥50% 且配對列 ≥4、左右列數各 ≥3
 *   （slides 放寬為 2，政策參數化）；欄內字距／頁碼閘門維持。
 * D 節號窄欄——窄左欄節號 item 依 y 重疊併入最近經文行首，不黏前句尾。
 * 合成 corpus 對照案例見 corpus/public/*two-column*、toc-leader-guard-pdf、
 * slides-two-column-pdf、bible-outline-number-guard-pdf、
 * bible-verse-label-column-pdf（幾何與本檔對應案例一致）。
 */

function makeFile(buffer: ArrayBuffer, name: string): File {
  return new File([buffer], name, { type: 'application/pdf' });
}

async function parseOps(
  pages: PdfPageSpec[],
  category: 'prose' | 'academic' | 'sheet_music' | 'slides' | 'bible_outline',
  includeSkipped = false
): Promise<string> {
  const doc = await parseLocalFile(makeFile(buildPdfBytes(pages), 'case.pdf'), undefined, {
    category,
  });
  return doc.blocks
    .filter((b) => includeSkipped || !b.skipped)
    .map((b) => b.text)
    .join('\n');
}

function expectOrder(fullText: string, markers: string[]): void {
  let prev = -1;
  for (const marker of markers) {
    const idx = fullText.indexOf(marker);
    expect(idx, `找不到標記：${marker}`).toBeGreaterThan(prev);
    prev = idx;
  }
}

/** CJK 單字寬 = 字級（pdf-builder Widths 1000），行寬可精確控制 */
function cjk(text: string, x: number, y: number, fontSize = 12): PdfTextDrawOp {
  return { text, x, y, fontSize, font: 'cjk' };
}

describe('雙欄 A+B+D：排除法、門檻放寬與節號窄欄', () => {
  it('B 窄欄溝 1.15×字級雙欄：左欄讀完才接右欄', async () => {
    // 字級 12，左欄 x72 寬 15 字（至 252），欄溝 13.8pt = 1.15×（舊門檻 1.3× 漏切）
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
      ...left.map((t, i) => cjk(t, 72, 680 - i * 22)),
      ...right.map((t, i) => cjk(t, 265.8, 680 - i * 22)),
    ];
    const fullText = await parseOps([{ ops }], 'prose');
    expectOrder(fullText, ['清晨的河面', '她笑著問我', '午後坐在窗邊', '慢走路']);
    expect(fullText).toContain('岸邊草葉沾滿露水');
  });

  it('B 部分表格跨度約 38% 頁高：上下跨欄正文之間仍切分', async () => {
    // 內容滿版（y720→92），雙欄表 y608→392，無阻擋跨度約 298pt = 37.6% 頁高
    // 舊門檻 min(50%頁高, 65%內容高) = 396pt 漏切；新門檻 35% 頁高 = 277pt 切分
    const proseLine = '河邊的步道在清晨十分安靜，散步的人慢慢走過石橋，看水鳥飛過蘆葦叢。';
    const ops: PdfTextDrawOp[] = [];
    for (let i = 0; i < 5; i++) ops.push(cjk(proseLine, 72, 720 - i * 18));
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
    tableLeft.forEach((t, i) => ops.push(cjk(t, 72, 608 - i * 24)));
    tableRight.forEach((t, i) => ops.push(cjk(t, 276, 608 - i * 24)));
    for (let i = 0; i < 11; i++) {
      ops.push(cjk(i === 0 ? `結尾段落${proseLine}` : proseLine, 72, 332 - i * 24));
    }
    const fullText = await parseOps([{ ops }], 'prose');
    expectOrder(fullText, [
      '河邊的步道',
      '左欄表格第一項',
      '左欄表格第十項',
      '右欄表格第一項',
      '右欄表格第十項',
      '結尾段落',
    ]);
  });

  it('B 75/25 側欄：欄溝中心約 77% 內容寬仍切分', async () => {
    // 字級 11，主欄 x54 寬 32 字（至 406），欄溝 15pt，側欄 x421 寬 9 字
    // 欄溝中心約在內容寬 77%（舊掃描範圍至 75% 漏切，新範圍至 80%）
    const mainParagraph =
      '河邊的步道在清晨十分安靜，散步的人慢慢走過石橋，看水鳥飛過蘆葦。' +
      '賣早餐的阿姨擺好攤位，蒸籠冒著白煙，豆漿的香氣飄過街角。' +
      '午後坐在窗邊讀書，陽光落在書頁上，生活留一點空白反而能看見風景。' +
      '傍晚走到河邊，天空染成橘紅色，我把散步寫進筆記，提醒自己慢慢走。' +
      '清晨的河面浮著薄霧，岸邊的草葉沾滿露水，心也會慢慢安靜下來。';
    const mainLines = mainParagraph.match(/.{1,32}/g) ?? [];
    const sidebar = ['側欄提示第一項內容', '側欄提示第二項內容', '側欄提示第三項內容', '側欄提示第四項內容', '側欄提示第五項內容', '側欄提示第六項內容'];
    const ops = [
      ...mainLines.map((t, i) => cjk(t, 54, 680 - i * 22, 11)),
      ...sidebar.map((t, i) => cjk(t, 421, 680 - i * 22, 11)),
    ];
    const fullText = await parseOps([{ ops }], 'prose');
    expectOrder(fullText, ['河邊的步道', '心也會慢慢安靜下來', '側欄提示第一項', '側欄提示第六項']);
  });

  it('護欄 點線目錄頁不誤切：標題、點線、頁碼維持同列順序', async () => {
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
    const ops: PdfTextDrawOp[] = [cjk('目錄', 280, 730, 18)];
    titles.forEach((t, i) => {
      const y = 680 - i * 28;
      ops.push(cjk(t, 72, y));
      ops.push({ text: '. . . . . . . .', x: 300, y, fontSize: 12 });
      ops.push({ text: pageNums[i], x: 505, y, fontSize: 12 });
    });
    const fullText = await parseOps([{ ops }], 'prose', true);
    // 未誤切的證據：第一章頁碼出現在第二章標題之前（誤切會先唸全部標題）
    expectOrder(fullText, ['第一章', '3', '第二章', '15', '第八章', '99']);
  });

  it('護欄 無點線目錄頁碼閘門維持：右欄純頁碼不誤切', async () => {
    const titles = [
      '第一章 緒論與研究背景說明',
      '第二章 文獻回顧與理論基礎',
      '第三章 研究方法與資料來源',
      '第四章 結果分析與討論內容',
      '第五章 結論與未來研究建議',
      '第六章 附錄與參考文獻列表',
    ];
    const ops: PdfTextDrawOp[] = [];
    titles.forEach((t, i) => {
      const y = 680 - i * 28;
      ops.push(cjk(t, 72, y));
      ops.push(cjk(`${(i + 1) * 12}頁`, 480, y));
    });
    const fullText = await parseOps([{ ops }], 'prose', true);
    expectOrder(fullText, ['第一章', '12頁', '第二章', '24頁', '第六章', '72頁']);
  });

  it('A+B 雙欄投影片每側 2 列：slides 啟用切分且列數放寬為 2', async () => {
    const ops: PdfTextDrawOp[] = [
      { text: '雙欄投影片標題', x: 80, y: 470, fontSize: 32, font: 'cjk-bold' },
      cjk('左側第一條重點說明內容', 80, 360, 20),
      cjk('左側第二條重點說明內容', 80, 300, 20),
      cjk('右側第一條重點說明內容', 560, 360, 20),
      cjk('右側第二條重點說明內容', 560, 300, 20),
    ];
    const fullText = await parseOps([{ ops, width: 960, height: 540 }], 'slides');
    expectOrder(fullText, ['雙欄投影片標題', '左側第一條', '左側第二條', '右側第一條', '右側第二條']);
  });

  it('A bible_outline 雙欄並排：左欄綱目讀完才接右欄註解', async () => {
    const left = [
      '壹 信徒的生活與事奉原則',
      '一 耶和華是我的牧者引導',
      '二 祂使我的靈魂甦醒過來',
      '三 為自己的名引導我走路',
      '四 行過死蔭幽谷也不怕害',
      '五 祂的杖祂的竿都安慰我。',
    ];
    const right = [
      '註解說明第一項內容在此處',
      '註解說明第二項內容繼續寫',
      '註解說明第三項內容保持著',
      '註解說明第四項內容逐漸多',
      '註解說明第五項內容接近尾',
      '註解說明第六項內容結束。',
    ];
    const ops = [
      ...left.map((t, i) => cjk(t, 72, 660 - i * 26)),
      ...right.map((t, i) => cjk(t, 340, 660 - i * 26)),
    ];
    const fullText = await parseOps([{ ops }], 'bible_outline');
    expectOrder(fullText, ['壹 信徒', '五 祂的杖', '註解說明第一項', '註解說明第六項']);
  });

  it('A 排除 sheet_music：雙欄狀歌詞不切分，維持逐列順序', async () => {
    const left = ['晨光初現微風輕吹。', '河水靜靜流向遠方。', '鳥兒在枝頭歌唱著。', '心靈平靜步履安穩。'];
    const right = ['副歌旋律再次響起。', '眾人同聲開口歌唱。', '燈光照亮前面的路。', '平安喜樂充滿心中。'];
    const ops = [
      ...left.map((t, i) => cjk(t, 72, 660 - i * 30, 14)),
      ...right.map((t, i) => cjk(t, 340, 660 - i * 30, 14)),
    ];
    const fullText = await parseOps([{ ops }], 'sheet_music');
    expectOrder(fullText, ['晨光初現', '副歌旋律', '河水靜靜', '眾人同聲']);
  });

  it('護欄 綱目編號窄欄不誤切：編號與經文維持同列配對', async () => {
    const rows: [string, string][] = [
      ['壹', '信徒的生活與事奉原則說明'],
      ['一', '耶和華是我的牧者我必不缺'],
      ['二', '祂使我的靈魂甦醒引導我走'],
      ['1', '為自己的名引導我走義路徑'],
      ['2', '行過死蔭的幽谷也不怕遭害'],
      ['三', '祂的杖和祂的竿都安慰著我'],
      ['四', '在我敵人面前為我擺設筵席'],
      ['貳', '教會的建造與配搭原則說明'],
    ];
    const ops: PdfTextDrawOp[] = [];
    rows.forEach(([num, text], i) => {
      const y = 680 - i * 30;
      ops.push(cjk(num, 65, y));
      ops.push(cjk(text, 95, y));
    });
    const fullText = await parseOps([{ ops }], 'bible_outline');
    expectOrder(fullText, ['壹', '信徒的生活', '一', '耶和華是我的牧者', '貳', '教會的建造']);
    // 未誤切的證據：編號未被集中到最前（誤切會先唸壹一二12三四貳）
    expect(fullText.indexOf('信徒的生活')).toBeLessThan(fullText.indexOf('耶和華是我的牧者'));
  });

  it('D 節號窄欄垂直置中：併入本節行首，不黏前節尾', async () => {
    // 節號欄 x60、經文欄 x110；2:7 落在兩行之間、2:8 對齊中間行、
    // 2:9 落在行間、2:10 對齊單行——皆應歸到本節首行行首
    const ops: PdfTextDrawOp[] = [
      cjk('讀經：帖前二章', 60, 690, 14),
      { text: '2:7', x: 60, y: 629, fontSize: 12 },
      cjk('我們在你們中間存心溫柔，如同母親', 110, 640),
      cjk('乳養自己的孩子一樣照顧你們。', 110, 618),
      { text: '2:8', x: 60, y: 564, fontSize: 12 },
      cjk('我們既這樣愛你們，不但願意將福音', 110, 586),
      cjk('傳給你們，連自己的性命也願意給，', 110, 564),
      cjk('因為你們是我們所疼愛的弟兄。', 110, 542),
      { text: '2:9', x: 60, y: 499, fontSize: 12 },
      cjk('弟兄們，你們記念我們的辛苦勞碌，', 110, 510),
      cjk('晝夜做工傳道給你們眾人聽。', 110, 488),
      { text: '2:10', x: 60, y: 456, fontSize: 12 },
      cjk('我們向你們是何等聖潔公義無可指摘。', 110, 456),
    ];
    const doc = await parseLocalFile(makeFile(buildPdfBytes([{ ops }]), 'verse.pdf'), undefined, {
      category: 'bible_outline',
    });
    const active = doc.blocks.filter((b) => !b.skipped).map((b) => b.text);
    const fullText = active.join('\n');
    expectOrder(fullText, ['2:7', '我們在你們中間', '2:8', '我們既這樣愛你們', '2:9', '弟兄們', '2:10', '我們向你們']);
    // 節號在行首而非前節尾：節號緊貼本節首句之前（區塊可能合併多節）
    expect(fullText).toContain('2:7 我們在你們中間');
    expect(fullText).toContain('2:8 我們既這樣愛你們');
    expect(fullText).toContain('2:9 弟兄們');
    expect(fullText).toContain('2:10 我們向你們');
    expect(fullText).not.toContain('照顧你們。 2:8 我們在');
  });

  it('B 行尾逗號閘門：配對列 3 列時不啟用，真雙欄仍切分', async () => {
    // 左欄 3 列中 2 列行尾逗號（67%）；舊閘門 ≥40% 誤擋，
    // 新閘門配對列 ≥4 才啟用，故切分
    const left = ['左欄第一段內容在此處，', '左欄第二段內容繼續寫，', '左欄第三段內容結束。'];
    const right = ['右欄第一段內容在此處', '右欄第二段內容繼續寫', '右欄第三段內容結束。'];
    const ops = [
      ...left.map((t, i) => cjk(t, 72, 640 - i * 30)),
      ...right.map((t, i) => cjk(t, 320, 640 - i * 30)),
    ];
    const fullText = await parseOps([{ ops }], 'prose');
    expectOrder(fullText, ['左欄第一段', '左欄第三段', '右欄第一段', '右欄第三段']);
  });

  it('B 行尾逗號閘門：配對列 ≥4 且 ≥50% 時擋下假切分', async () => {
    // 單欄句子被寬空白溝假切的形狀：左半行尾皆逗號、右半為續句
    const left = [
      '清晨的河面浮著薄霧，',
      '岸邊的草葉沾滿露水，',
      '我沿著小路慢慢走著，',
      '聽水鳥在蘆葦間鳴叫，',
      '橋影倒映在水裡面，',
      '隨著微風輕輕晃動，',
    ];
    const right = [
      '心也慢慢安靜了下來。',
      '賣早餐的阿姨擺好攤。',
      '蒸籠冒著白色的煙霧。',
      '豆漿香氣飄過了街角。',
      '她笑著問我要茶葉蛋。',
      '我點點頭坐下吃早餐。',
    ];
    const ops = [
      ...left.map((t, i) => cjk(t, 72, 660 - i * 26)),
      ...right.map((t, i) => cjk(t, 320, 660 - i * 26)),
    ];
    const fullText = await parseOps([{ ops }], 'prose');
    // 未切分的證據：逐列交錯（切分會先唸完左半全部）
    expectOrder(fullText, ['清晨的河面', '心也慢慢安靜', '岸邊的草葉', '賣早餐的阿姨']);
  });
});
