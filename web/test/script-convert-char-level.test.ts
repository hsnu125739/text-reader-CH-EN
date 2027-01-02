/**
 * 簡轉繁逐字原則＋搜尋繁簡雙關鍵詞（使用者 2027-01-02 定案）：
 * - 只逐字轉字形、不逐詞翻譯：詞表只保留一對多消歧條目
 * - 一對多靠詞彙上下文選字（发／干／后／里／钟／面）
 * - 搜尋無論搜簡體或繁體，繁／簡兩形式一起搜、去重、標示命中形式
 * 字典為本機瘦身字典查表，不真打 AI/TTS、不碰 IDB。
 */
import { describe, expect, it } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import { searchDocument } from '../src/app/document-search';
import {
  convertBlocksIfSimplified,
  expandSearchQueryVariants,
  loadScriptConverters,
} from '../src/core/script-convert';
import { filterDisambiguationPhrases } from '../src/core/script-dict';

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

function makeDoc(texts: string[]): DocumentRecord {
  return {
    id: 'doc-s2t-search',
    title: '繁簡搜尋測試',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks: texts.map((text, i) => block({ id: `b${i}`, order: i, text })),
    sentences: [],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 0,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  } as unknown as DocumentRecord;
}

describe('逐字原則詞表過濾', () => {
  it('只保留逐字結果異於詞條的消歧條目', () => {
    const charMap = new Map([
      ['发', '發'],
      ['头', '頭'],
      ['这', '這'],
      ['书', '書'],
    ]);
    const kept = filterDisambiguationPhrases(
      [
        ['头发', '頭髮'],
        ['这本书', '這本書'],
        ['出发', '出發'],
      ],
      charMap,
    );
    expect(kept).toEqual([['头发', '頭髮']]);
  });
});

describe('逐字簡轉繁', () => {
  it('一對多靠詞彙消歧，其餘逐字', async () => {
    const { s2t } = await loadScriptConverters();
    expect(s2t('头发')).toBe('頭髮');
    expect(s2t('出发')).toBe('出發');
    expect(s2t('干杯')).toBe('乾杯');
    expect(s2t('干活')).toBe('幹活');
    expect(s2t('皇后')).toBe('皇后');
    expect(s2t('后面')).toBe('後面');
    expect(s2t('公里')).toBe('公里');
    expect(s2t('时钟')).toBe('時鐘');
    expect(s2t('表面')).toBe('表面');
  });

  it('不逐詞改用詞、不轉台灣用詞', async () => {
    const { s2t } = await loadScriptConverters();
    expect(s2t('信息软件网络视频')).toBe('信息軟件網絡視頻');
    expect(s2t('这本书讲述了学习中文的方法')).toBe('這本書講述了學習中文的方法');
  });

  it('區塊轉換原文保留 sourceText', async () => {
    const simplified = '这本书讲述了学习中文的方法与乐趣，读者可以从目录开始阅读。';
    const result = await convertBlocksIfSimplified<{ text: string; sourceText?: string }>([
      { text: simplified },
    ]);
    expect(result.converted).toBe(true);
    expect(result.blocks[0].sourceText).toBe(simplified);
    expect(result.blocks[0].text).not.toContain('这本书');
  });
});

describe('搜尋繁簡雙關鍵詞', () => {
  it('expandSearchQueryVariants 繁簡兩形式去重、原查詢在前', async () => {
    const converters = await loadScriptConverters();
    expect(expandSearchQueryVariants('这本书', converters)).toEqual(['这本书', '這本書']);
    expect(expandSearchQueryVariants('這本書', converters)).toEqual(['這本書', '这本书']);
    expect(expandSearchQueryVariants('恩典', converters)).toEqual(['恩典']);
    expect(expandSearchQueryVariants('这本书', null)).toEqual(['这本书']);
    expect(expandSearchQueryVariants('  ', converters)).toEqual([]);
  });

  it('搜簡體命中繁體文件、搜繁體命中簡體文件，標示命中形式', async () => {
    const converters = await loadScriptConverters();
    const tradDoc = makeDoc(['這本書講述恩典。']);
    const simpDoc = makeDoc(['这本书讲述恩典。']);

    const fromSimplified = searchDocument(tradDoc, '这本书', {
      variants: expandSearchQueryVariants('这本书', converters),
    });
    expect(fromSimplified.hits).toHaveLength(1);
    expect(fromSimplified.hits[0].matchedQuery).toBe('這本書');

    const fromTraditional = searchDocument(simpDoc, '這本書', {
      variants: expandSearchQueryVariants('這本書', converters),
    });
    expect(fromTraditional.hits).toHaveLength(1);
    expect(fromTraditional.hits[0].matchedQuery).toBe('这本书');
  });

  it('繁簡形式同位置命中去重（不重複計數）', async () => {
    const converters = await loadScriptConverters();
    const doc = makeDoc(['恩典夠用，恩典夠用。']);
    const result = searchDocument(doc, '恩典', {
      variants: expandSearchQueryVariants('恩典', converters),
    });
    expect(result.hits).toHaveLength(2);
    expect(result.hits.every((h) => h.matchedQuery === '恩典')).toBe(true);
  });
});
