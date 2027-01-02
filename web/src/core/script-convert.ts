/**
 * F2 簡轉繁（使用者 2027-01-02 裁決）：用戶以繁中為主、檔案來源可能
 * 簡中；區塊解析後、上角色前以本機 OpenCC 查表轉換。逐字原則
 * （使用者 2027-01-02 定案）：只逐字轉字形、不逐詞翻譯、不改檔案
 * 內容——字元表一對一為底，詞表只保留一對多字的消歧條目
 * （发→發／髮、干→乾／幹／干），其餘詞條丟棄；不轉台灣用詞
 * （「信息」保持「信息」）。原文保留簡體（TextBlock.sourceText）、
 * 呈現／朗讀用繁體（TextBlock.text），不用外部服務、聲線不自動
 * 切換。搜尋繁簡雙關鍵詞由 expandSearchQueryVariants 產生繁／簡
 * 兩形式一起搜（document-search variants）。
 *
 * 字典懶載入：opencc-js（MIT AND Apache-2.0，字典資料源自 OpenCC，
 * Apache-2.0）cn2t 入口為獨立 lazy chunk（vite manualChunks
 * vendor-opencc、workbox 排除 precache、runtime CacheFirst），
 * 僅偵測到簡體文件（或分段續載強制）時才動態載入；繁體文件零成本。
 * 載入失敗（首次離線匯入簡體檔等）降級保留簡體原文並回報
 * degradation，不阻斷匯入（能力 superset）。
 *
 * 偵測字集：高頻簡體專用字與繁體專用字各約 640 字（人工列舉常用字，
 * 經 opencc-js STCharacters／TSCharacters 資料驗證：簡集為 ST 鍵且非
 * TS 鍵、繁集為對應繁體且非 ST 鍵，兩集不交疊）。2027-01-02 本機
 * 量測 7 份真實檔：6 份繁體檔簡體命中 0–1 字、ratio 0.000；155 頁
 * 簡體書簡體命中 20669、繁體命中 65、ratio 0.997——區分度極大，
 * 門檻取保守中段即可。
 */
import type { Degradation } from '../domain/stage';
import { createCachedLoader } from './pdfjs-loader';

/** 高頻簡體專用字（偵測用；見檔頭字集來源說明） */
export const SIMPLIFIED_ONLY_CHARS =
  '这们个为国时来对说过进还现开关门问间图团圆场坏块坚坛坝墙壮声处备复够头夺奋奖妇妈孙学宁宝实审宪宫宽宾寻导寿将尔尘尝尸层届属屡岂岗岛岭岳峡币帅师帐帘帜带帧帮广庆床库应庙庞废异弃张弥弯弹强归当录彻径忆忧怀态总恋恒恼悦悬惊惧惨惩惯愤愿戏户扑执扩扫扬扰抚抛抢护报担拟拢拥拦拧拨择挂挚挠挡挣挤挥捞损捡换捣据掷掸揽搁搂搅摇携摄摆摊撑撵撷撸攒敌敛数斋斩断无旧旷昙昼显晋晒晓晔晕晖暂暧术机杀杂权杠条杨杰极构枢枣枪枫柜栅标栈栋栏树栖样栾档桥桦桧桩梦检楼横樱欢欧歼残殇殴毁毕毙气氢汇汉汤沟没沥沦沧沪泪泞泷泻泼泽洁洒洼浅浆浇浊测济浏浑浓涂涌涛涝涟涡涣润涧涩涨淀渊渍渎渐渔渗温游湾湿溃溅滚滞满滤滥滨滩潇潜澜濑灯灵灾灿炉炖点炼炽烁烂烃乌烛烟烦烧烨烫热焕爱爷牵牺状犹独狰狱猎猪猫献玑玛环玺珑琼瑶瓮电画畅畴疗疟疮疯痈痒痨痪痫痴瘫瘾癞癣癫皱盏盐监盖盗盘睁睐睑瞒矫矿码砖砚确碍碱祯祷祸禄离秃种积称秽税稳穷窃窍窑窜窝窥窦竖竞笃笋笔笺笼筛筝筹签简箦箧箩箪箫篮篱类粪粮粽纠红纤约级纪纬纯纱纲纳纵纷纸纹纺纽纶线练组绅细织终绍绎经绑结绒绕绝统给绚绛络绞绢绣绥继绩绪绫续绮绯绰绳维绵绷绸综绽绿缀缁缂缃缄缅缆缇缈缉缊缋缌缍缎缏缐缑缒缓缔缕编缗缘缙缚缜缝缟缠缡缢缣缤缥缦缧缨缩缪缫缬缭缮缯缰缱缲缳缴网罗罚罢羁羟羡群翘耸耻聂聋职联聪肃肠肤胆胜胧胪胶脉脐脑脚脱脸腊腻腾舆舰舱艰难圣会读贰题长众顾鉴于势劳负临义荣兴见证传养体训话语认识节礼赞诗颂词谱调号叠页释译辑发后记参软视频试运载装设选项单钮链账册员隐历医资输农业贸价产务质领队计划艺乐闻书剧';
