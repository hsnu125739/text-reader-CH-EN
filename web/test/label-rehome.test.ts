import { describe, expect, it } from 'vitest';
import type { TextBlock } from '@reader/shared';
import { parseLocalFile } from '../src/app/orchestrator';
import { runCleanSteps } from '../src/core/clean';
import { buildSentencesFromBlocks } from '../src/core/sentences';
import {
  evaluateLabelRows,
  matchLeadingLabel,
  matchStandaloneLabel,
} from '../src/domain/label-patterns';
import { parseHtmlString } from '../src/parsers/html';
import { buildPdfBytes, type PdfTextDrawOp } from './pdf-builder';

/**
 * 標號歸位（2027-01-02 裁決）：獨立標號的歸位與強制切塊。
 * 合成 corpus 對照案例見 corpus/public/label-* 與
 * bible-verse-label-column-pdf（每節獨立成塊＋verse）。
 */

function block(partial: Partial<TextBlock> & { text: string }): TextBlock {
  return {
    id: '',
    order: 0,
    role: 'body',
    ruleRole: 'body',
    skipped: false,
    ...partial,
  };
}

describe('標號樣式認定（label-patterns）', () => {
  it('verse：章:節、書卷章數上限、禁前導零與三段時間', () => {
    expect(matchStandaloneLabel('2:7')?.kind).toBe('verse');
    expect(matchStandaloneLabel('羅5:12')?.kind).toBe('verse');
    expect(matchStandaloneLabel('羅馬書8:28')?.kind).toBe('verse');
    expect(matchStandaloneLabel('詩119:176')?.kind).toBe('verse');
    expect(matchStandaloneLabel('09:30')).toBeNull();
    expect(matchStandaloneLabel('9:30:15')).toBeNull();
    expect(matchStandaloneLabel('羅99:1')).toBeNull();
    expect(matchStandaloneLabel('2:177')).toBeNull();
    expect(matchStandaloneLabel('151:1')).toBeNull();
  });

  it('outline 不收裸數字；note 排除 Markdown 標題與色碼；question 不收 A:', () => {
    expect(matchStandaloneLabel('一、')?.kind).toBe('outline');
    expect(matchStandaloneLabel('壹')?.kind).toBe('outline');
    expect(matchStandaloneLabel('(1)')?.kind).toBe('outline');
    expect(matchStandaloneLabel('12')).toBeNull();
    expect(matchStandaloneLabel('2027')).toBeNull();
    expect(matchStandaloneLabel('12#1')?.kind).toBe('note');
    expect(matchStandaloneLabel('# 標題')).toBeNull();
    expect(matchStandaloneLabel('#fff')).toBeNull();
    expect(matchStandaloneLabel('Q1')?.kind).toBe('question');
    expect(matchStandaloneLabel('問題一')?.kind).toBe('question');
    expect(matchStandaloneLabel('第1題')?.kind).toBe('question');
    expect(matchStandaloneLabel('A:')).toBeNull();
    expect(matchStandaloneLabel('B:')).toBeNull();
  });

  it('認定閘門：時刻表短右欄擋下、短節含句讀放行', () => {
    const timetable = ['09:30', '10:30', '11:30'].map((t) => ({
      label: matchStandaloneLabel(t.replace('09', '9'))!,
      content: '開會',
    }));
    expect(evaluateLabelRows(timetable).size).toBe(0);
    const shortVerses = ['8:32', '8:35', '8:36'].map((t) => ({
      label: matchStandaloneLabel(t)!,
      content: '真理必叫你們自由。',
    }));
    expect(evaluateLabelRows(shortVerses).has('verse')).toBe(true);
    const single = [
      { label: matchStandaloneLabel('8:32')!, content: '你們必認識真理，真理必叫你們得以自由。' },
    ];
    expect(evaluateLabelRows(single).size).toBe(0);
  });

  it('note 行首標號可辨識，原文不改寫', () => {
    expect(matchLeadingLabel('12#1 註解：生命的光照耀人。')?.kind).toBe('note');
    expect(matchLeadingLabel('2:7 我們在你們中間')?.kind).toBe('verse');
  });

  it('note 全形井號可辨識（獨立與行首）', () => {
    expect(matchStandaloneLabel('12＃1')?.kind).toBe('note');
    expect(matchLeadingLabel('12＃1 註解：生命的光照耀人。')?.kind).toBe('note');
  });

  it('認定閘門：純數字尺寸碼不誤判 verse（16:9／1920x1080）', () => {
    const sizes = [
      { label: matchStandaloneLabel('16:9')!, content: '1920x1080' },
      { label: matchStandaloneLabel('4:3')!, content: '1024x768' },
      { label: matchStandaloneLabel('21:9')!, content: '2560x1080' },
    ];
    expect(evaluateLabelRows(sizes).size).toBe(0);
  });
});

