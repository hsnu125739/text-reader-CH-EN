// F1 歌譜三層＋F4 零星（2027-01-02 使用者同意範圍）：
// 第一層記譜行密度、第二層重字摺疊（疊字詞保護）、第三層重複標點（全類別）；
// F4 空標題移除、docx 通用工具作者不進區塊。
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { parseLocalFile } from '../src/app/orchestrator';
import {
  collapseRepeatedCjkChars,
  collapseRepeatedPunctuation,
  isEmptyHeadingText,
  isNotationDensityBlock,
  isNotationDensityLine,
} from '../src/core/clean/predicates';
import { applyRulesForCategory } from '../src/core/rule-registry';
import type { StructuredBlock } from '../src/domain/types';

function blk(id: string, role: StructuredBlock['role'], text: string): StructuredBlock {
  return { id, order: 0, role, ruleRole: role, text, skipped: false };
}

describe('F1 第一層：記譜行密度偵測', () => {
  it('記譜字元佔比≥60% 且無連續2+漢字 → 記譜行', () => {
    expect(isNotationDensityLine('︱ — — · ｜ — — ︱')).toBe(true);
    expect(isNotationDensityLine('| - - - | - - - |')).toBe(true);
    expect(isNotationDensityLine('— — ： — / —')).toBe(true);
    expect(isNotationDensityLine('．．．｜．．．')).toBe(true);
  });

  it('含連續2+漢字（歌詞）不標記；密度不足不標記', () => {
    expect(isNotationDensityLine('神渴望 — — — —')).toBe(false);
    expect(isNotationDensityLine('讚美主 — —')).toBe(false);
    expect(isNotationDensityLine('G 大調')).toBe(false);
    expect(isNotationDensityLine('Hello world')).toBe(false);
    expect(isNotationDensityLine('')).toBe(false);
  });

  it('單一漢字夾記譜符號仍為記譜行；多行混合歌詞區塊不整段標記', () => {
    expect(isNotationDensityLine('— — 主 — — —')).toBe(true);
    expect(isNotationDensityBlock('︱ — — ｜\n神渴望進人裏')).toBe(false);
    expect(isNotationDensityBlock('︱ — — ｜\n— · — ｜')).toBe(true);
  });

  it('規則：歌譜類標 skip 保留區塊；prose 類不套用', () => {
    const blocks = [blk('b-1', 'body', '︱ — — · ｜ — — ︱'), blk('b-2', 'body', '神渴望，進人裏')];
    const music = applyRulesForCategory(blocks, 'sheet_music');
    expect(music).toHaveLength(2);
    expect(music[0].skipped).toBe(true);
    expect(music[0].role).toBe('noise');
    expect(music[1].skipped).toBe(false);
    const prose = applyRulesForCategory(blocks, 'prose');
    expect(prose[0].skipped).toBe(false);
  });
});

describe('F1 第二層：重字摺疊（疊字詞保護）', () => {
  it('不在保護表內的相鄰重字摺疊為一字', () => {
    expect(collapseRepeatedCjkChars('神神神渴望')).toBe('神渴望');
    expect(collapseRepeatedCjkChars('讚讚美美主主')).toBe('讚美主');
    expect(collapseRepeatedCjkChars('哈利路亞亞')).toBe('哈利路亞');
  });

  it('疊字詞保護表內不摺疊（媽媽／看看／謝謝／漸漸等）', () => {
    expect(collapseRepeatedCjkChars('媽媽看看謝謝')).toBe('媽媽看看謝謝');
    expect(collapseRepeatedCjkChars('漸漸地，星星閃爍')).toBe('漸漸地，星星閃爍');
    expect(collapseRepeatedCjkChars('天天年年時時處處')).toBe('天天年年時時處處');
  });

  it('跨行／跨句不摺疊', () => {
    expect(collapseRepeatedCjkChars('神\n神')).toBe('神\n神');
    expect(collapseRepeatedCjkChars('神。神')).toBe('神。神');
    expect(collapseRepeatedCjkChars('神，神')).toBe('神，神');
  });

  it('規則：僅歌譜類、標題與 meta 不動；壓空白後重字亦摺疊', () => {
    const blocks = [
      blk('b-1', 'heading', '神神的愛'),
      blk('b-2', 'body', '神 神 渴 望'),
      blk('b-3', 'body', '詞：某某某'),
    ];
    const music = applyRulesForCategory(blocks, 'sheet_music');
    expect(music[0].text).toBe('神神的愛');
    expect(music[1].text).toBe('神渴望');
    expect(music[2].role).toBe('meta');
    expect(music[2].text).toBe('詞：某某某');
    const prose = applyRulesForCategory([blk('b-1', 'body', '神神渴望')], 'prose');
    expect(prose[0].text).toBe('神神渴望');
  });
});

