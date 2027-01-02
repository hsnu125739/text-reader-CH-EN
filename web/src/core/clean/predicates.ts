/**
 * Clean 階段內部小模組：文件層行級謂詞（主流程階段契約設計 §4.3／§五，M3）。
 * 原 core/cleaner.ts 本地實作逐字搬移（規則行為／regex／門檻零改變）；
 * cleaner.ts 已刪除（36 export 內部化，DoD ≤3 見 core/clean/index 門面）。
 * 合法消費者僅：Clean 步驟（rule-registry）、Extract 內部預清理
 * （parsers/*，含 pdf 複合階段內部）、Finalize 句切（sentences 的
 * isDecorativeSeparator）、Enrich（core/ai-decisions 的目錄/章節判定）。
 * app／components／hooks／adapters 禁止直 import（eslint 強制），
 * 一律經 Clean 階段入口。聖經知識住 domain/bible、朗讀清理住
 * core/speech/speech-text，不再經此轉手。
 */
import type { BlockRole } from '@reader/shared';

/** 純裝飾分隔線（= - * _ ~ ─ ━ • · 等符號組成） */
const DECORATIVE_LINE_RE = /^[\s=\-*_~─━•·—–＝－＊＿～・]{3,}$/;

/** 目錄導引線接頁碼（如 14.6 Databases . . . . . . 141、第一章 …… 12、第一節 …… 一四） */
const TOC_LEADER_RE =
  /(?:(?:\.[ \t]*){4,}|[…·•・]{2,})[ \t]*(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

/** 無點線目錄條目：文字（無結尾標點）+ 保留的寬空白 \t + 中／阿頁碼 */
const TOC_TAB_ENTRY_RE =
  /^[^\t]*[^\s\t。！？!?；;，,、：:]\t(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

/** 合法樂理和弦延伸數字（6/7/9/11/13/6/9），排除紙張 A4/B5、功能鍵 F1/F2、維生素 B12/D3、G20 */
const CHORD_EXT_NUM = '(?:6\\/9|6|7|9|11|13)';
const CHORD_ALT = '(?:[#b♯♭](?:5|9|11|13))?';
const CHORD_MODIFIER =
  `(?:(?:m|maj|min|dim|aug)(?:${CHORD_EXT_NUM})?${CHORD_ALT}` +
  `|M${CHORD_EXT_NUM}${CHORD_ALT}` +
  `|sus(?:2|4)?` +
  `|add(?:2|4|6|9|11|13)` +
  `|${CHORD_EXT_NUM}${CHORD_ALT})`;
const CHORD_ROOT = '[A-G](?:#|b|♯|♭)?';
const CHORD_SLASH = '\\/[A-G](?:#|b|♯|♭)?';

/** 單一標準和弦記號（G、Em、G7、D/F#、Cmaj7、Dsus4、Cadd9 等，限定合法樂理延伸數字） */
export const CHORD_TOKEN_RE = new RegExp(
  `^${CHORD_ROOT}(?:${CHORD_MODIFIER})?(?:${CHORD_SLASH})?$`,
);

/** 無歧義修飾和弦（含升降記號、合法品質詞、合法樂理延伸數字或轉位斜線低音；不含純單字母三和弦） */
export const MODIFIED_CHORD_RE = new RegExp(
  `^(?:[A-G][#b♯♭](?:${CHORD_MODIFIER})?(?:${CHORD_SLASH})?` +
  `|[A-G]${CHORD_MODIFIER}(?:${CHORD_SLASH})?` +
  `|[A-G]${CHORD_SLASH})$`,
);

/** 調號／拍號行（例如 G 大調 3/4、1=G 4/4、Key: C） */
const KEY_SIG_RE =
  /^(?:[A-G][#b♯♭]?\s*[大小][調调](?:\s+\d+\/\d+)?|1\s*=\s*[A-G][#b♯♭]?(?:\s+\d+\/\d+)?|(?:Key|調號|调号)\s*[:：]\s*[A-G][#b♯♭]?\s*(?:maj|min|m)?(?:\s+\d+\/\d+)?)$/i;

/** 簡譜／節奏記號行（僅含 0-7、小節線與延音/附點等符號） */
const JIANPU_CHARS_RE = /^[\s0-7|｜\-–—._/()（）•·~]+$/;

/** CJK 字元或常見全形中文標點 */
const CJK_OR_PUNCT_CLASS =
  '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF，。！？；：、（）「」『』《》【】—…]';
const CJK_GAP_RE = new RegExp(`(${CJK_OR_PUNCT_CLASS})[ \\t\\u3000]+(${CJK_OR_PUNCT_CLASS})`, 'g');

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

/** 簡易 Markdown 標題前綴（# / ## / ###） */
const MD_HEADING_PREFIX_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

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
  /^(?:圖|图|表|附圖|附图|附表|Figure|Fig\.?|Table)\s*[一二三四五六七八九十\d]+(?:[.-]\d+)?(?:\s*[:：.\s]\s*\S|\s*$)/i;

/** 歌譜作者與中繼資訊行（詞：…、曲：…、調：… 等） */
const SHEET_MUSIC_META_RE = /^(?:詞|曲|詞曲|作詞|作曲|編曲|譯詞|原曲|調)\s*[:：]/;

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

/**
 * F1 歌譜第一層：記譜行密度偵測（2027-01-02 使用者同意範圍）。
 * 記譜字元集（不含空白，避免對齊空白撐高比例誤殺歌詞）：小節線／延音線／連字號／附點／冒號／斜線。
 */
const NOTATION_CHARS = new Set([
  '︱', '｜', '—', '–', '-', '·', '．', ':', '：', '|', '/', '\\',
]);
const HAN_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const HAN_PAIR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{2,}/;

/**
 * 單行是否為記譜行：非空白字元中記譜符佔比 ≥60%、至少 2 個記譜符且無連續 2+ 漢字
 * （連續漢字視為歌詞，且排在 collapse-cjk-spaces 與 meta-role 之後，避免誤殺歌詞與中繼資訊）。
 */
export function isNotationDensityLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HAN_PAIR_RE.test(trimmed)) return false;
  let nonSpace = 0;
  let notationNonSpace = 0;
  for (const ch of trimmed) {
    if (/\s/.test(ch)) continue;
    nonSpace++;
    if (NOTATION_CHARS.has(ch)) notationNonSpace++;
  }
  if (nonSpace === 0 || notationNonSpace < 2) return false;
  return notationNonSpace / nonSpace >= 0.6;
}

/**
 * 區塊是否為記譜區塊：所有非空行皆為記譜行才成立（多行混合歌詞區塊
 * 不整段略過，保全歌詞能力）。呼叫端標 skip、保留區塊不刪除。
 */
export function isNotationDensityBlock(text: string): boolean {
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  return lines.length > 0 && lines.every(isNotationDensityLine);
}

/**
 * F1 歌譜第二層：疊字詞保護表（約百詞）。同字相鄰連續出現時，
 * 若構成下列疊字詞（如媽媽／看看／謝謝／漸漸）視為正常詞彙不摺疊；
 * 不在表內者視為逐音符重字，摺疊為一字。
 */
const REDUPLICATED_WORDS: readonly string[] = [
  // 親屬／人物
  '媽媽', '爸爸', '哥哥', '姐姐', '弟弟', '妹妹', '爺爺', '奶奶',
  '寶寶', '娃娃', '人人', '兒兒', '女女', '男男', '老老', '少少',
  '祖祖', '孫孫', '子子', '代代', '世世',
  // 時間／頻率
  '天天', '年年', '日日', '夜夜', '時時', '刻刻', '分分', '秒秒',
  '歲歲', '朝朝', '暮暮', '常常', '往往', '每每', '剛剛', '遲遲',
  '早早', '晚晚', '久久',
  // 副詞／形容
  '漸漸', '慢慢', '快快', '輕輕', '重重', '深深', '淺淺', '高高',
  '低低', '大大', '小小', '多多', '好好', '真真', '滿滿',
  '空空', '靜靜', '徐徐', '緩緩', '急急', '忙忙', '匆匆',
  '慌慌', '整整', '齊齊', '乾乾', '淨淨', '舒舒', '歡歡', '喜喜',
  '悲悲', '愁愁', '憂憂', '驚驚', '怕怕', '迷迷', '糊糊', '辛辛',
  '苦苦', '勤勤', '懇懇', '認認', '仔仔', '細細', '詳詳', '謹謹',
  '慎慎', '爽爽', '痛痛', '淋淋', '漓漓', '徹徹', '底底', '完完',
  '全全', '透透', '濕濕', '黏黏', '稠稠', '稀稀', '疏疏', '密密',
  '鬆鬆', '緊緊', '牢牢', '穩穩', '當當', '妥妥', '貼貼', '切切',
  '實實', '在在', '處處', '事事', '種種', '樣樣', '各各', '雙雙',
  '對對', '恰恰', '偏偏', '僅僅', '單單', '獨獨', '暗暗', '明明',
  '清清', '楚楚', '白白', '紅紅', '黃黃', '綠綠', '藍藍', '黑黑',
  '圓圓', '方方', '長長', '短短', '寬寬', '窄窄', '厚厚', '薄薄',
  '硬硬', '軟軟', '冷冷', '熱熱', '暖暖', '涼涼', '香香', '甜甜',
  '淡淡', '濃濃', '強強', '弱弱', '遠遠', '近近', '堂堂', '巍巍',
  '浩浩', '蕩蕩', '滔滔', '滾滾', '潺潺', '涓涓', '熊熊', '烈烈',
  '昭昭', '朗朗', '蒼蒼', '茫茫', '渺渺', '悠悠', '遙遙', '迢迢',
  '沉沉', '昏昏', '默默', '悄悄', '偷偷', '青青', '芳芳',
  // 動詞疊用
  '看看', '聽聽', '說說', '笑笑', '哭哭', '想想', '念念', '等等',
  '謝謝', '拜拜', '親親', '抱抱', '摸摸', '拍拍', '搖搖', '擺擺',
  '試試', '問問', '讀讀', '寫寫', '畫畫', '唱唱', '跳跳', '跑跑',
  '走走', '站站', '坐坐', '躺躺', '睡睡', '醒醒', '吃吃', '喝喝',
  '玩玩', '鬧鬧', '吵吵', '打打', '推推', '拉拉', '晃晃', '轉轉',
  '爬爬', '飛飛', '游游', '浮浮', '升升', '降降', '起起', '落落',
  '開開', '關關', '閉閉', '合合', '離離', '聚聚', '散散',
  '來來', '回回', '進進', '出出', '上上', '下下', '左左', '右右',
  '前前', '後後', '裏裏', '里里', '外外', '內內', '頭頭', '尾尾',
  // 名詞／量詞疊用
  '星星', '點點', '滴滴', '片片', '朵朵', '顆顆', '粒粒', '條條',
  '層層', '步步', '聲聲', '句句', '字字', '頁頁', '本本', '張張',
  '件件', '花花', '草草', '樹樹', '林林', '山山', '水水', '河河',
  '湖湖', '海海', '江江', '溪溪', '泉泉', '雲雲', '霧霧', '風風',
  '雨雨', '雪雪', '霜霜', '露露', '冰冰', '火火', '光光', '影影',
  '音音', '心心', '眼眼', '耳耳', '手手', '腳腳', '臉臉', '髮髮',
  '掌掌', '指指', '拳拳', '膝膝',
  // 詩歌／聖經／日常高頻疊字（已裁決 #4 補充）
  '永永', '生生', '平平', '安安', '樂樂', '家家', '戶戶', '千千',
  '萬萬', '一一', '陣陣', '綿綿', '漫漫', '閃閃', '微微', '啦啦',
];
const REDUPLICATED_CHARS = new Set(REDUPLICATED_WORDS.map((w) => w[0]));

/**
 * F1 歌譜第二層：重字摺疊。同漢字同行相鄰連續 ≥2 且不在疊字詞
 * 保護表內者摺疊為一字；保護表內字 2 連保留、≥3 連（逐音符重複）
 * 摺疊至 2 字（已裁決 #4）。
 */
export function collapseRepeatedCjkChars(text: string): string {
  return text.replace(
    /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\1+/g,
    (run, ch: string) => {
      if (!REDUPLICATED_CHARS.has(ch)) return ch;
      return run.length > 2 ? ch + ch : run;
    }
  );
}

/**
 * F1 第三層（全類別）：重複標點摺疊＋全半形統一。
 * 連續同類標點（全／半形混排視為同類）摺疊為一字；含漢字的區塊
 * 統一為全形（,,→，、｡｡→。、??→？），純英文區塊摺疊為半形
 * （??→?），不改變英文排版。單一標點不動（英文逗號等原樣保留）。
 * 省略號特例：… 連續 → ……（中文標準形）；...（3+ 半形點）保留
 * 英文省略號；。。 → 。。破折號／括號／引號不在處理範圍。
 */
const PUNCT_RUN_RE =
  /[，,]{2,}|[。．.｡]{2,}|[、､]{2,}|[；;]{2,}|[：:]{2,}|[！!]{2,}|[？?]{2,}|…{2,}/g;
const PUNCT_CANONICAL: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^[，,]+$/, '，', ','],
  [/^[。．.｡]+$/, '。', '.'],
  [/^[、､]+$/, '、', '、'],
  [/^[；;]+$/, '；', ';'],
  [/^[：:]+$/, '：', ':'],
  [/^[！!]+$/, '！', '!'],
  [/^[？?]+$/, '？', '?'],
];

