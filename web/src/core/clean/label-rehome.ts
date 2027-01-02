import type { DocCategory } from '@reader/shared';
import {
  evaluateLabelRows,
  labelBlockRole,
  matchLeadingLabel,
  matchStandaloneLabel,
  type LabelKind,
  type LabelRow,
  type LeadingLabel,
  type StandaloneLabel,
} from '../../domain/label-patterns';
import type { StructuredBlock } from '../../domain/types';

/**
 * 標號歸位清理前段（標號歸位，2027-01-02 裁決）：TXT/MD 無版面
 * 幾何、PDF/HTML 路徑漏接時（尤其標號落在頁尾、內容在次頁的
 * 跨頁形狀），在區塊層做兜底——
 * 1. 獨立標號塊＋次一內容塊：標號掛回內容開頭，合併為一塊
 *    （強制段首切塊由「內容塊本身獨立」保證，不掛前塊尾端）。
 * 2. 標號黏前塊尾端（句終後）：摘下掛到次一內容塊開頭。
 * 3. 同塊多段標號（verse/note/question，如多節經文併成一塊）：
 *    依標號段首強制切塊；verse 另要求同章節號遞增，擋時刻表
 *    式併段。outline 不在此切（編號結構由 Structure 階段處理）。
 * 4. 行首標號已正確者不改文字，僅依認定結果定角色
 *    （verse→verse；table 角色的 outline/question/note→body）。
 * 認定閘門共用 domain/label-patterns：同 kind ≥2＋右側正文
 * 比例 ≥60%。sheet_music 類別整體跳過（歌譜編號屬記譜結構，
 * 同 layout-policy 排除法）。
 */

const CONTENT_ROLES = new Set(['body', 'verse', 'table', 'quote']);
const LABEL_BLOCK_ROLES = new Set(['body', 'numbered', 'heading', 'table', 'verse']);

function isEligible(block: StructuredBlock): boolean {
  return !block.skipped;
}

function categoryOf(
  block: StructuredBlock,
  fallback: DocCategory,
  pageCategories?: Record<number, DocCategory>
): DocCategory {
  return (
    (block.pageNumber !== undefined ? pageCategories?.[block.pageNumber] : undefined) ??
    fallback
  );
}

/** 次一內容塊索引：可跨過至多 2 個 noise/toc 塊（頁碼等），跨頁不限 */
function nextContentIndex(blocks: StructuredBlock[], from: number): number {
  let skipped = 0;
  for (let i = from + 1; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.role === 'noise' || b.role === 'toc') {
      if (++skipped > 2) return -1;
      continue;
    }
    return CONTENT_ROLES.has(b.role) && isEligible(b) ? i : -1;
  }
  return -1;
}

interface TailLabel {
  label: StandaloneLabel;
  head: string;
}

/** 標號黏在句終之後的塊尾（如「前節內容。2:8」） */
function matchTailLabel(text: string): TailLabel | null {
  const trimmed = text.trimEnd();
  const m = trimmed.match(/([。！？；])\s*(\S{1,16})$/);
  if (!m || m.index === undefined) return null;
  const label = matchStandaloneLabel(m[2]);
  if (!label) return null;
  const head = trimmed.slice(0, m.index + m[1].length).trim();
  if (!head) return null;
  return { label, head };
}

function withLabelHead(
  content: StructuredBlock,
  label: StandaloneLabel
): StructuredBlock {
  const role = labelBlockRole(label.kind);
  const merged: StructuredBlock = {
    ...content,
    text: `${label.text} ${content.text.trim()}`,
    role,
    ruleRole: role,
    skipped: false,
  };
  delete merged.level;
  delete merged.ruleLevel;
  delete merged.numbering;
  return merged;
}

interface Segment {
  label: LeadingLabel;
  content: string;
  start: number;
}

