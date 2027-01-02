/**
 * 經實證聽測校準之 WaveNet (cmn-TW-Wavenet-A) 與 Chirp 3: HD (cmn-CN-Chirp3-HD-Aoede)
 * 繁體中文多音字、保護詞、台灣異讀詞與單字語境規則資料表。
 *
 * 原則：
 * - 只收錄經實測確認引擎會唸錯的條目，不盲目替換原本已唸準的高頻詞，保留自然斷詞與韻律。
 * - 依 voiceScope 精準分流：哪個引擎唸錯才修哪個，不干擾另一引擎。
 * - 保護詞層（PROTECT_WORDS）防止跨詞邊界誤匹配與語境 Regex 誤傷。
 */

export type VoiceLexiconScope = 'all' | 'wavenet' | 'chirp3_hd' | 'cmn_cn';

export interface BuiltinLexiconRule {
  readonly id: string;
  readonly match: string;
  readonly action: 'replace' | 'phoneme';
  readonly value: string;
  /** 僅於 action === 'phoneme' 時指定局部套用區間 [start, end)（相對於 match） */
  readonly phonemeSlice?: readonly [number, number];
  readonly voiceScope: VoiceLexiconScope;
  readonly layer: 'polyphone' | 'tw_localization';
  readonly note?: string;
}

export interface ContextLexiconRule {
  readonly id: string;
  readonly name: string;
  /** 僅供單次掃描建立 /g RegExp 的原始樣式 */
  readonly pattern: string;
  readonly replacement: string;
  readonly voiceScope: VoiceLexiconScope;
  readonly note: string;
}

/**
 * 保護詞（Layer 1，優先權高於內建多音／台灣異讀與語境規則，低於使用者自訂詞典）：
 * 命中時鎖定區間但不替換，避免跨詞子字串與語境 Regex 誤傷。
 */
export const PROTECT_WORDS: readonly string[] = [
  // 「為人」跨詞與二聲固定詞保護（不誤傷前字成詞與做人義）
  '因為人', '成為人', '作為人', '認為人', '以為人', '稱為人', '身為人', '化為人',
  '行事為人', '為人死板', '為人死忠', '捨己為人', '為人類', '為人民',
  // 「差」語境與跨詞邊界保護
  '差別', '差異', '誤差', '溫差', '公差', '差強人意', '陰差陽錯', '差勁', '差點',
  '不差', '就差', '只差', '還差', '落差', '時差', '色差', '逆差', '順差', '價差',
  // 「長」語境與跨詞邊界保護
  '很長', '太長', '最長', '較長', '長期', '長短', '長久', '長遠', '漫長', '冗長', '細長', '延長', '特長',
  // 「還」語境保護
  '還有', '還是', '還要', '還好', '還算', '還沒', '還未', '還原', '還不', '還在', '還能', '還會',
  // 「處」跨詞保護（防誤傷 ㄔㄨˋ）
  '好處', '到處', '住處', '益處', '用處', '長處', '短處', '處處', '相處', '處理', '出處', '壞處', '難處',
  // 其他高頻保護詞
  '傳統', '傳播', '傳奇', '盛開', '興盛', '模型', '模仿', '奔跑',
  '強大', '堅強', '強調', '供應', '提供', '供給', '回應', '答應', '適應', '應用',
  '露營', '揭露', '流露', '收藏', '隱藏', '蘊藏', '明朝', '王朝', '朝代',
  '新鮮', '海鮮', '鮮明', '勞累', '拖累', '累積', '負載', '滿載', '運載',
];

/**
 * 實證多音字詞條（依 WaveNet / Chirp 3 雙引擎聽測分流）：
 * - voiceScope = 'all'：雙引擎皆唸錯（或既有 P0b 實證高頻詞）
 * - voiceScope = 'wavenet'：僅 WaveNet 唸錯，Chirp 3 原音已正確
 * - voiceScope = 'chirp3_hd'：僅 Chirp 3 唸錯，WaveNet 原音已正確
 */