describe('F1 第三層：重複標點摺疊（全類別）', () => {
  it('連續同標點摺疊＋全半形統一', () => {
    expect(collapseRepeatedPunctuation('主啊,,我們讚美??')).toBe('主啊，我們讚美？');
    expect(collapseRepeatedPunctuation('阿們｡｡')).toBe('阿們。');
    expect(collapseRepeatedPunctuation('真的嗎？？是的！！')).toBe('真的嗎？是的！');
    expect(collapseRepeatedPunctuation('第一、、第二；；第三：：')).toBe('第一、第二；第三：');
    expect(collapseRepeatedPunctuation('混排，,，也摺疊')).toBe('混排，也摺疊');
  });

  it('省略號特例與單一標點不動', () => {
    expect(collapseRepeatedPunctuation('等候……主')).toBe('等候……主');
    expect(collapseRepeatedPunctuation('等候………主')).toBe('等候……主');
    expect(collapseRepeatedPunctuation('Wait... really')).toBe('Wait... really');
    expect(collapseRepeatedPunctuation('這個 API, 支援 JSON。')).toBe('這個 API, 支援 JSON。');
    expect(collapseRepeatedPunctuation('版本 3.14 與 1,000 元')).toBe('版本 3.14 與 1,000 元');
  });

  it('純英文區塊摺疊為半形；規則全類別套用、code 與 URL 不動', () => {
    expect(collapseRepeatedPunctuation('Really?? Yes!!')).toBe('Really? Yes!');
    for (const cat of ['prose', 'academic', 'sheet_music', 'slides', 'bible_outline'] as const) {
      const out = applyRulesForCategory([blk('b-1', 'body', '讚美主！！阿們。。')], cat);
      expect(out[0].text).toBe('讚美主！阿們。');
    }
    const code = applyRulesForCategory([blk('b-1', 'code', 'x = a??b')], 'prose');
    expect(code[0].text).toBe('x = a??b');
    const url = applyRulesForCategory([blk('b-1', 'body', '見 https://example.com/a,,b 說明')], 'prose');
    expect(url[0].text).toContain('a,,b');
  });
});

describe('F4 空標題區塊', () => {
  it('僅標點／符號／零寬佔位字元視為空；PUA 與數字不視為空', () => {
    expect(isEmptyHeadingText('')).toBe(true);
    expect(isEmptyHeadingText('。。')).toBe(true);
    expect(isEmptyHeadingText('\u200B\u200C')).toBe(true);
    expect(isEmptyHeadingText('— · —')).toBe(true);
    expect(isEmptyHeadingText('一、')).toBe(false);
    expect(isEmptyHeadingText('3.')).toBe(false);
    expect(isEmptyHeadingText('\uE001')).toBe(false);
  });

  it('規則：空標題移除、有內容標題與空正文行為不變', () => {
    const blocks = [
      blk('b-1', 'heading', '第一章'),
      blk('b-2', 'heading', '。。'),
      blk('b-3', 'numbered', '\u200B'),
      blk('b-4', 'body', '正文內容。'),
    ];
    const out = applyRulesForCategory(blocks, 'prose');
    expect(out.map((b) => b.id)).toEqual(['b-1', 'b-4']);
  });
});

describe('F4 docx meta：通用工具作者不進區塊', () => {
  async function docxWithCreator(creator: string) {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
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
      <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:creator>${creator}</dc:creator>
      </cp:coreProperties>`
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body><w:p><w:r><w:t>正文內容。</w:t></w:r></w:p></w:body>
      </w:document>`
    );
    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    return parseLocalFile(new File([buf], 'meta.docx'));
  }

  it('python-docx 等工具名不產生 meta 區塊', async () => {
    for (const creator of ['python-docx', 'LibreOffice', 'WPS Office', 'pandoc']) {
      const doc = await docxWithCreator(creator);
      expect(doc.blocks.some((b) => b.role === 'meta')).toBe(false);
      expect(doc.blocks.some((b) => b.text.includes(creator))).toBe(false);
    }
  });

  it('真實作者仍保留 meta 區塊（預設略過，能力不減）', async () => {
    const doc = await docxWithCreator('王小明');
    const meta = doc.blocks.find((b) => b.role === 'meta');
    expect(meta?.text).toBe('作者：王小明');
    expect(meta?.skipped).toBe(true);
  });
});