export function collapseRepeatedPunctuation(text: string): string {
  if (!PUNCT_RUN_RE.test(text)) return text;
  PUNCT_RUN_RE.lastIndex = 0;
  const hasHan = HAN_CHAR_RE.test(text);
  return text.replace(PUNCT_RUN_RE, (run) => {
    if (/^…+$/.test(run)) return '……';
    if (/^\.{3,}$/.test(run)) return '...';
    for (const [re, full, half] of PUNCT_CANONICAL) {
      if (re.test(run)) return hasHan ? full : half;
    }
    return run;
  });
}

/**
 * F4 空標題判定：標題文字不含任何字母／數字／PUA 字形（僅標點、
 * 符號、空白或零寬佔位字元如 U+200B——trim 不移除零寬字元，故
 * 此類佔位標題能穿過空文字過濾存活）。PUA 保留：可能是待對映的
 * 真實字形（F3），不視為空。
 */
export function isEmptyHeadingText(text: string): boolean {
  return !/[\p{L}\p{N}\uE000-\uF8FF]/u.test(text);
}

/** 連續遞增單字母序列（如 A B、A B C、A B C D、C D E），排除於純三和弦脈絡之外 */
function isAlphabeticalLetterSequence(tokens: readonly string[]): boolean {
  if (tokens.length < 2) return false;
  for (const t of tokens) {
    if (!/^[A-G]$/.test(t)) return false;
  }
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i].charCodeAt(0) !== tokens[i - 1].charCodeAt(0) + 1) return false;
  }
  return true;
}