describe('清理前段 rehomeStandaloneLabelBlocks', () => {
  it('獨立標號塊跨頁歸位：標號在頁尾、內容在次頁', () => {
    const { blocks } = runCleanSteps(
      [
        block({ text: '8:11', pageNumber: 1 }),
        block({ text: '耶穌說，我也不定你的罪；去罷，從今以後不要再犯罪了。', pageNumber: 2 }),
        block({ text: '8:12', pageNumber: 2 }),
        block({ text: '我是世界的光，跟從我的，就絕不在黑暗裡行。', pageNumber: 2 }),
      ],
      undefined,
      'prose'
    );
    expect(blocks.map((b) => [b.role, b.text.slice(0, 4)])).toEqual([
      ['verse', '8:11'],
      ['verse', '8:12'],
    ]);
  });

  it('標號黏前塊尾端：摘下掛次一內容開頭，不往上吸附', () => {
    const { blocks } = runCleanSteps(
      [
        block({ text: '前一段的內容到此結束。8:12' }),
        block({ text: '我是世界的光，跟從我的，就絕不在黑暗裡行，必要得著生命的光。' }),
        block({ text: '另一段的內容也結束了。8:32' }),
        block({ text: '你們必認識真理，真理必叫你們得以自由。' }),
      ],
      undefined,
      'prose'
    );
    expect(blocks.map((b) => b.text)).toEqual([
      '前一段的內容到此結束。',
      '8:12 我是世界的光，跟從我的，就絕不在黑暗裡行，必要得著生命的光。',
      '另一段的內容也結束了。',
      '8:32 你們必認識真理，真理必叫你們得以自由。',
    ]);
    expect(blocks[1].role).toBe('verse');
  });

  it('連續 tail 標號：前一歸位不被後一 head 覆寫', () => {
    const { blocks } = runCleanSteps(
      [
        block({ text: '前一段的內容到此結束。8:11' }),
        block({ text: '耶穌說，我也不定你的罪，去罷不要再犯罪了。8:12' }),
        block({ text: '我是世界的光，跟從我的，就絕不在黑暗裡行，必要得著生命的光。' }),
      ],
      undefined,
      'prose'
    );
    expect(blocks.map((b) => b.text)).toEqual([
      '前一段的內容到此結束。',
      '8:11 耶穌說，我也不定你的罪，去罷不要再犯罪了。',
      '8:12 我是世界的光，跟從我的，就絕不在黑暗裡行，必要得著生命的光。',
    ]);
  });

  it('同塊多節強制切塊；時刻表併段不切；單一標號不動', () => {
    const { blocks } = runCleanSteps(
      [
        block({
          text: '2:7 我們在你們中間存心溫柔，如同母親乳養孩子。2:8 我們既這樣愛你們，不但願意將福音傳給你們。',
        }),
        block({ text: '9:30 召開會議討論預算。10:30 休息片刻喝杯咖啡。' }),
      ],
      undefined,
      'prose'
    );
    expect(blocks[0].role).toBe('verse');
    expect(blocks[1].text.startsWith('2:8')).toBe(true);
    expect(blocks[1].role).toBe('verse');
    expect(blocks[2].text).toContain('10:30');

    // 單一獨立標號（無同 kind 佐證）不歸位，交單筆兜底路徑
    const single = runCleanSteps(
      [
        block({ text: '8:32' }),
        block({ text: '你們必認識真理，真理必叫你們得以自由。' }),
      ],
      undefined,
      'prose'
    ).blocks;
    expect(single[0].text).toBe('8:32');
  });

  it('sheet_music 類別整體跳過歸位', () => {
    const { blocks } = runCleanSteps(
      [
        block({ text: '1.' }),
        block({ text: '這是一段歌詞內容，唱出心中的讚美與感謝。' }),
        block({ text: '2.' }),
        block({ text: '這是第二段歌詞內容，繼續唱出心中的喜樂。' }),
      ],
      undefined,
      'sheet_music'
    );
    expect(blocks[0].text).toBe('1.');
    expect(blocks).toHaveLength(4);
  });
});

describe('HTML 系表格標號歸位（emitTable）', () => {
  it('無表頭 2 欄 verse/note 表逐列成塊；時刻表維持 table', async () => {
    const verse = await parseHtmlString(
      `<html><body><table>
        <tr><td>8:11</td><td>耶穌說，我也不定你的罪；去罷，從今以後不要再犯罪了。</td></tr>
        <tr><td>8:12</td><td>我是世界的光，跟從我的，就絕不在黑暗裡行。</td></tr>
        <tr><td>12#1</td><td>註解：生命的光憑著人裏面生命的感覺照耀。</td></tr>
        <tr><td>32#1</td><td>這真理並不是道理上的真理，乃是實際。</td></tr>
      </table></body></html>`,
      'gdoc',
      'test'
    );
    expect(verse.blocks.map((b) => b.role)).toEqual(['verse', 'verse', 'body', 'body']);
    expect(verse.blocks[2].text.startsWith('12#1 註解')).toBe(true);

    const timetable = await parseHtmlString(
      `<html><body><table>
        <tr><td>09:30</td><td>開會</td></tr>
        <tr><td>10:30</td><td>休息</td></tr>
        <tr><td>11:30</td><td>用餐</td></tr>
      </table></body></html>`,
      'gdoc',
      'test'
    );
    expect(timetable.blocks.every((b) => b.role === 'table')).toBe(true);
  });
});

