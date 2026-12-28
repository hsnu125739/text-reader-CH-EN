import type { BlockRole, TextBlock } from '@reader/shared';

/** 純裝飾分隔線（= - * _ ~ ─ ━ • · 等符號組成） */
const DECORATIVE_LINE_RE = /^[\s=\-*_~─━•·—–＝－＊＿～・]{3,}$/;

/** 裸網址（超過 30 字元時於朗讀文字中移除） */
const BARE_URL_RE = /https?:\/\/[^\s<>()[\]{}"'「」『』，。！？；：、]+/gi;

/** 句中註腳標記：[1]、[12]、[註1]、[注 2] */
const FOOTNOTE_RE = /\[\s*(?:[註注]\s*)?\d+\s*\]/g;

/** 常見中文與英文章節標題樣式 */
export const CHAPTER_HEADING_RE =
  /^(?:第.{1,5}[部篇卷章節回]|Chapter\s+\d+|Part\s+\d+|[一二三四五六七八九十百]+[、.]|\d+(?:\.\d+)*\s+\S)/i;

/**
 * 判斷是否為純裝飾分隔線（例如 `---`、`===`、`────`）。
 */
export function isDecorativeSeparator(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return DECORATIVE_LINE_RE.test(trimmed);
}

/**
 * 清理即將送往 TTS 的朗讀文字：
 * - 移除長度 > 30 字元的裸網址
 * - 移除上標式註腳編號（如 [1]、[註1]）
 * - 整理多餘空白
 */
export function cleanTextForSpeech(text: string): string {
  const withoutLongUrls = text.replace(BARE_URL_RE, (match) =>
    match.length > 30 ? '' : match
  );
  const withoutFootnotes = withoutLongUrls.replace(FOOTNOTE_RE, '');
  return withoutFootnotes.replace(/[ \t]{2,}/g, ' ').trim();
}

/** 簡易 Markdown 標題前綴（# / ## / ###） */
const MD_HEADING_PREFIX_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/**
 * 依純文字行內容偵測簡易標題角色（供 txt / paste 與輔助判斷使用）。
 */
export function detectSimpleHeadingRole(text: string): BlockRole {
  const trimmed = text.trim();
  if (!trimmed) return 'body';

  const mdMatch = trimmed.match(MD_HEADING_PREFIX_RE);
  if (mdMatch) {
    const level = mdMatch[1].length;
    return level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
  }

  if (trimmed.length > 60) return 'body';
  if (/[。！？!?]$/.test(trimmed)) return 'body';

  if (/^(?:第.{1,5}[部篇卷章回]|Chapter\s+\d+|Part\s+\d+)/i.test(trimmed)) {
    return 'h1';
  }
  if (/^(?:第.{1,5}節|[一二三四五六七八九十百]+[、.])/.test(trimmed)) {
    return 'h2';
  }
  if (/^\d+(?:\.\d+)+\s+\S/.test(trimmed)) {
    return 'h3';
  }
  return 'body';
}

/**
 * 解析純文字行的簡易標題角色與淨化文字（若是 `# / ## / ###` 前綴則去除前導 `#` 與空白）。
 */
export function parseSimpleHeading(text: string): { role: BlockRole; text: string } {
  const trimmed = text.trim();
  const mdMatch = trimmed.match(MD_HEADING_PREFIX_RE);
  if (mdMatch) {
    const level = mdMatch[1].length;
    const role: BlockRole = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
    return { role, text: mdMatch[2].trim() };
  }
  return { role: detectSimpleHeadingRole(trimmed), text: trimmed };
}

/**
 * 套用預設規則除噪器（零成本、保留原區塊文字不改寫）：
 * - 裝飾分隔線 → role: 'noise', skipped: true
 * - 清理後無可朗讀文字的純長網址或純符號區塊 → role: 'noise', skipped: true
 */
export function applyRuleCleaner(blocks: TextBlock[]): TextBlock[] {
  return blocks
    .filter((b) => b.text.trim().length > 0)
    .map((block, index) => {
      const trimmed = block.text.trim();
      const isNoise =
        block.role === 'noise' ||
        isDecorativeSeparator(trimmed) ||
        cleanTextForSpeech(trimmed).length === 0;

      const role: BlockRole = isNoise ? 'noise' : block.role;
      const ruleRole: BlockRole = isNoise ? 'noise' : block.ruleRole;

      return {
        ...block,
        id: block.id || `b-${String(index + 1).padStart(3, '0')}`,
        order: index,
        role,
        ruleRole,
        skipped: role === 'noise' ? true : block.skipped,
      };
    });
}