/** 高頻繁體專用字（偵測用；與簡集逐字對應生成，見檔頭說明） */
export const TRADITIONAL_ONLY_CHARS =
  '這們個爲國時來對說過進還現開關門問間圖團圓場壞塊堅壇壩牆壯聲處備復夠頭奪奮獎婦媽孫學寧寶實審憲宮寬賓尋導壽將爾塵嘗屍層屆屬屢豈崗島嶺嶽峽幣帥師帳簾幟帶幀幫廣慶牀庫應廟龐廢異棄張彌彎彈強歸當錄徹徑憶憂懷態總戀恆惱悅懸驚懼慘懲慣憤願戲戶撲執擴掃揚擾撫拋搶護報擔擬攏擁攔擰撥擇掛摯撓擋掙擠揮撈損撿換搗據擲撣攬擱摟攪搖攜攝擺攤撐攆擷擼攢敵斂數齋斬斷無舊曠曇晝顯晉曬曉曄暈暉暫曖術機殺雜權槓條楊傑極構樞棗槍楓櫃柵標棧棟欄樹棲樣欒檔橋樺檜樁夢檢樓橫櫻歡歐殲殘殤毆毀畢斃氣氫匯漢湯溝沒瀝淪滄滬淚濘瀧瀉潑澤潔灑窪淺漿澆濁測濟瀏渾濃塗湧濤澇漣渦渙潤澗澀漲澱淵漬瀆漸漁滲溫遊灣溼潰濺滾滯滿濾濫濱灘瀟潛瀾瀨燈靈災燦爐燉點煉熾爍爛烴烏燭煙煩燒燁燙熱煥愛爺牽犧狀猶獨猙獄獵豬貓獻璣瑪環璽瓏瓊瑤甕電畫暢疇療瘧瘡瘋癰癢癆瘓癇癡癱癮癩癬癲皺盞鹽監蓋盜盤睜睞瞼瞞矯礦碼磚硯確礙鹼禎禱禍祿離禿種積稱穢稅穩窮竊竅窯竄窩窺竇豎競篤筍筆箋籠篩箏籌籤簡簀篋籮簞簫籃籬類糞糧糉糾紅纖約級紀緯純紗綱納縱紛紙紋紡紐綸線練組紳細織終紹繹經綁結絨繞絕統給絢絳絡絞絹繡綏繼績緒綾續綺緋綽繩維綿繃綢綜綻綠綴緇緙緗緘緬纜緹緲緝縕繢緦綞緞緶緱縋緩締縷編緡緣縉縛縝縫縞纏縭縊縑繽縹縵縲纓縮繆繅纈繚繕繒繮繾繰繯繳網羅罰罷羈羥羨羣翹聳恥聶聾職聯聰肅腸膚膽勝朧臚膠脈臍腦腳脫臉臘膩騰輿艦艙艱難聖會讀貳題長衆顧鑑於勢勞負臨義榮興見證傳養體訓話語認識節禮贊詩頌詞譜調號疊頁釋譯輯發後記參軟視頻試運載裝設選項單鈕鏈賬冊員隱歷醫資輸農業貿價產務質領隊計劃藝樂聞書劇';

