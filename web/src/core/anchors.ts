import type { RawBlock, StructuredBlock } from '../domain/types';

/**
 * 區塊穩定錨點（M1 自舊 pipeline 純搬移；M5 型別強制：輸入為
 * Raw／Structured 階段型別，輸出補 anchor——Finalize 產 FinalBlock
 * 的前半步；持久化區塊亦可傳入，泛型保留其形狀）。
 * 格式 `${pageNumber ?? 0}|${正規化前24字}|${同錨重複序號}`，
 * 供重新分析時精準與前綴轉移使用者覆寫。
 */

/**
 * anchor 基準鍵（`${page}|${正規化前24字}`）：S6 以 rawText（glyphMap 套用前
 * 原文）為基準，重新分析重套 glyph 後 anchor 不漂移。S8 區塊編輯為新區塊
 * 產生不衝突 anchor 時共用此鍵（既有區塊 anchor 不重算、不漂移）。
 */
export function blockAnchorBaseKey(
  block: Pick<RawBlock, 'pageNumber' | 'rawText' | 'text'>,
): string {
  const page = block.pageNumber ?? 0;
  const norm = (block.rawText ?? block.text).replace(/[\s\u00A0\u3000|]+/g, '').slice(0, 24);
  return `${page}|${norm}`;
}

export function assignBlockAnchors<T extends StructuredBlock & { anchor?: string }>(
  blocks: readonly T[],
): Array<T & { anchor: string }> {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const baseKey = blockAnchorBaseKey(block);
    const occ = seen.get(baseKey) ?? 0;
    seen.set(baseKey, occ + 1);
    const anchor = `${baseKey}|${occ}`;
    return block.anchor === anchor
      ? (block as T & { anchor: string })
      : { ...block, anchor };
  });
}