describe('note 原文保留（sentences 入口不改寫）', () => {
  it('SentenceItem.text 保留 12#1，朗讀展開留待 speech/normalizer', () => {
    const { sentences } = buildSentencesFromBlocks(
      [
        block({
          id: 'b-001',
          text: '12#1 註解：生命的光憑著人裏面生命的感覺，在人裏面照耀。',
        }),
      ],
      'zh',
      'document_primary'
    );
    expect(sentences[0].text.startsWith('12#1 註解：')).toBe(true);
    expect(sentences[0].text).not.toContain('12節註1');
  });
});

describe('PDF 窄左欄標號歸位（prose 類別、右齊欄）', () => {
  it('右緣對齊的節號欄併入本節行首、每節獨立 verse 塊', async () => {
    const cjk = (text: string, x: number, y: number): PdfTextDrawOp => ({
      text,
      x,
      y,
      fontSize: 12,
      font: 'cjk',
    });
    // 節號寬度不一、右緣對齊 x≈100；內容欄 x130；節號垂直置中
    const ops: PdfTextDrawOp[] = [
      { text: '119:1', x: 64, y: 629, fontSize: 12 },
      cjk('行為完全遵行耶和華律法的，這人便為有福。', 130, 640),
      cjk('遵守祂的法度，一心尋求祂的，這人便為有福。', 130, 618),
      { text: '119:2', x: 64, y: 575, fontSize: 12 },
      cjk('遵守祂的法度，一心尋求祂的，這人便為有福。', 130, 586),
      cjk('這人不作非義的事，但遵行祂的道。', 130, 564),
      { text: '119:3', x: 64, y: 521, fontSize: 12 },
      cjk('這人不作非義的事，但遵行祂的道的人有福。', 130, 532),
      cjk('耶和華啊，你曾將你的訓詞吩咐我們。', 130, 510),
    ];
    const file = new File([buildPdfBytes([{ ops }])], 'verse.pdf', {
      type: 'application/pdf',
    });
    const doc = await parseLocalFile(file, undefined, { category: 'prose' });
    const active = doc.blocks.filter((b) => !b.skipped);
    expect(active.map((b) => b.role)).toEqual(['verse', 'verse', 'verse']);
    expect(active[0].text.startsWith('119:1 行為完全')).toBe(true);
    expect(active[1].text.startsWith('119:2 遵守祂的法度')).toBe(true);
    expect(active[2].text.startsWith('119:3 這人不作')).toBe(true);
  });

  it('節號 y 較近前節末行時下探本節首行，不吸附前節', async () => {
    const cjk = (text: string, x: number, y: number): PdfTextDrawOp => ({
      text,
      x,
      y,
      fontSize: 12,
      font: 'cjk',
    });
    // 8:12 的 y=608 距前節末行（620）12pt、距本節首行（590）18pt：
    // 最近行是已句終的前節末行，須下探到本節首行而非併入前節
    const ops: PdfTextDrawOp[] = [
      { text: '8:11', x: 76, y: 651, fontSize: 12 },
      cjk('耶穌說，我也不定你的罪；去罷，從今以後', 130, 662),
      cjk('不要再犯罪了。這是前一節的末行內容。', 130, 620),
      { text: '8:12', x: 76, y: 608, fontSize: 12 },
      cjk('我是世界的光，跟從我的，就絕不在黑暗裡', 130, 590),
      cjk('行，必要得著生命的光。這是本節的內容。', 130, 568),
      { text: '8:13', x: 76, y: 525, fontSize: 12 },
      cjk('法利賽人對祂說，你是為自己作見證，你的', 130, 536),
      cjk('見證不真。這是第三節的經文內容文字。', 130, 514),
    ];
    const file = new File([buildPdfBytes([{ ops }])], 'verse2.pdf', {
      type: 'application/pdf',
    });
    const doc = await parseLocalFile(file, undefined, { category: 'prose' });
    const active = doc.blocks.filter((b) => !b.skipped);
    const joined = active.map((b) => b.text).join('\n');
    expect(joined).toContain('8:12 我是世界的光');
    expect(active.some((b) => b.text.includes('8:12') && b.text.includes('不要再犯罪'))).toBe(false);
  });
});
