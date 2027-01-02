import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { classificationService } from '../src/app/classification';
import {
  analyzeSheetMusicEvidence,
  isStrongSheetMusic,
  vetoesSheetMusic,
} from '../src/core/sheet-music-gate';

/**
 * 歌譜強特徵硬閘門（2027-01-02）：三道 OR 強判定＋零證據否決。
 * 負例為程式／數學／Markdown 各一份代表（原各三份合成模板僅標題不同，2027-01-02 去重）
 * 與文學三份公開樣本的去識別
 * corpus 案例（corpus/public/neg-*，原檔本機量測見 PR 描述）；
 * ASCII `|`（程式 `||`、Markdown 表格、數學範數）永不進字元計數。
 */

const CORPUS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../corpus/public',
);

function negativeCases(): { id: string; text: string }[] {
  return readdirSync(CORPUS_ROOT)
    .filter((name) => name.startsWith('neg-'))
    .sort()
    .map((id) => {
      const dir = path.join(CORPUS_ROOT, id);
      const source = readdirSync(dir).find((f) => f.startsWith('source.'))!;
      return { id, text: readFileSync(path.join(dir, source), 'utf8') };
    });
}

describe('歌譜硬閘門：6 份負例（程式／數學／Markdown 各一代表＋文學三）', () => {
  it('負例齊備且全數零記譜證據、觸發否決', () => {
    const cases = negativeCases();
    expect(cases).toHaveLength(6);
    for (const { id, text } of cases) {
      const evidence = analyzeSheetMusicEvidence(text);
      expect(evidence.fe31Count, id).toBe(0);
      expect(evidence.ff5cCount, id).toBe(0);
      expect(evidence.asciiNotationLines, id).toBe(0);
      expect(evidence.chordLines, id).toBe(0);
      expect(isStrongSheetMusic(evidence), id).toBe(false);
      expect(vetoesSheetMusic(evidence), id).toBe(true);
    }
  });

  it('AI 誤判歌譜時否決降級 prose；強證據不問 AI 直接判歌譜', async () => {
    const [negative] = negativeCases();
    const classify = vi.fn(async () => ({ category: 'sheet_music' as const, confidence: 0.9 }));
    const vetoed = await classificationService.decide({
      sample: { sampleText: negative.text },
      classify,
    });
    expect(vetoed.category).toBe('prose');
    expect(vetoed.source).toBe('rule');
    expect(vetoed.degradations.map((d) => d.code)).toContain('SHEET_MUSIC_VETOED');

    const strongSample = [
      '同奔賽程 B 大調 2/2',
      '︱ —— 一、天來呼 ︱ —— 屬天賽 — ︱',
      '︱ —— 二、我們同 ︱ —— 奔賽程 — ︱',
      '（副）終極賽程，榮耀盼望。',
    ].join('\n');
    const classify2 = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));
    const strong = await classificationService.decide({
      sample: { sampleText: strongSample },
      classify: classify2,
    });
    expect(strong.category).toBe('sheet_music');
    expect(strong.source).toBe('rule');
    expect(classify2).not.toHaveBeenCalled();
  });
});

describe('歌譜硬閘門：特徵判定', () => {
  it('ASCII 簡譜行脈絡成立；程式 || 與 Markdown 表格不成立', () => {
    const jianpu = '1 2 3 4 | 5 6 7 1 |\n3 2 1 2 | 3 - - - |';
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(jianpu))).toBe(true);

    const code = Array.from(
      { length: 20 },
      (_, i) => `if (a${i} || b${i}) { x = y | z; }`,
    ).join('\n');
    expect(vetoesSheetMusic(analyzeSheetMusicEvidence(code))).toBe(true);

    const mdTable = ['| 功能 | 狀態 |', '| --- | --- |', '| 甲 | 完成 |', '| 乙 | 完成 |'].join('\n');
    expect(vetoesSheetMusic(analyzeSheetMusicEvidence(mdTable))).toBe(true);

    const math = Array.from({ length: 20 }, () => '||A + B|| <= c || |A| + |B| ||').join('\n');
    expect(vetoesSheetMusic(analyzeSheetMusicEvidence(math))).toBe(true);
  });

  it('DNA 單字母列不誤觸和弦行；真和弦行成立', () => {
    const dna = 'G G | G G C C C A G G G A G G A | G G C G G G A\nA | G A C T G C C C A G G G | G G | G C T G G A | G A';
    expect(analyzeSheetMusicEvidence(dna).chordLines).toBe(0);
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(dna))).toBe(false);

    const chords = 'G D Em Bm\nC G Am D7\n歌詞一行，繼續唱下去。';
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(chords))).toBe(true);
  });

  it('收緊和弦延伸數字：紙張 A4 B5、維生素 B12 D3、功能鍵 F1 F2、G7 G20、AM FM 不誤觸和弦行', () => {
    const falseChords = [
      'A4 B5 A3 B4',
      'B12 D3 E2',
      'F1 F2 F3 F4',
      'G7 G20 G8',
      'AM FM PM',
      'A B C D',
    ].join('\n');
    const ev = analyzeSheetMusicEvidence(falseChords);
    expect(ev.chordLines).toBe(0);
    expect(isStrongSheetMusic(ev)).toBe(false);
    expect(vetoesSheetMusic(ev)).toBe(true);

    const legalChords = 'Dm7 G7 Cmaj7\nD/F# C/G Gsus4 Cadd9\n歌詞一行。';
    expect(analyzeSheetMusicEvidence(legalChords).chordLines).toBe(2);
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(legalChords))).toBe(true);
  });

  it('全形 ｜ 須計數＋密度＋同行多個；頁眉式一行一個不成立', () => {
    const header = Array.from({ length: 30 }, (_, i) => `書名｜第${i + 1}章 內文段落文字。`).join('\n');
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(header))).toBe(false);

    const sheet = '1 ｜ 2 ｜ 3 ｜ 4 ｜\n5 ｜ 6 ｜ 7 ｜ 1 ｜\n歌詞一行。';
    expect(isStrongSheetMusic(analyzeSheetMusicEvidence(sheet))).toBe(true);
  });

  it('純歌詞有副歌標記保留 AI 判定空間（不否決、不強判）', () => {
    const lyrics = '（副）我們同奔賽程，\n向著標竿直跑。\n（一）天來呼召，\n屬天賽程。';
    const evidence = analyzeSheetMusicEvidence(lyrics);
    expect(isStrongSheetMusic(evidence)).toBe(false);
    expect(vetoesSheetMusic(evidence)).toBe(false);
  });

  it('逐頁：強證據頁不問 AI，零證據頁否決 AI 歌譜', async () => {
    const classifyPages = vi.fn(async (pages: { pageNumber: number }[]) => ({
      categories: Object.fromEntries(pages.map((p) => [p.pageNumber, 'sheet_music' as const])),
      confidences: Object.fromEntries(pages.map((p) => [p.pageNumber, 0.9])),
    }));
    const decision = await classificationService.decidePages({
      pages: [
        { pageNumber: 1, sampleText: '︱ — ︱ — ︱ — ︱ — 歌詞' },
        { pageNumber: 2, sampleText: '經文 8:11 註解與信息選讀，一般文章段落。' },
      ],
      classifyPages,
    });
    expect(decision.categories[1]).toBe('sheet_music');
    expect(decision.categories[2]).toBe('prose');
    expect(classifyPages).toHaveBeenCalledWith([
      expect.objectContaining({ pageNumber: 2 }),
    ]);
  });
});
