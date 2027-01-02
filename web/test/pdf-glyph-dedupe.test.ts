import { describe, expect, it } from 'vitest';
import { createGlyphDeduper } from '../src/parsers/pdf/glyph-dedupe';
import type { RawGlyph } from '../src/parsers/pdf/types';

/**
 * PDF 字元層去重（2027-01-02）：雙重繪製（假粗體／描邊強調）使同一
 * 字元在幾乎相同位置出現兩次，歌譜實測重字遍地（呼呼召、終極賽
 * 終極賽程、(2017(2017）。真疊字相距約一字級，不應誤殺。
 */
const glyph = (over: Partial<RawGlyph> = {}): RawGlyph => ({
  str: '呼',
  x: 213,
  y: 714.48,
  width: 14.04,
  height: 14.04,
  fontSize: 14.04,
  fontFamily: 'DFKai',
  isRotatedVertical: false,
  isBold: false,
  ...over,
});

describe('PDF 字元層去重（雙重繪製）', () => {
  it('同字同位置偏移 0.1pt 的第二份判重複', () => {
    const d = createGlyphDeduper();
    expect(d.isDuplicate(glyph())).toBe(false);
    expect(d.isDuplicate(glyph({ x: 213.1 }))).toBe(true);
    // 三重繪製同樣只留一份
    expect(d.isDuplicate(glyph({ x: 213.2 }))).toBe(true);
  });

  it('詞句級重複 item 同樣去重', () => {
    const d = createGlyphDeduper();
    const phrase = glyph({ str: '終極賽', x: 178.9, y: 373, width: 42.12 });
    expect(d.isDuplicate(phrase)).toBe(false);
    expect(d.isDuplicate({ ...phrase, x: 179 })).toBe(true);
  });

  it('真疊字（相距一字級）不誤殺', () => {
    const d = createGlyphDeduper();
    expect(d.isDuplicate(glyph())).toBe(false);
    expect(d.isDuplicate(glyph({ x: 213 + 14.04 }))).toBe(false);
    expect(d.isDuplicate(glyph({ y: 714.48 - 18 }))).toBe(false);
  });

  it('不同字、不同字體、不同字級不判重複', () => {
    const d = createGlyphDeduper();
    expect(d.isDuplicate(glyph())).toBe(false);
    expect(d.isDuplicate(glyph({ str: '召' }))).toBe(false);
    expect(d.isDuplicate(glyph({ fontFamily: 'Other' }))).toBe(false);
    expect(d.isDuplicate(glyph({ fontSize: 20, width: 20, height: 20 }))).toBe(false);
  });

  it('重疊率 >80%（中心距 ≥1pt）仍判重複', () => {
    const d = createGlyphDeduper();
    expect(d.isDuplicate(glyph())).toBe(false);
    // 偏移 2pt：重疊 (12.04×14.04)/(14.04²) ≈ 86%
    expect(d.isDuplicate(glyph({ x: 215 }))).toBe(true);
    // 偏移 4pt：重疊 ≈ 71%，視為不同位置保留
    expect(d.isDuplicate(glyph({ x: 217 }))).toBe(false);
  });

  it('目錄引導點長 item 偏移大、重疊率高不誤殺（f4 實測）', () => {
    const d = createGlyphDeduper();
    const leader = glyph({ str: '…'.repeat(43), x: 254.76, y: 355.77, width: 267.84, height: 12.72, fontSize: 12.72 });
    expect(d.isDuplicate(leader)).toBe(false);
    expect(d.isDuplicate({ ...leader, x: 236.04 })).toBe(false);
  });

  it('大量同字不同位置效能可接受（鄰近比對）', () => {
    const d = createGlyphDeduper();
    const start = performance.now();
    let dup = 0;
    for (let i = 0; i < 5000; i++) {
      if (d.isDuplicate(glyph({ x: 36 + (i % 40) * 14.04, y: 36 + Math.floor(i / 40) * 18 }))) dup++;
    }
    expect(dup).toBe(0);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