/**
 * 剖析純和弦行候選（common 兩層和弦規則共用）：
 * 非空且所有空白分隔 token 皆符合收緊後的 CHORD_TOKEN_RE 才回傳統計，否則 null。
 */
export function parseChordLineTokens(text: string): {
  tokenCount: number;
  modifiedCount: number;
  isAlphaSeq: boolean;
  firstToken: string;
} | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => CHORD_TOKEN_RE.test(t))) return null;
  const modifiedCount = tokens.filter((t) => MODIFIED_CHORD_RE.test(t)).length;
  return {
    tokenCount: tokens.length,
    modifiedCount,
    isAlphaSeq: modifiedCount === 0 && isAlphabeticalLetterSequence(tokens),
    firstToken: tokens[0],
  };
}

/** 調號／拍號行判定（供 common.chord-noise Tier 2 脈絡證據使用，不自行標 noise） */
export function isKeySignatureLine(text: string): boolean {
  const trimmed = text.trim();
  return Boolean(trimmed) && KEY_SIG_RE.test(trimmed);
}

const LETTER_RE = /\p{Letter}/u;
/** 正當常見語言書寫系統白名單（絕不判為編碼亂碼） */
const WHITELIST_LETTER_RE =
  /[\p{Script=Han}\p{Script=Bopomofo}\p{Script=Latin}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** 主要非白名單書寫系統分組（同語系跨區段視為同一套 script，不誤殺單語原文） */
const RARE_SCRIPT_GROUPS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Arabic', /\p{Script=Arabic}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
  ['Thai', /\p{Script=Thai}/u],
  ['Tibetan', /\p{Script=Tibetan}/u],
  ['Georgian', /\p{Script=Georgian}/u],
  ['Armenian', /\p{Script=Armenian}/u],
  ['Ethiopic', /\p{Script=Ethiopic}/u],
  ['Myanmar', /\p{Script=Myanmar}/u],
  ['Khmer', /\p{Script=Khmer}/u],
  ['Bengali', /\p{Script=Bengali}/u],
  ['Tamil', /\p{Script=Tamil}/u],
  ['Telugu', /\p{Script=Telugu}/u],
  ['Kannada', /\p{Script=Kannada}/u],
  ['Malayalam', /\p{Script=Malayalam}/u],
  ['Gujarati', /\p{Script=Gujarati}/u],
  ['Gurmukhi', /\p{Script=Gurmukhi}/u],
  ['Sinhala', /\p{Script=Sinhala}/u],
  ['Lao', /\p{Script=Lao}/u],
  ['Syriac', /\p{Script=Syriac}/u],
  ['Coptic', /\p{Script=Coptic}/u],
  ['Cherokee', /\p{Script=Cherokee}/u],
  ['Runic', /\p{Script=Runic}/u],
  ['Mongolian', /\p{Script=Mongolian}/u],
  ['Canadian_Aboriginal', /\p{Script=Canadian_Aboriginal}/u],
];