export const BUILTIN_POLYPHONE_RULES: readonly BuiltinLexiconRule[] = [
  // ── 雙引擎皆套用（all） ──
  { id: 'builtin:shitu-xingzhuan', match: '使徒行傳', action: 'replace', value: '使徒行撰', voiceScope: 'all', layer: 'polyphone', note: '「傳」讀 zhuàn' },
  { id: 'builtin:tiesaluonijia', match: '帖撒羅尼迦', action: 'replace', value: '鐵撒羅尼迦', voiceScope: 'all', layer: 'polyphone', note: '「帖」讀 tiě' },
  { id: 'builtin:zhongda', match: '重達', action: 'replace', value: '眾達', voiceScope: 'all', layer: 'polyphone', note: '「重」讀 zhòng' },
  { id: 'builtin:gongchaifei', match: '公差費', action: 'replace', value: '公拆費', voiceScope: 'all', layer: 'polyphone', note: '「差」讀 chāi' },
  { id: 'builtin:feichai', match: '肥差', action: 'replace', value: '肥拆', voiceScope: 'all', layer: 'polyphone', note: '「差」讀 chāi' },
  { id: 'builtin:dongrushenshang', match: '動如參商', action: 'replace', value: '動如申商', voiceScope: 'all', layer: 'polyphone', note: '「參」讀 shēn' },
  { id: 'builtin:baobing', match: '薄餅', action: 'replace', value: '雹餅', voiceScope: 'all', layer: 'polyphone', note: '「薄」讀 báo' },
  { id: 'builtin:loumajiao', match: '露馬腳', action: 'replace', value: '漏馬腳', voiceScope: 'all', layer: 'polyphone', note: '「露」讀 lòu' },
  { id: 'builtin:shanggong', match: '上供', action: 'replace', value: '上共', voiceScope: 'all', layer: 'polyphone', note: '「供」讀 gòng' },
  { id: 'builtin:yingxu', match: '應許', action: 'replace', value: '英許', voiceScope: 'all', layer: 'polyphone', note: '「應」讀 yīng' },
  { id: 'builtin:kuangzang', match: '礦藏', action: 'replace', value: '礦葬', voiceScope: 'all', layer: 'polyphone', note: '「藏」讀 zàng' },
  { id: 'builtin:zhuanzai', match: '轉載', action: 'replace', value: '轉宰', voiceScope: 'all', layer: 'polyphone', note: '「載」讀 zǎi' },
  { id: 'builtin:chengfan', match: '盛飯', action: 'replace', value: '呈飯', voiceScope: 'all', layer: 'polyphone', note: '「盛」讀 chéng' },

  // ── 僅 WaveNet（Chirp 3 已唸對） ──
  { id: 'builtin:xiangtiao', match: '相調', action: 'replace', value: '相條', voiceScope: 'wavenet', layer: 'polyphone', note: '「調」讀 tiáo（WaveNet）' },
  { id: 'builtin:jiaochai', match: '交差', action: 'replace', value: '交拆', voiceScope: 'wavenet', layer: 'polyphone', note: '「差」讀 chāi（WaveNet）' },
  { id: 'builtin:xianlu', match: '顯露', action: 'replace', value: '顯路', voiceScope: 'wavenet', layer: 'polyphone', note: '「露」讀 lù（WaveNet）' },
  { id: 'builtin:qiangrensuonan', match: '強人所難', action: 'replace', value: '搶人所難', voiceScope: 'wavenet', layer: 'polyphone', note: '「強」讀 qiǎng（WaveNet）' },
  { id: 'builtin:qianqiang', match: '牽強', action: 'replace', value: '牽搶', voiceScope: 'wavenet', layer: 'polyphone', note: '「強」讀 qiǎng（WaveNet）' },
  { id: 'builtin:kougong', match: '口供', action: 'replace', value: '口共', voiceScope: 'wavenet', layer: 'polyphone', note: '「供」讀 gòng（WaveNet）' },
  { id: 'builtin:jinzhao', match: '今朝', action: 'replace', value: '今招', voiceScope: 'wavenet', layer: 'polyphone', note: '「朝」讀 zhāo（WaveNet）' },
  { id: 'builtin:xianweirenzhi', match: '鮮為人知', action: 'replace', value: '顯為人知', voiceScope: 'wavenet', layer: 'polyphone', note: '「鮮」讀 xiǎn（WaveNet）' },
  { id: 'builtin:lianlei', match: '連累', action: 'replace', value: '連壘', voiceScope: 'wavenet', layer: 'polyphone', note: '「累」讀 lěi（WaveNet）' },
  { id: 'builtin:chunvhang', match: '處女航', action: 'replace', value: '楚女航', voiceScope: 'wavenet', layer: 'polyphone', note: '「處」讀 chǔ（WaveNet）' },
  { id: 'builtin:chunv', match: '處女', action: 'replace', value: '楚女', voiceScope: 'wavenet', layer: 'polyphone', note: '「處」讀 chǔ（WaveNet）' },
  { id: 'builtin:muyang', match: '模樣', action: 'replace', value: '姆樣', voiceScope: 'wavenet', layer: 'polyphone', note: '「模」讀 mú（WaveNet）' },
  { id: 'builtin:touben', match: '投奔', action: 'replace', value: '投笨', voiceScope: 'wavenet', layer: 'polyphone', note: '「奔」讀 bèn（WaveNet）' },

  // ── 僅 Chirp 3: HD（WaveNet 已唸對） ──
  { id: 'builtin:waihang', match: '外行', action: 'replace', value: '外航', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「行」讀 háng（Chirp 3）' },
  { id: 'builtin:yimushihang', match: '一目十行', action: 'replace', value: '一目十航', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「行」讀 háng（Chirp 3）' },
  { id: 'builtin:shubuqing', match: '數不清', action: 'replace', value: '暑不清', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「數」讀 shǔ（Chirp 3）' },
  { id: 'builtin:quzhikeshu', match: '屈指可數', action: 'replace', value: '屈指可暑', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「數」讀 shǔ（Chirp 3）' },
  { id: 'builtin:bukeshengshu', match: '不可勝數', action: 'replace', value: '不可勝暑', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「數」讀 shǔ（Chirp 3）' },
  { id: 'builtin:shuojianbuxian', match: '數見不鮮', action: 'replace', value: '碩見不仙', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「數」讀 shuò（Chirp 3）' },
  { id: 'builtin:waizhuan', match: '外傳', action: 'replace', value: '外撰', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「傳」讀 zhuàn（Chirp 3）' },
  { id: 'builtin:loulian', match: '露臉', action: 'replace', value: '漏臉', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「露」讀 lòu（Chirp 3）' },
  { id: 'builtin:louyishou', match: '露一手', action: 'replace', value: '漏一手', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「露」讀 lòu（Chirp 3）' },
  { id: 'builtin:qiangpo', match: '強迫', action: 'replace', value: '搶迫', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「強」讀 qiǎng（Chirp 3）' },
  { id: 'builtin:qiangqiu', match: '強求', action: 'replace', value: '搶求', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「強」讀 qiǎng（Chirp 3）' },
  { id: 'builtin:yiyingjuquan', match: '一應俱全', action: 'replace', value: '一英俱全', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「應」讀 yīng（Chirp 3）' },
  { id: 'builtin:mingjue', match: '名角', action: 'replace', value: '名決', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「角」讀 jué（Chirp 3）' },
  { id: 'builtin:yijiaoxinglai', match: '一覺醒來', action: 'replace', value: '一較醒來', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「覺」讀 jiào（Chirp 3）' },
  { id: 'builtin:zhaoyang', match: '朝陽', action: 'replace', value: '招陽', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「朝」讀 zhāo（Chirp 3）' },
  { id: 'builtin:zangchuan', match: '藏傳', action: 'replace', value: '葬傳', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「藏」讀 zàng（Chirp 3）' },
  { id: 'builtin:xingqin', match: '省親', action: 'replace', value: '醒親', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「省」讀 xǐng（Chirp 3）' },
  { id: 'builtin:zhuoxiang', match: '著想', action: 'replace', value: '酌想', voiceScope: 'chirp3_hd', layer: 'polyphone', note: '「著」讀 zhuó（Chirp 3）' },
  {
    id: 'builtin:dezhao',
    match: '得著',
    action: 'phoneme',
    value: 'zhao2',
    phonemeSlice: [1, 2],
    voiceScope: 'chirp3_hd',
    layer: 'polyphone',
    note: '「著」讀 zháo（Chirp 3 SSML 拼音）',
  },
];

/**
 * 台灣慣用讀音修正（獨立開關 speech.twLocalization，預設開啟）：
 * - 「角色→腳色」雙引擎皆套用（依使用者裁決）
 * - 其餘條目僅套用於 cmn-CN-* 聲線（Chirp 3: HD / cmn-CN WaveNet）；
 *   cmn-TW-Wavenet-* 實測原本即唸台灣讀音，不重複改字。
 */
const CN_TW_LOCALIZATION_PAIRS: readonly (readonly [string, string])[] = [
  ['垃圾', '樂色'], ['垃圾車', '樂色車'], ['垃圾桶', '樂色桶'], ['垃圾袋', '樂色袋'],
  ['蝸牛', '瓜牛'],
  ['液體', '易體'], ['血液', '血易'], ['唾液', '唾易'], ['體液', '體易'],
  ['溶液', '溶易'], ['原液', '原易'], ['乳液', '乳易'], ['精華液', '精華易'],
  ['企業', '氣業'],
  ['法國', '髮國'],
  ['俄國', '餓國'], ['俄羅斯', '餓羅斯'],
  ['品質', '品直'], ['特質', '特直'], ['素質', '素直'], ['性質', '性直'],
  ['物質', '物直'], ['本質', '本直'], ['體質', '體直'], ['氣質', '氣直'],
  ['水質', '水直'], ['音質', '音直'], ['畫質', '畫直'],
  ['發酵', '發孝'], ['酵母', '孝母'], ['酵素', '孝素'],
  ['綜合', '縱合'], ['綜藝', '縱藝'], ['綜觀', '縱觀'],
  ['研究', '研舊'], ['追究', '追舊'], ['講究', '講舊'], ['探究', '探舊'],
  ['微風', '維風'], ['微笑', '維笑'], ['稍微', '稍維'], ['微妙', '維妙'],
  ['微軟', '維軟'], ['微型', '維型'], ['微小', '維小'],
  ['危急', '維急'], ['危險', '維險'], ['危機', '維機'],
  ['星期', '星奇'], ['期待', '奇待'], ['期間', '奇間'], ['期限', '奇限'],
  ['期末', '奇末'], ['期中', '奇中'],
  // 實測確認之高頻兩岸異讀詞
  ['友誼', '友移'], ['暴露', '瀑露'], ['主角', '主腳'], ['配角', '配腳'],
  ['亞洲', '啞洲'], ['步驟', '步奏'], ['下載', '下宰'], ['檔次', '擋次'],
];

export const BUILTIN_TW_LOCALIZATION_RULES: readonly BuiltinLexiconRule[] = [
  {
    id: 'tw:juese',
    match: '角色',
    action: 'replace',
    value: '腳色',
    voiceScope: 'all',
    layer: 'tw_localization',
    note: '台灣慣用讀音（jiǎo sè）',
  },
  ...CN_TW_LOCALIZATION_PAIRS.map(
    ([match, value], idx): BuiltinLexiconRule => ({
      id: `tw:cn-${idx}`,
      match,
      action: 'replace',
      value,
      voiceScope: 'cmn_cn',
      layer: 'tw_localization',
      note: '台灣慣用讀音',
    }),
  ),
];

/**
 * 單字語境規則（Layer 3，僅於未被 Trie 鎖定之字元區間生效，保留完整原文供 lookaround 判斷）。
 */
export const CONTEXT_LEXICON_RULES: readonly ContextLexiconRule[] = [
  {
    id: 'ctx:chai_verb_dispatch',
    name: 'chai_verb_dispatch',
    pattern:
      '(?<![就只還僅獨欠少不沒無很太超蠻滿真挺頗極更最好壞])差(?=(?:[我你妳他她您咱]們?|人|[小阿][\\u4e00-\\u9fff])[去來到回往跑送拿買辦做幫替給傳叫找問看查取遞領打寫說講跟向把將])',
    replacement: '拆',
    voiceScope: 'all',
    note: '語境多音（派遣「差」讀 chāi）',
  },
  {
    id: 'ctx:huan_verb_return',
    name: 'huan_verb_return',
    pattern:
      '(?<![卻但可仍又也倒竟都就])還(?=(?:給|我|你|妳|他|她|錢|債|書|車|房|東西|清|完|了錢|了債|了書))',
    replacement: '環',
    voiceScope: 'all',
    note: '語境多音（歸還「還」讀 huán）',
  },
  {
    id: 'ctx:zhang_verb_grow',
    name: 'zhang_verb_grow',
    pattern:
      '(?<![很太超蠻滿真挺頗極更最不夠沒])長(?=(?:了|出|滿|著|成|在|到|過)[一兩三幾滿許很這那臉頭身草樹花葉毛刺痘疤白])',
    replacement: '掌',
    voiceScope: 'chirp3_hd',
    note: '語境多音（生長「長」讀 zhǎng，Chirp 3）',
  },
  {
    id: 'ctx:wei_ren_for_others',
    name: 'wei_ren_for_others',
    pattern:
      '(?<![因成作認以稱身化])為(?=人(?:著想|設想|服務|禱告|代禱|代求|祈禱|捨命|受死|死(?![板忠硬腦心守])|贖罪|流血|付出|犧牲|祝福|預備|開路|作嫁|解惑|分憂|辦事|效力|奔波|打抱不平|伸冤|求情|說情|擔當|承擔|遮蓋|醫治|洗腳))',
    replacement: '衛',
    voiceScope: 'all',
    note: '語境多音（替人／為了人「為」讀 wèi；二聲「為人處世／行事為人」雙引擎原音已準不改）',
  },
];
