/**
 * 歌譜強特徵硬閘門（2027-01-02 量測後定案）。
 *
 * 背景：類別原 100% 交 AI，Google 文件（零記譜證據、7 個聖經節號）
 * 曾被誤判 sheet_music；真歌譜則有 64 個 U+FE31 小節線、記譜行與
 * 歌詞交錯 28 次——特徵是「有 vs 全無」等級，確定性證據不該交給
 * 機率模型。本模組在分類樣本窗（前 1500 字，與分類服務樣本一致）
 * 內量測證據，分類服務據此：
 *   - 強證據成立 → 直接 sheet_music，不問 AI（省額度）；
 *   - 證據全零且無副歌標記 → 否決 AI 的 sheet_music（降級 prose）；
 *   - 中間模糊帶（有弱證據）→ 交 AI 判定，純歌詞檔不誤殺。
 *
 * 碼點分離是關鍵：程式 `||`、Markdown 表格、數學範數全是 ASCII
 * `|`（U+007C），永遠不進字元計數——合成量測程式論文 93 個/頁、
 * 數學 112 個/頁，混入後計數與密度都救不了。ASCII 簡譜改看行
 * 脈絡（行內 token 幾乎全為數字／和弦／小節線，排除 `||` 雙寫
 * 與 Markdown 分隔線）。全形 `｜`（U+FF5C）另作中文分隔符用途，
 * 須計數＋密度＋同行多個三條件，避免頁眉逐頁累積誤判。
 */

export interface SheetMusicEvidence {
  /** 樣本窗字元數（前 1500 字） */
  sampleChars: number;
  /** U+FE31 ︱ 計數（五線譜詩歌文字層小節線） */
  fe31Count: number;
  /** U+FF5C ｜ 計數 */
  ff5cCount: number;
  /** FF5C 密度（次／千字） */
  ff5cPerThousand: number;
  /** 是否有同一行含 ≥2 個 FF5C（排除頁眉式一行一個） */
  ff5cMultiInLine: boolean;
  /** 記譜密度行數（記譜符佔比 ≥60%、無連續漢字，排除頁碼行） */
  notationLines: number;
  /** 記譜行與歌詞行交錯次數 */
  notationLyricAlternations: number;
  /** ASCII 行脈絡行數（簡譜／和弦／tab 行，見 isAsciiNotationLine） */
  asciiNotationLines: number;
  /** 和弦行數（全 token 為和弦且含修飾和弦，排除 DNA 序列等單字母列） */
  chordLines: number;
  /** 調號出現（繁簡「調/调」皆認） */
  hasKeySignature: boolean;
  /** 拍號出現（3/4、4/4 等，須與調號同窗才計入強判定） */
  hasTimeSignature: boolean;
  /** 分段標記（副／副歌／Chorus 等） */
  hasSectionMarker: boolean;
  /** 強判定成立的理由（空陣列＝未成立） */
  strongReasons: string[];
  /** 任一弱證據（否決條件的反面） */
  hasAnyEvidence: boolean;
}