const SIMPLIFIED_SET = new Set(SIMPLIFIED_ONLY_CHARS);
const TRADITIONAL_SET = new Set(TRADITIONAL_ONLY_CHARS);

/** 簡體判定門檻：簡體專用字命中下限與簡／（簡＋繁）比例下限（量測見檔頭） */
export const SIMPLIFIED_MIN_HITS = 5;
export const SIMPLIFIED_MIN_RATIO = 0.65;

export interface SimplifiedDetection {
  isSimplified: boolean;
  simplifiedHits: number;
  traditionalHits: number;
  /** CJK 統一表意文字總數（分母參考，含繁簡共通字） */
  cjkCount: number;
  /** simplifiedHits / (simplifiedHits + traditionalHits)，無命中為 0 */
  ratio: number;
}

/**
 * 以區塊文字簡體專用字元比例判定文件是否簡體。繁體文件偶引簡體
 * 詞句時繁體命中佔絕對多數、ratio 遠低於門檻，不誤判；短簡體
 * 綱目（讀經／貳／圖／標題等）命中數達下限且 ratio 近 1，亦可判。
 */
export function detectSimplifiedChinese(
  texts: Iterable<string>,
): SimplifiedDetection {
  let simplifiedHits = 0;
  let traditionalHits = 0;
  let cjkCount = 0;
  let kanaCount = 0;
  for (const text of texts) {
    for (const ch of text) {
      if (SIMPLIFIED_SET.has(ch)) simplifiedHits++;
      else if (TRADITIONAL_SET.has(ch)) traditionalHits++;
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 0x3400 && cp <= 0x9fff) cjkCount++;
      else if (cp >= 0x3040 && cp <= 0x30ff) kanaCount++;
    }
  }
  const denom = simplifiedHits + traditionalHits;
  const ratio = denom > 0 ? simplifiedHits / denom : 0;
  // 排除日文文章：日文新字體與簡體高度重疊，平／片假名達門檻即判定非簡體中文
  const isJapanese =
    kanaCount >= 5 && kanaCount + cjkCount > 0 && kanaCount / (kanaCount + cjkCount) >= 0.05;
  return {
    isSimplified:
      !isJapanese &&
      simplifiedHits >= SIMPLIFIED_MIN_HITS &&
      ratio >= SIMPLIFIED_MIN_RATIO,
    simplifiedHits,
    traditionalHits,
    cjkCount,
    ratio,
  };
}

export type S2tConvertFn = (text: string) => string;

/** 繁簡雙向逐字轉換器（搜尋雙關鍵詞用） */
export interface ScriptConverters {
  s2t: S2tConvertFn;
  t2s: S2tConvertFn;
}

type DictEntry = readonly [string, string];

/** OpenCC 字典字串（`src dst|src dst|…`）→ 條目清單 */
function parseDict(dict: string): DictEntry[] {
  return dict.split('|').map((entry) => {
    const [src, dst] = entry.split(' ');
    return [src, dst] as const;
  });
}

/**
 * 逐字原則的詞表過濾：只保留「逐字轉換結果異於詞條結果」的消歧
 * 條目（一對多字靠詞彙上下文選字，如 头发→頭髮、干杯→乾杯）；
 * 其餘詞條逐字轉換已等價，丟棄以免逐詞改用詞。2027-01-02 量測：
 * STPhrases 49238 條中保留 9788 條（243 個一對多字）、
 * TSPhrases 477 條中保留 410 條。
 */