/** 同塊內的標號段首位置（塊首或句終後） */
function findSegments(text: string): { head: string; segments: Segment[] } {
  const boundaries: number[] = [0];
  for (const m of text.matchAll(/[。！？；]\s*/g)) {
    if (m.index !== undefined) boundaries.push(m.index + m[0].length);
  }
  const segments: Segment[] = [];
  for (const pos of boundaries) {
    if (pos >= text.length) continue;
    const leading = matchLeadingLabel(text.slice(pos));
    if (!leading || leading.kind === 'outline') continue;
    segments.push({ label: leading, content: '', start: pos });
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const contentStart = seg.start + (text.slice(seg.start).length - seg.label.rest.length);
    const contentEnd = i + 1 < segments.length ? segments[i + 1].start : text.length;
    seg.content = text.slice(contentStart, contentEnd).trim();
  }
  const head =
    segments.length > 0 ? text.slice(0, segments[0].start).trim() : text.trim();
  return { head, segments };
}

function segmentsPassGate(segments: Segment[]): boolean {
  if (segments.length < 2) return false;
  const kind = segments[0].label.kind;
  if (!segments.every((s) => s.label.kind === kind)) return false;
  if (kind === 'verse') {
    // 同章、節號嚴格遞增：擋時刻表併段（9:30→10:30 章不同）
    for (let i = 1; i < segments.length; i++) {
      const prev = segments[i - 1].label;
      const curr = segments[i].label;
      if (curr.chapter !== prev.chapter) return false;
      if ((curr.verse ?? 0) <= (prev.verse ?? 0)) return false;
    }
  }
  if (kind === 'note') {
    for (let i = 1; i < segments.length; i++) {
      const prev = segments[i - 1].label;
      const curr = segments[i].label;
      const prevKey = (prev.verse ?? 0) * 100 + (prev.noteIndex ?? 0);
      const currKey = (curr.verse ?? 0) * 100 + (curr.noteIndex ?? 0);
      if (currKey <= prevKey) return false;
    }
  }
  const rows: LabelRow[] = segments.map((s) => ({ label: s.label, content: s.content }));
  return evaluateLabelRows(rows).has(kind);
}

function splitMergedBlock(block: StructuredBlock): StructuredBlock[] {
  const { head, segments } = findSegments(block.text);
  if (!segmentsPassGate(segments)) return [block];
  const out: StructuredBlock[] = [];
  if (head) out.push({ ...block, text: head });
  segments.forEach((seg, i) => {
    const role = labelBlockRole(seg.label.kind);
    const child: StructuredBlock = {
      ...block,
      id: out.length === 0 && i === 0 ? block.id : `${block.id}-lb${i + 1}`,
      text: `${seg.label.text} ${seg.content}`,
      role,
      ruleRole: role,
      skipped: false,
    };
    delete child.level;
    delete child.ruleLevel;
    delete child.numbering;
    out.push(child);
  });
  return out;
}