function classifyRareScript(ch: string, cp: number): string {
  for (const [name, re] of RARE_SCRIPT_GROUPS) {
    if (re.test(ch)) return name;
  }
  return `block:${cp >> 8}`;
}

function isBadControlCodePoint(cp: number): boolean {
  return (
    (cp >= 0x00 && cp <= 0x08) ||
    cp === 0x0b ||
    cp === 0x0c ||
    (cp >= 0x0e && cp <= 0x1f) ||
    (cp >= 0x7f && cp <= 0x9f)
  );
}

/**
 * F 類 P2：裝飾字體 ToUnicode 異常亂碼偵測（高精準、低誤殺）。
 * 只攔三類明確異常訊號：
 *   1. U+FFFD 替換字元（>=2 且佔比 >=20%，或 <=3 字短塊含 >=1 個）
 *   2. C0/C1 非空白控制字元（同上門檻）
 *   3. 多套不相關罕見 script 混雜（>=2 套非白名單 script 且罕見字元佔比 >=30%）
 * 明文保留 PUA（走既有 PUA 造字對映流程）與白名單語言（漢/注音/拉丁含重音/
 * 希臘/希伯來/假名/諺文）及單一純外語（如純俄文／純阿拉伯文）。
 */
export function isGarbledScriptText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  let totalNonWs = 0;
  let fffdCount = 0;
  let controlCount = 0;
  let rareLetterCount = 0;
  const rareScripts = new Set<string>();

  for (const ch of trimmed) {
    if (/\s/.test(ch)) continue;
    totalNonWs++;
    const cp = ch.codePointAt(0)!;
    // PUA 交既有造字流程，不判編碼亂碼
    if (cp >= 0xe000 && cp <= 0xf8ff) continue;
    if (cp === 0xfffd) {
      fffdCount++;
      continue;
    }
    if (isBadControlCodePoint(cp)) {
      controlCount++;
      continue;
    }
    if (LETTER_RE.test(ch) && !WHITELIST_LETTER_RE.test(ch)) {
      rareLetterCount++;
      rareScripts.add(classifyRareScript(ch, cp));
    }
  }

  if (totalNonWs === 0) return false;
  const brokenCount = fffdCount + controlCount;
  if ((brokenCount >= 2 && brokenCount / totalNonWs >= 0.2) || (brokenCount >= 1 && totalNonWs <= 3)) {
    return true;
  }
  if (rareScripts.size >= 2 && rareLetterCount / totalNonWs >= 0.3) {
    return true;
  }
  if (brokenCount >= 1 && rareLetterCount >= 1 && (brokenCount + rareLetterCount) / totalNonWs >= 0.4) {
    return true;
  }
  return false;
}