const SAMPLE_WINDOW = 1500;
const CHORD_TOKEN_RE =
  /^[A-G](?:#|b|♯|♭)?(?:m|maj|min|dim|aug|sus|add)?\d*(?:\/[A-G](?:#|b|♯|♭)?)?$/;
/** 修飾和弦（Em、Bm、G7、D/F#）：純單字母列（DNA G A C T、成績列）不算 */
const MODIFIED_CHORD_RE = /^(?:[A-G](?:#|b|♯|♭)|[A-G](?:m|maj|min|dim|aug|sus|add)\d*|[A-G]\d+|[A-G]\/[A-G])/;
const KEY_SIG_RE =
  /(?:[A-G][#b♯♭]?\s*[大小][調调]|1\s*=\s*[A-G][#b♯♭]?|(?:Key|調號|调号)\s*[:：]\s*[A-G])/i;
const TIME_SIG_RE = /(?:^|\s)(?:2\/2|2\/4|3\/4|4\/4|3\/8|6\/8|9\/8|12\/8)(?:\s|$)/;
const SECTION_MARKER_RE = /副歌|副\s*[一二三四五六七八九十1-9]|（副）|\(副\)|\b(?:Chorus|Verse|Bridge)\b/i;
const NOTATION_CHARS = new Set(['︱', '｜', '—', '–', '-', '·', '．', ':', '：', '|', '/', '\\']);
const HAN_PAIR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{2,}/;
const PAGE_NUMBER_LINE_RE = /^[-–—]?\s*\d{1,4}\s*[-–—]?$/;
const MD_SEPARATOR_RE = /^[|\s:-]+$/;
const TAB_LINE_RE = /^[eBGDAE]\|[-0-9|]+$/;

function countChar(text: string, ch: string): number {
  let n = 0;
  for (const c of text) if (c === ch) n++;
  return n;
}

function isNotationDensityLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || PAGE_NUMBER_LINE_RE.test(trimmed) || MD_SEPARATOR_RE.test(trimmed)) {
    return false;
  }
  if (HAN_PAIR_RE.test(trimmed)) return false;
  let nonSpace = 0;
  let notation = 0;
  for (const ch of trimmed) {
    if (/\s/.test(ch)) continue;
    nonSpace++;
    if (NOTATION_CHARS.has(ch)) notation++;
  }
  return nonSpace > 0 && notation >= 2 && notation / nonSpace >= 0.6;
}

function isChordLine(line: string): boolean {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return false;
  if (!tokens.every((t) => CHORD_TOKEN_RE.test(t))) return false;
  // 至少兩個修飾和弦：DNA 序列（G A C T…）與單字母列在此排除
  return tokens.filter((t) => MODIFIED_CHORD_RE.test(t)).length >= 2;
}

/**
 * ASCII 小節線行脈絡：≥2 個孤立單 `|`、無 `||` 雙寫、非 Markdown
 * 分隔線，且 token 幾乎全為簡譜數字／和弦／小節線。程式行含識別字、
 * 關鍵字與括號，數學行含運算符，皆在此排除。
 */
function isAsciiNotationLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.includes('||') || MD_SEPARATOR_RE.test(trimmed)) return false;
  if (TAB_LINE_RE.test(trimmed.replace(/\s+/g, ''))) return true;
  const barCount = countChar(trimmed, '|');
  if (barCount < 2) return false;
  const tokens = trimmed.replace(/\|/g, ' | ').split(/\s+/).filter(Boolean);
  const digitTokens = tokens.filter((t) => /^[0-7.\-–—~()]+$/.test(t)).length;
  const chordTokens = tokens.filter((t) => CHORD_TOKEN_RE.test(t)).length;
  const modifiedChords = tokens.filter((t) => MODIFIED_CHORD_RE.test(t)).length;
  if (digitTokens >= 3 && (digitTokens + barCount) / tokens.length >= 0.7) return true;
  return (
    chordTokens >= 2 &&
    modifiedChords >= 1 &&
    (chordTokens + barCount) / tokens.length >= 0.7
  );
}

export function analyzeSheetMusicEvidence(sampleText: string): SheetMusicEvidence {
  const sample = sampleText.slice(0, SAMPLE_WINDOW);
  const lines = sample.split('\n').filter((l) => l.trim().length > 0);

  const fe31Count = countChar(sample, '︱');
  const ff5cCount = countChar(sample, '｜');
  const ff5cPerThousand = sample.length > 0 ? (ff5cCount / sample.length) * 1000 : 0;
  const ff5cMultiInLine = lines.some((l) => countChar(l, '｜') >= 2);

  let notationLines = 0;
  let alternations = 0;
  let prevKind: 'notation' | 'lyric' | null = null;
  for (const line of lines) {
    const kind = isNotationDensityLine(line)
      ? 'notation'
      : HAN_PAIR_RE.test(line)
        ? 'lyric'
        : null;
    if (!kind) continue;
    if (kind === 'notation') notationLines++;
    if (prevKind && prevKind !== kind) alternations++;
    prevKind = kind;
  }

  const asciiNotationLines = lines.filter(isAsciiNotationLine).length;
  const chordLines = lines.filter(isChordLine).length;
  const hasKeySignature = KEY_SIG_RE.test(sample);
  const hasTimeSignature = TIME_SIG_RE.test(sample);
  const hasSectionMarker = SECTION_MARKER_RE.test(sample);

  const strongReasons: string[] = [];
  if (fe31Count >= 4) strongReasons.push(`小節線 U+FE31 ×${fe31Count}`);
  if (ff5cCount >= 6 && ff5cPerThousand >= 3 && ff5cMultiInLine) {
    strongReasons.push(`全形小節線 U+FF5C ×${ff5cCount}（${ff5cPerThousand.toFixed(1)}/千字）`);
  }
  if (notationLines >= 4 && alternations >= 4) {
    strongReasons.push(`記譜行 ${notationLines} 行與歌詞交錯 ${alternations} 次`);
  }
  if (asciiNotationLines >= 2) {
    strongReasons.push(`ASCII 簡譜／和弦／tab 行 ${asciiNotationLines} 行`);
  }
  if (chordLines >= 2 || (chordLines >= 1 && (hasKeySignature || hasTimeSignature))) {
    strongReasons.push(`和弦行 ${chordLines} 行`);
  }
  if (hasKeySignature && hasTimeSignature && hasSectionMarker) {
    strongReasons.push('調號＋拍號＋分段標記齊備');
  }

  const hasAnyEvidence =
    strongReasons.length > 0 ||
    fe31Count > 0 ||
    ff5cCount > 0 ||
    notationLines > 0 ||
    asciiNotationLines > 0 ||
    chordLines > 0 ||
    hasKeySignature ||
    hasSectionMarker;

  return {
    sampleChars: sample.length,
    fe31Count,
    ff5cCount,
    ff5cPerThousand,
    ff5cMultiInLine,
    notationLines,
    notationLyricAlternations: alternations,
    asciiNotationLines,
    chordLines,
    hasKeySignature,
    hasTimeSignature,
    hasSectionMarker,
    strongReasons,
    hasAnyEvidence,
  };
}

/** 強證據成立：直接判 sheet_music，不問 AI */
export function isStrongSheetMusic(evidence: SheetMusicEvidence): boolean {
  return evidence.strongReasons.length > 0;
}

/** 證據全零：AI 不得判 sheet_music（純歌詞檔有副歌標記，不在此列） */
export function vetoesSheetMusic(evidence: SheetMusicEvidence): boolean {
  return !evidence.hasAnyEvidence;
}