export function filterDisambiguationPhrases(
  phrases: readonly DictEntry[],
  charMap: ReadonlyMap<string, string>,
): DictEntry[] {
  const charConvert = (text: string): string =>
    [...text].map((ch) => charMap.get(ch) ?? ch).join('');
  return phrases.filter(([src, dst]) => charConvert(src) !== dst);
}

let loadedConverter: S2tConvertFn | null = null;
let loadedConverters: ScriptConverters | null = null;

/**
 * 懶載入逐字轉換器（簡→繁＋繁→簡雙向，字典同屬 vendor-opencc
 * lazy chunk）。簡→繁鏈：[消歧詞表, STCharacters] → [TWVariantsPhrases
 * （專名異體字保護，identity）, TWVariants（異體字正規化）]；
 * 繁→簡鏈：[消歧詞表, TSCharacters]。成功結果快取共用；失敗清
 * 快取可重試（createCachedLoader 語意，與 pdfjs 載入一致）。
 * 僅簡體文件／搜尋路徑呼叫，繁體文件不觸發下載。
 */
export const loadScriptConverters: () => Promise<ScriptConverters> =
  createCachedLoader(async () => {
    const [core, stCharacters, stPhrases, twVariantsPhrases, twVariants, tsCharacters, tsPhrases] =
      await Promise.all([
        import('opencc-js/core'),
        import('opencc-js/dict/STCharacters'),
        import('opencc-js/dict/STPhrases'),
        import('opencc-js/dict/TWVariantsPhrases'),
        import('opencc-js/dict/TWVariants'),
        import('opencc-js/dict/TSCharacters'),
        import('opencc-js/dict/TSPhrases'),
      ]);
    const build = (
      characters: string,
      phrases: string,
      variantChain?: string[],
    ): S2tConvertFn => {
      const charEntries = parseDict(characters);
      const charMap = new Map(charEntries);
      const disambiguation = filterDisambiguationPhrases(parseDict(phrases), charMap);
      const groups: Array<readonly (string | readonly DictEntry[])[]> = [
        [disambiguation, characters],
      ];
      if (variantChain) groups.push(variantChain);
      const convert = core.ConverterFactory(
        ...(groups as Parameters<typeof core.ConverterFactory>),
      );
      return (text: string) => convert(text);
    };
    const s2t = build(stCharacters.default, stPhrases.default, [
      twVariantsPhrases.default,
      twVariants.default,
    ]);
    const t2s = build(tsCharacters.default, tsPhrases.default);
    loadedConverter = s2t;
    loadedConverters = { s2t, t2s };
    return loadedConverters;
  });

/** 簡→繁逐字轉換器（既有呼叫端相容入口） */
export async function loadS2twConverter(): Promise<S2tConvertFn> {
  return (await loadScriptConverters()).s2t;
}

/** 已載入的簡→繁轉換器（同步入口用；未載入回 null，呼叫端降級保留原文） */
export function loadedS2twConverter(): S2tConvertFn | null {
  return loadedConverter;
}

/** 已載入的雙向轉換器（搜尋同步取用；未載入回 null） */
export function loadedScriptConverters(): ScriptConverters | null {
  return loadedConverters;
}

/**
 * 搜尋查詢繁簡雙關鍵詞：無論使用者搜簡體或繁體，同時產生繁體與
 * 簡體兩形式（去重、原查詢在前）。轉換器未載入時只回原查詢，
 * 呼叫端載入後重搜補齊（降級不阻斷搜尋）。
 */
export function expandSearchQueryVariants(
  query: string,
  converters: ScriptConverters | null,
): string[] {
  const trimmed = query.trim();
  if (!trimmed || !converters) return trimmed ? [trimmed] : [];
  return [...new Set([trimmed, converters.s2t(trimmed), converters.t2s(trimmed)])];
}

/** 可轉換區塊的最小形狀（結構型別，core 不依賴持久化區塊型別） */
export interface ConvertibleBlock {
  text: string;
  sourceText?: string;
}

