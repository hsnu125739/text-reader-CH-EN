import type { BlockRole } from '@reader/shared';

/** 純裝飾分隔線（= - * _ ~ ─ ━ • · 等符號組成） */
const DECORATIVE_LINE_RE = /^[\s=\-*_~─━•·—–＝－＊＿～・]{3,}$/;

/** 目錄導引線接頁碼（如 14.6 Databases . . . . . . 141、第一章 …… 12、第一節 …… 一四） */
const TOC_LEADER_RE =
  /(?:(?:\.[ \t]*){4,}|[…·•・]{2,})[ \t]*(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

/** 無點線目錄條目：文字（無結尾標點）+ 保留的寬空白 \t + 中／阿頁碼 */
const TOC_TAB_ENTRY_RE =
  /^[^\t]*[^\s\t。！？!?；;，,、：:]\t(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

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
export const BARE_URL_RE = /https?:\/\/[^\s<>()[\]{}"'「」『』，。！？；：、]+/gi;

/** 句中註腳標記：[1]、[12]、[註1]、[注 2] */
export const FOOTNOTE_RE = /\[\s*(?:[註注]\s*)?\d+\s*\]/g;

/** 常見中文與英文章節標題樣式 */
export const CHAPTER_HEADING_RE =
  /^(?:第.{1,5}[部篇卷章節节回]|Chapter\s+\d+|Part\s+\d+|[一二三四五六七八九十百]+[、.]|\d+(?:\.\d+)*\s+\S)/i;

/**
 * 判斷是否為純裝飾分隔線（例如 `---`、`===`、`────`）。
 */
export function isDecorativeSeparator(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return DECORATIVE_LINE_RE.test(trimmed);
}

/** 獨立目錄標題行（支援繁簡中文與英文） */
const TOC_HEADING_RE = /^(?:目\s*[錄录]|table\s+of\s+contents|contents)$/i;

/** 網頁列印殘留導覽列詞彙 */
const NAV_TOKEN_SET = new Set([
  '上一篇',
  '下一篇',
  '上一章',
  '下一章',
  '上一節',
  '上一节',
  '下一節',
  '下一节',
  '上一頁',
  '上一页',
  '下一頁',
  '下一页',
  '回目錄',
  '回目录',
  '返回目錄',
  '返回目录',
  '回首頁',
  '回首页',
  'prev',
  'previous',
  'next',
  'home',
  'contents',
]);
const NAV_SPLIT_RE = /[\s|｜/／·•・>＞<＜\-–—]+/;

/**
 * 判斷是否為目錄點狀／刪節號導引線接頁碼行。
 */
export function isTocLeaderLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (TOC_LEADER_RE.test(trimmed)) return true;
  if (!TOC_TAB_ENTRY_RE.test(trimmed)) return false;
  // 前綴須含文字／CJK 字元，避免將圖表座標軸刻度（如 "20\t20"、"10\t10"）誤判為目錄
  const prefix = trimmed.slice(0, trimmed.indexOf('\t'));
  return /[A-Za-z\u3400-\u9FFF\uF900-\uFAFF]/.test(prefix);
}

/**
 * 判斷是否為獨立的目錄標題行（如「目錄」「目录」「Table of Contents」）。
 */
export function isTocHeadingLine(text: string): boolean {
  return TOC_HEADING_RE.test(text.trim());
}

/**
 * 判斷是否為網頁列印轉 PDF 殘留的純導覽列（如「上一篇 回目錄 下一篇」「回目錄 下一篇」）。
 */
export function isNavLinkLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 40) return false;
  const tokens = trimmed
    .split(NAV_SPLIT_RE)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  if (!tokens.every((t) => NAV_TOKEN_SET.has(t))) return false;
  return tokens.some((t) => t !== 'contents');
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
  return withoutFootnotes.replace(/[ \t]+/g, ' ').trim();
}

/** 簡易 Markdown 標題前綴（# / ## / ###） */
const MD_HEADING_PREFIX_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/**
 * 依純文字行內容偵測簡易標題角色與層級（供 txt / paste 與輔助判斷使用）。
 */
