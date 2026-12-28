import type { BlockRole, TextBlock } from '@reader/shared';

/** 純裝飾分隔線（= - * _ ~ ─ ━ • · 等符號組成） */
const DECORATIVE_LINE_RE = /^[\s=\-*_~─━•·—–＝－＊＿～・]{3,}$/;

/** 單一標準和弦記號（G、Em、G7、D/F#、Cmaj7 等） */
const CHORD_TOKEN_RE =
  /^[A-G](?:#|b|♯|♭)?(?:m|maj|min|dim|aug|sus|add)?\d*(?:\/[A-G](?:#|b|♯|♭)?)?$/;

/** 調號／拍號行（例如 G 大調 3/4、1=G 4/4、Key: C） */
const KEY_SIG_RE =
  /^(?:[A-G][#b♯♭]?\s*[大小]調(?:\s+\d+\/\d+)?|1\s*=\s*[A-G][#b♯♭]?(?:\s+\d+\/\d+)?|(?:Key|調號)\s*[:：]\s*[A-G][#b♯♭]?\s*(?:maj|min|m)?(?:\s+\d+\/\d+)?)$/i;

/** 簡譜／節奏記號行（僅含 0-7、小節線與延音/附點等符號） */
const JIANPU_CHARS_RE = /^[\s0-7|｜\-–—._/()（）•·~]+$/;

/** CJK 字元或常見全形中文標點 */
const CJK_OR_PUNCT_CLASS =
  '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF，。！？；：、（）「」『』《》【】—…]';
const CJK_GAP_RE = new RegExp(`(${CJK_OR_PUNCT_CLASS})[ \\t\\u3000]+(${CJK_OR_PUNCT_CLASS})`, 'g');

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
 * 判斷是否為樂譜雜訊（純和弦行、調號／拍號行、簡譜／節奏記號行）。
 * 避免誤殺英文冠詞 `A`：單一 token 為 `'A'` 時回傳 false。
 */
export function isMusicalNotationNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (KEY_SIG_RE.test(trimmed)) return true;

  if (JIANPU_CHARS_RE.test(trimmed)) {
    const markerCount = (trimmed.match(/[0-7|｜]/g) ?? []).length;
    if (markerCount >= 2) return true;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((tok) => CHORD_TOKEN_RE.test(tok))) {
    if (tokens.length === 1 && tokens[0] === 'A') return false;
    return true;
  }

  return false;
}

/**
 * 移除中文字／全形中文標點彼此之間的多餘對齊空白（如「神 渴 望」→「神渴望」），
 * 完整保留英文單字間與中英交界空白。
 */
export function collapseCjkSpaces(text: string): string {
  let prev = text;
  while (true) {
    const next = prev.replace(CJK_GAP_RE, '$1$2');
    if (next === prev) return next;
    prev = next;
  }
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

/** 學術論文常見非正文資訊行（DOI / arXiv / 收稿日期 / 通訊作者） */
const ACADEMIC_META_RE =
  /^(?:doi\s*[:：]\s*\S+|arXiv\s*[:：]\s*\S+|(?:Received|Accepted|Revised|Published)\b.{0,80}\b(?:20\d{2}|19\d{2})\b|Corresponding\s+author\s*[:：])/i;

/** 簡報行首孤立項目符號 */
const BULLET_PREFIX_RE = /^[•▪▫▸►➢➤◆◇●○■□]\s+/;

/** 版權聲明行（© 2026 ... / Copyright ...） */
const COPYRIGHT_LINE_RE = /^(?:©\s*\d{4}|Copyright\b)/i;

/** 聖經 66 卷中文簡稱（長詞優先避免誤切，如撒上/林前/約壹優先於撒/林/約） */
export const BIBLE_BOOK_ABBR_PATTERN =
  '撒上|撒下|王上|王下|代上|代下|林前|林後|帖前|帖後|提前|提後|彼前|彼後|約壹|約貳|約參|創|出|利|民|申|書|士|得|拉|尼|斯|伯|詩|箴|傳|歌|賽|耶|哀|結|但|何|珥|摩|俄|拿|彌|鴻|哈|番|該|亞|瑪|太|可|路|約|徒|羅|加|弗|腓|西|多|門|來|雅|猶|啟';

/** 縮排附經文或讀經行開頭 */
export const BIBLE_VERSE_LINE_RE = new RegExp(
  `^(?:讀經\\s*[:：]|(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*\\d+:\\d+(?:\\s*[上下中])?)`
);

/** 判斷單段是否為純聖經引用出處片段（如「參約七 17～18」「四 34」「12」「18～20」「3～6 節」） */
const CITATION_SEGMENT_RE = new RegExp(
  `^(?:[參見]?\\s*(?:${BIBLE_BOOK_ABBR_PATTERN})?\\s*[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?(?:\\s+[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?)?(?:\\s*[～~\\-－]\\s*(?:[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?(?:\\s+[一二三四五六七八九十百零\\d]+)?))?(?:\\s*[章節上下中])?)$`
);

const TRAILING_DASH_CITATION_RE = /[—─━－]{1,2}\s*([^—─━－。：？！?!]+?)([。：？！?!]?)$/;
const PAREN_CITATION_RE = /[（(]([^（）()]+?)[）)]([，,。；;：:？?！!]?)/g;
const SPEAKABLE_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFFA-Za-z0-9]/;

function isPureCitationList(raw: string): boolean {
  const cleaned = raw.trim().replace(/[，,、；;。：\s]+$/g, '');
  if (!cleaned) return false;
  const parts = cleaned.split(/[，,、；;]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  // 必須至少含一處章節數字，避免誤刪純中文詞彙（如「創」）
  if (!/[一二三四五六七八九十百零\d]/.test(cleaned)) return false;
  return parts.every((part) => CITATION_SEGMENT_RE.test(part));
}

/**
 * 判斷是否為獨立版權聲明行。
 */
export function isCopyrightLineNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return COPYRIGHT_LINE_RE.test(trimmed);
}

/**
 * 檢查去除標點與空白後是否仍有可朗讀文字／英數字。
 */
export function hasSpeakableContent(text: string): boolean {
  return SPEAKABLE_CHAR_RE.test(text);
}

/**
 * 朗讀時省略經文綱目內的「引用經文出處串」（不影響畫面原文）：
 * - 移除句尾破折號引出的純出處串（如「—帖後三 9：」、「─約六 57，賽七 14～15，…」）
 * - 移除括號內的純出處（如「（林後一 9，）」、「（12，）」、「（18～20。）」）
 * - 嚴格保留非出處的破折號正文及縮排附經文行首的經節編號（如「帖前 2:1 …」）
 */
export function stripBibleCitationsForSpeech(text: string): string {
  // 1. 移除括號內純出處，保留未重複的句讀
  let result = text.replace(
    PAREN_CITATION_RE,
    (full, inner: string, afterPunct: string, offset: number, source: string) => {
      if (!isPureCitationList(inner)) return full;
      const prevChar = source.slice(0, offset).trimEnd().slice(-1);
      if (afterPunct) return prevChar === afterPunct ? '' : afterPunct;
      const innerEnd = inner.trim().match(/[，。；：？！]$/)?.[0] ?? '';
      return prevChar === innerEnd ? '' : innerEnd;
    }
  );

  // 2. 移除句尾破折號引出的純出處串（保留句末標點）
  const dashMatch = result.match(TRAILING_DASH_CITATION_RE);
  if (dashMatch && dashMatch.index !== undefined) {
    const candidate = dashMatch[1];
    const trailingPunct = dashMatch[2];
    const hasBookOrRange =
      new RegExp(`(?:${BIBLE_BOOK_ABBR_PATTERN})`).test(candidate) ||
      /[～~\-－節]/.test(candidate);
    if (hasBookOrRange && isPureCitationList(candidate)) {
      result = result.slice(0, dashMatch.index).trimEnd() + trailingPunct;
    }
  }

  return result.replace(/\s{2,}/g, ' ').trim();
}

/**
 * 判斷是否為學術論文常見的出版／引用中繼資訊雜訊。
 */
export function isAcademicMetadataNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return ACADEMIC_META_RE.test(trimmed);
}

/**
 * 移除簡報條列開頭的裝飾性項目符號（避免 TTS 唸出符號名稱）。
 */
export function stripBulletPrefix(text: string): string {
  return text.replace(BULLET_PREFIX_RE, '').trim();
}

/**
 * 套用預設通用規則除噪器（僅 common 規則，不含類別專屬規則）：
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