export function rehomeStandaloneLabelBlocks(
  blocks: StructuredBlock[],
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>
): StructuredBlock[] {
  const active = (b: StructuredBlock): boolean =>
    isEligible(b) && categoryOf(b, fallbackCategory, pageCategories) !== 'sheet_music';

  // ── 蒐集獨立標號塊／尾黏標號／行首標號列，統一過認定閘門 ──
  interface Event {
    type: 'standalone' | 'tail';
    label: StandaloneLabel;
    labelIdx: number;
    contentIdx: number;
    head?: string;
    /** 標號與內容之間一併併入的短標題塊（如「註解」）索引 */
    extraIdx?: number;
    /** 併入後內容文字（短標題＋內容，覆寫 contentIdx 原文） */
    contentText?: string;
  }
  const events: Event[] = [];
  const rows: LabelRow[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!active(block)) continue;

    if (LABEL_BLOCK_ROLES.has(block.role)) {
      const standalone = matchStandaloneLabel(block.text);
      if (standalone) {
        const contentIdx = nextContentIndex(blocks, i);
        if (contentIdx > 0) {
          const content = blocks[contentIdx];
          const pageGap =
            block.pageNumber !== undefined && content.pageNumber !== undefined
              ? content.pageNumber - block.pageNumber
              : 0;
          // 內容已自帶行首標號者不重複掛；跨超過一頁者不歸位
          if (pageGap >= 0 && pageGap <= 1 && !matchLeadingLabel(content.text)) {
            // 標號＋短標題＋冒號內容形狀（如 12#1／註解／：生命的光…）：
            // 短標題與內容一併併入，保留原文「12#1 註解：…」（朗讀展開在 speech/normalizer）
            const shortTitle = content.text.trim();
            const followingIdx =
              shortTitle.length <= 6 &&
              !/[。！？；：:]/.test(shortTitle) &&
              (content.role === 'body' || content.role === 'heading')
                ? nextContentIndex(blocks, contentIdx)
                : -1;
            const following =
              followingIdx > 0 ? blocks[followingIdx] : undefined;
            if (
              following &&
              (/^[：:]/.test(following.text.trim()) ||
                /^(?:註解|注解|說明|说明|討論|讨论|備註|备注)$/.test(shortTitle))
            ) {
              const contentText = /^[：:]/.test(following.text.trim())
                ? `${shortTitle}${following.text.trim()}`
                : `${shortTitle} ${following.text.trim()}`;
              events.push({
                type: 'standalone',
                label: standalone,
                labelIdx: i,
                contentIdx: followingIdx,
                extraIdx: contentIdx,
                contentText,
              });
              rows.push({ label: standalone, content: contentText });
            } else {
              events.push({ type: 'standalone', label: standalone, labelIdx: i, contentIdx });
              rows.push({ label: standalone, content: content.text });
            }
            continue;
          }
        }
      }
    }

    if (CONTENT_ROLES.has(block.role)) {
      const tail = matchTailLabel(block.text);
      if (tail) {
        const contentIdx = nextContentIndex(blocks, i);
        if (contentIdx > 0 && !matchLeadingLabel(blocks[contentIdx].text)) {
          events.push({
            type: 'tail',
            label: tail.label,
            labelIdx: i,
            contentIdx,
            head: tail.head,
          });
          rows.push({ label: tail.label, content: blocks[contentIdx].text });
          continue;
        }
      }
      const leading = matchLeadingLabel(block.text);
      if (leading) rows.push({ label: leading, content: leading.rest });
    }
  }

  const passedKinds: Set<LabelKind> = evaluateLabelRows(rows);
  const applied = events.filter((e) => passedKinds.has(e.label.kind));

  let result = blocks;
  if (applied.length > 0) {
    const removed = new Set<number>();
    const replaced = new Map<number, StructuredBlock>();
    for (const e of applied) {
      if (replaced.has(e.contentIdx)) continue;
      const contentBlock =
        e.contentText !== undefined
          ? { ...blocks[e.contentIdx], text: e.contentText }
          : blocks[e.contentIdx];
      replaced.set(e.contentIdx, withLabelHead(contentBlock, e.label));
      if (e.type === 'standalone') {
        removed.add(e.labelIdx);
        if (e.extraIdx !== undefined) removed.add(e.extraIdx);
      } else if (e.head !== undefined) {
        const prior = replaced.get(e.labelIdx);
        if (prior) {
          // 連續 tail：本塊已被前一標號歸位（「8:11 內容。8:12」），
          // 只摘尾端標號，保留前一歸位結果，不以 head 整塊覆寫
          const trimmed = prior.text.trimEnd();
          const text = trimmed.endsWith(e.label.text)
            ? trimmed.slice(0, trimmed.length - e.label.text.length).trimEnd()
            : prior.text;
          replaced.set(e.labelIdx, { ...prior, text });
        } else {
          replaced.set(e.labelIdx, { ...blocks[e.labelIdx], text: e.head });
        }
      }
    }
    result = blocks
      .map((b, i) => replaced.get(i) ?? b)
      .filter((_, i) => !removed.has(i));
  }

  // ── 同塊多段強制切塊（逐塊獨立閘門）──
  result = result.flatMap((block) =>
    active(block) && CONTENT_ROLES.has(block.role) ? splitMergedBlock(block) : [block]
  );

  // ── 行首標號角色定案（文字不動）──
  if (passedKinds.size > 0) {
    result = result.map((block) => {
      if (!active(block)) return block;
      const leading = matchLeadingLabel(block.text);
      if (!leading || !passedKinds.has(leading.kind)) return block;
      if (leading.kind === 'verse' && (block.role === 'body' || block.role === 'table' || block.role === 'quote')) {
        return { ...block, role: 'verse' as const, ruleRole: 'verse' as const, skipped: false };
      }
      if (leading.kind !== 'verse' && block.role === 'table') {
        return { ...block, role: 'body' as const, ruleRole: 'body' as const, skipped: false };
      }
      return block;
    });
  }

  return result.map((b, i) => (b.order === i ? b : { ...b, order: i }));
}
