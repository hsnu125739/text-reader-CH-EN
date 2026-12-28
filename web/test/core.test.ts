import { describe, expect, it } from 'vitest';
import { cleanTextForSpeech } from '../src/core/cleaner';
import {
  applyAiDecisions,
  parsePastedText,
  rebuildSentences,
  restoreRuleRoles,
} from '../src/core/pipeline';
import { splitTextIntoSentences } from '../src/core/sentences';
import { buildSpeakingPayload, escapeXml } from '../src/core/ssml';

describe('除噪、分句、混讀、SSML 與 AI 決策還原（AC-07 / AC-08）', () => {
  it('cleanTextForSpeech 移除長裸網址（>30 字）與註腳標記', () => {
    const raw =
      '請見研究報告[1]與附錄[註2]，詳情在 https://example.com/very/long/path/with/many/query?params=12345 說明。';
    const cleaned = cleanTextForSpeech(raw);
    expect(cleaned).not.toContain('[1]');
    expect(cleaned).not.toContain('[註2]');
    expect(cleaned).not.toContain('https://example.com/very/long');
    expect(cleaned).toContain('請見研究報告與附錄');
  });

  it('中英文分句：閉合引號黏著、保護縮寫與小數點、單句超長上限切分', () => {
    const zh = splitTextIntoSentences('他說：「你好嗎？」接著微笑道：「一切順利！」');
    expect(zh).toEqual(['他說：「你好嗎？」', '接著微笑道：「一切順利！」']);

    const en = splitTextIntoSentences(
      'Dr. Smith met Mrs. Lee in the U.S. e.g. at 3.14 p.m. today. Everything went well!'
    );
    expect(en).toEqual([
      'Dr. Smith met Mrs. Lee in the U.S. e.g. at 3.14 p.m. today.',
      'Everything went well!',
    ]);

    // 中文超長句（> 220 字）自動於逗號處再切分且 UTF-8 bytes 遠低於 5000
    const longZh = Array.from({ length: 30 }, () => '這是一段測試文字，').join('') + '結束。';
    const zhParts = splitTextIntoSentences(longZh);
    expect(zhParts.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const part of zhParts) {
      expect(part.length).toBeLessThanOrEqual(220);
      expect(enc.encode(part).byteLength).toBeLessThan(5000);
    }

    // 英文超長句（> 450 字）自動切分
    const longEn =
      Array.from({ length: 40 }, (_, i) => `segment number ${i},`).join(' ') + ' done.';
    const enParts = splitTextIntoSentences(longEn);
    expect(enParts.length).toBeGreaterThan(1);
    for (const part of enParts) {
      expect(part.length).toBeLessThanOrEqual(450);
      expect(enc.encode(part).byteLength).toBeLessThan(5000);
    }
  });

  it('中英混讀：auto_per_sentence 與 document_primary 切換', () => {
    const doc = parsePastedText(
      [
        '這個 API 支援 JSON 格式回傳，並確保繁體中文朗讀自然流暢。',
        '',
        'The service enforces strict monthly quotas.',
      ].join('\n')
    );

    expect(doc.primaryLang).toBe('zh');
    expect(doc.sentences.map((s) => s.lang)).toEqual(['zh', 'en']);

    const primaryOnly = rebuildSentences(doc.blocks, doc.primaryLang, 'document_primary');
    expect(primaryOnly.sentences.map((s) => s.lang)).toEqual(['zh', 'zh']);
    expect(primaryOnly.totalEstimatedSeconds).toBeGreaterThan(0);

    // 英文為主的文章（CJK < 20%）主語言判為 en
    const enDoc = parsePastedText(
      'This entire document is written in English with only two 中文 words.'
    );
    expect(enDoc.primaryLang).toBe('en');
  });

  it('SSML 跳脫、角色模板、Chirp 3: HD 移除 pitch 與 ssmlEnabled 關閉', () => {
    expect(escapeXml(`A & B < C > "D" 'E'`)).toBe(
      'A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;'
    );

    const h1 = {
      id: 'b-001-s0',
      blockId: 'b-001',
      index: 0,
      text: '第 1 章 <序> & "簡介"',
      lang: 'zh' as const,
      role: 'h1' as const,
      isBlockEnd: true,
      estimatedSeconds: 2,
    };

    const wavenetH1 = buildSpeakingPayload(h1, 'cmn-TW-Wavenet-A', 'wavenet', true);
    expect(wavenetH1.inputType).toBe('ssml');
    expect(wavenetH1.languageCode).toBe('cmn-TW');
    expect(wavenetH1.content).toBe(
      '<speak><break time="400ms"/><prosody rate="92%" pitch="-1st">第 1 章 &lt;序&gt; &amp; &quot;簡介&quot;</prosody><break time="650ms"/></speak>'
    );

    // Chirp 3: HD 不得含 pitch 屬性
    const chirpH1 = buildSpeakingPayload(h1, 'cmn-TW-Chirp3-HD-Aoede', 'chirp3_hd', true);
    expect(chirpH1.content).not.toContain('pitch=');
    expect(chirpH1.content).toContain('<break time="400ms"/>');
    expect(chirpH1.content).toContain('rate="92%"');

    // ssmlEnabled = false 改送純文字
    const plainH1 = buildSpeakingPayload(h1, 'cmn-TW-Wavenet-A', 'wavenet', false);
    expect(plainH1.inputType).toBe('text');
    expect(plainH1.content).toBe('第 1 章 <序> & "簡介"');

    // body 段落中 vs 段落末句
    const midBody = buildSpeakingPayload(
      { ...h1, role: 'body', text: '一般句子。', isBlockEnd: false },
      'cmn-TW-Wavenet-A',
      'wavenet',
      true
    );
    expect(midBody.content).toBe('<speak>一般句子。</speak>');

    const endBody = buildSpeakingPayload(
      { ...h1, role: 'body', text: '段落結尾。', isBlockEnd: true },
      'cmn-TW-Wavenet-A',
      'wavenet',
      true
    );
    expect(endBody.content).toBe('<speak>段落結尾。<break time="320ms"/></speak>');
  });

  it('applyAiDecisions 100% 保留原文不改寫，restoreRuleRoles 完整還原', () => {
    const doc = parsePastedText(
      ['導覽列雜訊文字', '', '真正的文章標題', '', '這是正文第一句。這是第二句。'].join('\n')
    );
    const originalTexts = doc.blocks.map((b) => b.text);
    const originalRuleRoles = doc.blocks.map((b) => b.ruleRole);

    const cleaned = applyAiDecisions(
      doc,
      [
        { id: doc.blocks[0].id, role: 'noise' },
        { id: doc.blocks[1].id, role: 'h1' },
      ],
      'auto_per_sentence'
    );

    expect(cleaned.aiCleaned).toBe(true);
    // 100% 保留原文一字不差
    expect(cleaned.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(cleaned.blocks.map((b) => b.ruleRole)).toEqual(originalRuleRoles);
    expect(cleaned.blocks[0].role).toBe('noise');
    expect(cleaned.blocks[0].skipped).toBe(true);
    expect(cleaned.blocks[1].role).toBe('h1');
    expect(cleaned.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(false);

    // 一鍵還原規則判斷
    const restored = restoreRuleRoles(cleaned, 'auto_per_sentence');
    expect(restored.aiCleaned).toBe(false);
    expect(restored.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(restored.blocks.map((b) => b.role)).toEqual(originalRuleRoles);
    expect(restored.blocks[0].skipped).toBe(false);
    expect(restored.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(true);
  });
});