export interface BlockConversionOutcome<T extends ConvertibleBlock> {
  blocks: T[];
  /** 是否已實際轉換（偵測簡體且字典載入成功；force 時同） */
  converted: boolean;
  detection: SimplifiedDetection;
  degradations: Degradation[];
  /** 轉換成功時的轉換函數（供書名等文件級文字同批轉換）；未轉換缺省 */
  convertText?: S2tConvertFn;
}

function applyConversion<T extends ConvertibleBlock>(
  blocks: readonly T[],
  convert: S2tConvertFn,
): T[] {
  // 目錄條目與章名重複出現，短文字 memo 避免重複查表
  const memo = new Map<string, string>();
  const convertMemo = (text: string): string => {
    const hit = memo.get(text);
    if (hit !== undefined) return hit;
    const out = convert(text);
    if (text.length <= 120) memo.set(text, out);
    return out;
  };
  return blocks.map((block) => {
    // 已轉換區塊（sourceText 已存簡體原文）不重轉，防原文被繁體覆寫
    if (block.sourceText !== undefined) return block;
    const converted = convertMemo(block.text);
    if (converted === block.text) return block;
    return { ...block, text: converted, sourceText: block.text };
  });
}

/**
 * 區塊簡轉繁（解析後、上角色前呼叫）：偵測簡體（或 force，分段續載
 * 沿用首段判定）才懶載入字典逐區塊查表；text 轉繁體、sourceText
 * 保留簡體原文。非簡體文件區塊原樣回傳（同區塊參照，零差異）；
 * 字典載入失敗降級原樣回傳＋degradation，不阻斷匯入。
 */
export async function convertBlocksIfSimplified<T extends ConvertibleBlock>(
  blocks: readonly T[],
  options?: { force?: boolean },
): Promise<BlockConversionOutcome<T>> {
  const detection = detectSimplifiedChinese(blocks.map((b) => b.text));
  if (!options?.force && !detection.isSimplified) {
    return { blocks: [...blocks], converted: false, detection, degradations: [] };
  }
  let convert: S2tConvertFn;
  try {
    convert = await loadS2twConverter();
  } catch (err) {
    console.warn('簡轉繁字典載入失敗，保留簡體原文呈現：', err);
    return {
      blocks: [...blocks],
      converted: false,
      detection,
      degradations: [
        {
          stage: 'extract',
          code: 'S2T_CONVERSION_FAILED',
          message: '偵測到簡體文件，但繁體轉換字典載入失敗，已保留簡體原文呈現。',
        },
      ],
    };
  }
  return {
    blocks: applyConversion(blocks, convert),
    converted: true,
    detection,
    degradations: [],
    convertText: convert,
  };
}

/**
 * 同步版（parsePastedText 同步入口）：字典已載入才轉換；偵測簡體但
 * 字典未載入時降級保留原文＋degradation（生產貼上路徑走 async 入口
 * 會正常載入轉換，同步入口僅供既有同步呼叫端）。
 */
export function convertBlocksIfSimplifiedSync<T extends ConvertibleBlock>(
  blocks: readonly T[],
): BlockConversionOutcome<T> {
  const detection = detectSimplifiedChinese(blocks.map((b) => b.text));
  if (!detection.isSimplified) {
    return { blocks: [...blocks], converted: false, detection, degradations: [] };
  }
  const convert = loadedS2twConverter();
  if (!convert) {
    return {
      blocks: [...blocks],
      converted: false,
      detection,
      degradations: [
        {
          stage: 'extract',
          code: 'S2T_CONVERSION_UNAVAILABLE',
          message: '偵測到簡體文字，但繁體轉換字典尚未載入，已保留簡體原文呈現。',
        },
      ],
    };
  }
  return {
    blocks: applyConversion(blocks, convert),
    converted: true,
    detection,
    degradations: [],
    convertText: convert,
  };
}