export function detectSimpleHeadingRole(text: string): BlockRole {
  return parseSimpleHeading(text).role;
}

/**
 * 解析純文字行的簡易標題角色、層級與淨化文字（若是 `# / ## / ###` 前綴則去除前導 `#` 與空白）。
 */
export function parseSimpleHeading(text: string): {
  role: BlockRole;
  level?: number;
  text: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { role: 'body', text: '' };

  const mdMatch = trimmed.match(MD_HEADING_PREFIX_RE);
  if (mdMatch) {
    return {
      role: 'heading',
      level: mdMatch[1].length,
      text: mdMatch[2].trim(),
    };
  }

  if (trimmed.length <= 60 && !/[。！？!?]$/.test(trimmed)) {
    if (/^(?:第.{1,5}[部篇卷章回]|Chapter\s+\d+|Part\s+\d+)/i.test(trimmed)) {
      return { role: 'numbered', level: 1, text: trimmed };
    }
    if (/^(?:第.{1,5}節|[一二三四五六七八九十百]+[、.])/.test(trimmed)) {
      return { role: 'numbered', level: 2, text: trimmed };
    }
    if (/^\d+(?:\.\d+)+\s+\S/.test(trimmed)) {
      return { role: 'numbered', level: 3, text: trimmed };
    }
  }
  return { role: 'body', text: trimmed };
}

/** 學術論文常見非正文資訊行（DOI / arXiv / 收稿日期 / 通訊作者） */
const ACADEMIC_META_RE =
  /^(?:doi\s*[:：]\s*\S+|arXiv\s*[:：]\s*\S+|(?:Received|Accepted|Revised|Published)\b.{0,80}\b(?:20\d{2}|19\d{2})\b|Corresponding\s+author\s*[:：])/i;

/** 簡報行首孤立項目符號 */
const BULLET_PREFIX_RE = /^[•▪▫▸►➢➤◆◇●○■□]\s+/;

/** 短圖表說明行（圖1：…、表 2.1 …、Figure 3: …、Fig. 1 …、Table 2 …） */
const CAPTION_LINE_RE =
  /^(?:圖|表|附圖|附表|Figure|Fig\.?|Table)\s*[一二三四五六七八九十\d]+(?:[.-]\d+)?(?:\s*[:：.\s]\s*\S|\s*$)/i;

/** 歌譜作者與中繼資訊行（詞：…、曲：…、調：… 等） */
const SHEET_MUSIC_META_RE = /^(?:詞|曲|詞曲|作詞|作曲|編曲|譯詞|原曲|調)\s*[:：]/;

// 聖經領域知識已抽至 domain/bible（S3 單一住所）；此處 re-export 相容舊入口
// （含 pdf.ts 既有 import，不改其一行）。新程式請直接 import '../domain/bible'。
export {
  BIBLE_BOOK_ABBR_PATTERN,
  BIBLE_BOOK_FULL_NAMES,
  BIBLE_VERSE_LINE_RE,
  CH_VERSE_RUN_RE,
  COLON_BIBLE_REF_RE,
  COLON_BOOK_FULL_NAMES,
  FULL_COLON_BIBLE_REF_RE,
  HAS_CITATION_CUE_RE,
  INLINE_DASH_CITATION_RE,
  PAREN_CITATION_RE,
  TRAILING_DASH_CITATION_RE,
  expandBibleReferencesForSpeech,
  formatChVerseRun,
  formatColonBibleRef,
  getBibleUnit,
  hasSpeakableContent,
  isCopyrightLineNoise,
  isPureCitationList,
  isValidChVerseRun,
  isValidColonBibleRef,
  stripBibleCitationsForSpeech,
} from '../domain/bible';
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
 * 判斷是否為短圖表說明行（<= 140 字）。
 */
export function isCaptionLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140) return false;
  return CAPTION_LINE_RE.test(trimmed);
}

/**
 * 判斷是否為歌譜作者／曲調等中繼資訊行。
 */
export function isSheetMusicMetaLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SHEET_MUSIC_META_RE.test(trimmed);
}
