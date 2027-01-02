import {
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type FeatureId,
  type VoiceTier,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
  type UserSettings,
} from '../../types/settings';
import {
  type LexiconEntry,
} from '../../types/storage';
import type { StructuredBlock } from '../../domain/types';
import { detectDocumentFeatures } from '../features';
import { getDistinctDocCategories } from '../rule-registry';
import { resolveEffectiveLexicon } from './lexicon';
import { inferVoiceTier, type ProsodySpec } from './ssml-builder';

export type SpanType =
  | 'citation_paren'
  | 'citation_dash'
  | 'bible_ref'
  | 'url'
  | 'footnote_mark'
  | 'normalizer'
  | 'lexicon';

export type SpanActionKind = 'keep' | 'drop' | 'replace';

export type RolePolicyAction = 'read' | 'skip' | 'announce';

export type ReadingPreset = 'full' | 'focused' | 'skim';

export type ReadingOptionPlacement =
  | 'reader-common'
  | 'reader-category'
  | 'settings-text'
  | 'settings-role';

export interface ReadingOptionContext {
  category: DocCategory;
  features: readonly FeatureId[];
  roles?: readonly BlockRole[];
}

export interface ReadingOptionChoice {
  value: string;
  label: string;
  appliesWhen?: (ctx: ReadingOptionContext) => boolean;
}

export type ReadingOptionId =
  | 'reading.preset'
  | 'bible.headingStyle'
  | 'role.verse'
  | 'bible.skipCitations'
  | 'sheet.repeatChorus'
  | 'slides.announcePage'
  | 'prose.dialogueProsody'
  | 'speech.normalize'
  | 'speech.lexicon'
  | 'speech.twLocalization'
  | 'bible.expandRefs'
  | 'role.caption'
  | 'role.footnote'
  | 'role.code'
  | 'role.sidenote'
  | 'role.meta';

export interface ReadingOption {
  id: ReadingOptionId;
  label: string;
  hint?: string;
  type: 'toggle' | 'select';
  placement: ReadingOptionPlacement;
  ownerCategory?: DocCategory;
  default: boolean | string;
  choices?: readonly ReadingOptionChoice[];
  appliesWhen: (ctx: ReadingOptionContext) => boolean;
}

export interface ReadingProfile {
  category: DocCategory;
  spanPolicy: Record<SpanType, SpanActionKind>;
  rolePolicy: Record<BlockRole, RolePolicyAction>;
  prosody: Record<BlockRole, ProsodySpec>;
  /** 啟用發音詞典時的生效詞條（已依使用者 > 內建排序） */
  lexicon: readonly LexiconEntry[];
  /** 是否啟用台灣慣用讀音修正（獨立開關，預設開啟） */
  twLocalizationEnabled: boolean;
  /** 是否套用引號內對白韻律（僅 dialogue 特徵文件生效） */
  dialogueProsodyEnabled: boolean;
  /** 是否具備 dialogue 特徵（供對白韻律與第二聲線切換） */
  hasDialogue: boolean;
  /** 簡報換頁是否報讀頁碼並加長停頓 */
  announceSlidePage: boolean;
  /** 經文綱目序號唸法（原樣停頓 vs 口語層級） */
  bibleHeadingStyle: 'original' | 'spoken_level';
  /** 歌譜每節後是否重複副歌 */
  repeatChorus: boolean;
}

export type ReadingOptionSettings = Pick<
  Partial<UserSettings>,
  'readingOptions' | 'skipBibleCitations'
>;

/** 取得文件層級的朗讀選項判斷情境（含逐頁多類別、特徵與區塊角色） */
export function getDocOptionContext(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'features'> &
    Partial<Pick<DocumentRecord, 'blocks'>>
): ReadingOptionContext {
  const categories = getDistinctDocCategories(doc);
  const category: DocCategory = categories.includes('bible_outline')
    ? 'bible_outline'
    : (doc.category ?? 'prose');
  const features =
    doc.features ?? (doc.blocks ? detectDocumentFeatures(doc.blocks, doc.category) : []);
  const roles: BlockRole[] = doc.blocks
    ? Array.from(new Set(doc.blocks.map((b) => b.role)))
    : [];
  return { category, features, roles };
}

/**
 * 目前聲線的額度層級（A2 門面）：供 UI 顯示對應 tier 用量；
 * 聲線名→層級的判定規則封裝在 speech 內部（與後端共用真相），
 * UI 不接觸 SSML 能力表與 tier 推斷細節。
 */
export function resolveActiveVoiceTier(
  voiceName: string,
  fallback: VoiceTier,
): VoiceTier {
  return inferVoiceTier(voiceName, fallback);
}

/** 判斷預設跳過且允許由 rolePolicy 覆寫開啟的角色（不含 noise） */
export function isPolicyOverridableSkippedRole(role: BlockRole): boolean {
  return role === 'code' || role === 'footnote' || role === 'toc' || role === 'meta';
}

/** 判斷區塊或句子是否為可導航標題（heading 或有序 numbered，排除無序項目符號） */
export function isNavigableHeading(
  item: Pick<StructuredBlock, 'role' | 'numbering'>
): boolean {
  return item.role === 'heading' || (item.role === 'numbered' && !item.numbering?.isBullet);
}

/** 計算閱讀頁與目錄的顯示層級（1–6）：heading 對應 L1–L6，numbered 往後延一位對應 L2–L6（L6 夾限為 6） */
export function getDisplayHeadingLevel(
  item: Pick<StructuredBlock, 'role' | 'level'>
): number {
  const base = Math.min(Math.max(item.level ?? 1, 1), 6);
  return item.role === 'numbered' ? Math.min(base + 1, 6) : base;
}

/** 判斷區塊在目前角色政策下是否納入朗讀句子列表（單一真相來源） */
export function isBlockIncludedByPolicy(
  block: Pick<StructuredBlock, 'role' | 'roleSource' | 'skipped' | 'numbering'>,
  rolePolicy: Readonly<Record<BlockRole, RolePolicyAction>>
): boolean {
  // 速覽模式（body === 'skip'）排除無序項目符號，保留標題與有序編號
  if (
    block.role === 'numbered' &&
    block.numbering?.isBullet &&
    rolePolicy.body === 'skip'
  ) {
    return false;
  }
  if (!block.skipped) return true;
  if (block.roleSource === 'user') return false;
  return isPolicyOverridableSkippedRole(block.role) && rolePolicy[block.role] !== 'skip';
}

/** 朗讀選項註冊表：依 placement 區分閱讀頁通用、閱讀頁類別專屬、設定頁文字處理與設定頁角色朗讀 */
export const READING_OPTIONS: readonly ReadingOption[] = [
  {
    id: 'reading.preset',
    label: '朗讀範圍',
    hint: '切換完整朗讀、精讀（略過圖表、附註、程式碼）或速覽（僅標題）',
    type: 'select',
    placement: 'reader-common',
    default: 'full',
    choices: [
      { value: 'full', label: '完整' },
      { value: 'focused', label: '精讀（略過圖表、附註、程式碼）' },
      { value: 'skim', label: '速覽（僅標題）' },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'bible.headingStyle',
    label: '綱目序號唸法',
    hint: '原樣保留壹／一／1 並於序號後停頓，或展開為「第一大點／第二中點／第三小點」（畫面原文不變）',
    type: 'select',
    placement: 'reader-category',
    ownerCategory: 'bible_outline',
    default: 'original',
    choices: [
      { value: 'original', label: '原樣（序號後停頓）' },
      { value: 'spoken_level', label: '口語層級（第一大點…）' },
    ],
    appliesWhen: ({ category }) => category === 'bible_outline',
  },
  {
    id: 'role.verse',
    label: '附經文',
    hint: '控制縮排經文區塊的朗讀方式（照唸、降速柔和或略過）',
    type: 'select',
    placement: 'reader-category',
    ownerCategory: 'bible_outline',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'soft', label: '降速柔和' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: ({ category, roles }) =>
      category === 'bible_outline' || Boolean(roles?.includes('verse')),
  },
  {
    id: 'bible.skipCitations',
    label: '行內出處',
    hint: '僅針對括號內的經文出處（如（羅五12））；選「略過」時連同括號一起省略，括號外與縮排附經文出處仍照唸',
    type: 'select',
    placement: 'reader-category',
    ownerCategory: 'bible_outline',
    default: false,
    choices: [
      { value: 'false', label: '照唸' },
      { value: 'true', label: '略過' },
    ],
    appliesWhen: ({ category, features }) =>
      category === 'bible_outline' || features.includes('bible_refs'),
  },
  {
    id: 'sheet.repeatChorus',
    label: '每節後重複副歌',
    hint: '開啟後於（二）（三）…每節歌詞結尾自動重複一次副歌（預設照原文順序）',
    type: 'toggle',
    placement: 'reader-category',
    ownerCategory: 'sheet_music',
    default: false,
    appliesWhen: ({ category }) => category === 'sheet_music',
  },
  {
    id: 'slides.announcePage',
    label: '換頁時報讀頁碼',
    hint: '簡報翻頁時先唸「第 N 頁。」並加長換張停頓',
    type: 'toggle',
    placement: 'reader-category',
    ownerCategory: 'slides',
    default: false,
    appliesWhen: ({ category }) => category === 'slides',
  },
  {
    id: 'prose.dialogueProsody',
    label: '對白韻律微調',
    hint: '於含對話特徵的文章中，為引號內獨立對白加上短停頓與輕微語速變化（相容 Chirp 3）',
    type: 'toggle',
    placement: 'settings-text',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'speech.normalize',
    label: '文字口語正規化',
    hint: '修正千分位逗號、貨幣、版本號、台灣單位、電話、耗時、比分、代碼與大寫序號「參」等唸法',
    type: 'toggle',
    placement: 'settings-text',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'speech.lexicon',
    label: '發音詞典修正',
    hint: '套用內建與自訂多音字／專名發音詞典（依聲線精準分流 WaveNet 與 Chirp 3）',
    type: 'toggle',
    placement: 'settings-text',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'speech.twLocalization',
    label: '台灣慣用讀音修正',
    hint: '對中國腔聲線（如 Chirp 3: HD）與「角色」等兩岸異讀詞套用台灣讀音（如垃圾、蝸牛、品質、發酵）',
    type: 'toggle',
    placement: 'settings-text',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'bible.expandRefs',
    label: '展開聖經書卷簡稱',
    hint: '朗讀時將書卷簡稱與章節展開為中文口語（如 羅5:12 → 羅馬書5章12節）',
    type: 'toggle',
    placement: 'settings-text',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'role.caption',
    label: '圖表說明',
    type: 'select',
    placement: 'settings-role',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'announce', label: '只提示有圖表' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'role.footnote',
    label: '註腳',
    type: 'select',
    placement: 'settings-role',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'read', label: '照唸' },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'role.code',
    label: '程式碼',
    type: 'select',
    placement: 'settings-role',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'announce', label: '提示有程式碼' },
      { value: 'read', label: '照唸' },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'role.sidenote',
    label: '旁註／短筆記',
    type: 'select',
    placement: 'settings-role',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'role.meta',
    label: '作者與中繼資訊',
    type: 'select',
    placement: 'settings-role',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'read', label: '開頭朗讀' },
    ],
    appliesWhen: () => true,
  },
];

/** 預設角色朗讀政策（對應完整模式） */
export const DEFAULT_ROLE_POLICY: Record<BlockRole, RolePolicyAction> = {
  heading: 'read',
  numbered: 'read',
  body: 'read',
  quote: 'read',
  table: 'read',
  verse: 'read',
  caption: 'read',
  sidenote: 'read',
  code: 'skip',
  footnote: 'skip',
  meta: 'skip',
  toc: 'skip',
  noise: 'skip',
};

const LEVEL1_HEADING_PROSODY: ProsodySpec = {
  beforeBreak: '400ms',
  afterBreak: '650ms',
  rate: '92%',
  pitch: '-1st',
};

const SUB_HEADING_PROSODY: ProsodySpec = {
  beforeBreak: '280ms',
  afterBreak: '450ms',
  rate: '95%',
  pitch: '-0.5st',
};

/** 依區塊角色與層級（1-based）取得朗讀韻律規格 */
export function getProsodyForSentence(
  prosody: Readonly<Record<BlockRole, ProsodySpec>>,
  role: BlockRole,
  level?: number
): ProsodySpec {
  if (role === 'heading' || role === 'numbered') {
    if (prosody[role] !== DEFAULT_PROSODY_BY_ROLE[role]) {
      return prosody[role];
    }
    return (level ?? 1) <= 1 ? LEVEL1_HEADING_PROSODY : SUB_HEADING_PROSODY;
  }
  return prosody[role] ?? DEFAULT_PROSODY_BY_ROLE.body;
}

/** 各區塊角色的預設韻律表（取代原 ssml.ts 的硬編碼 switch） */
export const DEFAULT_PROSODY_BY_ROLE: Record<BlockRole, ProsodySpec> = {
  heading: LEVEL1_HEADING_PROSODY,
  numbered: SUB_HEADING_PROSODY,
  quote: { beforeBreak: '220ms', afterBreak: '350ms', rate: '94%' },
  body: { blockEndBreak: '320ms' },
  table: { blockEndBreak: '320ms' },
  code: { blockEndBreak: '320ms' },
  footnote: { blockEndBreak: '320ms' },
  noise: { blockEndBreak: '320ms' },
  verse: { blockEndBreak: '320ms' },
  caption: { beforeBreak: '200ms', afterBreak: '280ms', rate: '96%' },
  sidenote: { beforeBreak: '180ms', afterBreak: '260ms', rate: '94%' },
  meta: { blockEndBreak: '350ms', rate: '96%' },
  toc: { blockEndBreak: '250ms' },
};

/**
 * 讀取通用朗讀選項值：
 * - `bible.skipCitations` 依文件類別決定預設值（`bible_outline` 預設略過 `true`，其他類別預設照唸 `false`）
 * - 過渡期相容僅傳入舊欄位 `skipBibleCitations` 的呼叫端
 */
export function getReadingOption(
  settings: ReadingOptionSettings | undefined,
  id: ReadingOptionId,
  category?: DocCategory
): boolean | string | undefined {
  const registered = READING_OPTIONS.find((opt) => opt.id === id);
  const fallback =
    id === 'bible.skipCitations' && category === 'bible_outline'
      ? true
      : (registered?.default ?? DEFAULT_SETTINGS.readingOptions[id]);
  if (!settings) return fallback;

  if (id === 'bible.skipCitations') {
    const fromMap = settings.readingOptions?.[id];
    if (fromMap !== undefined) return fromMap;
    if (
      settings.skipBibleCitations !== undefined &&
      (settings.readingOptions === undefined ||
        (settings.readingOptions === DEFAULT_SETTINGS.readingOptions &&
          settings.skipBibleCitations !== DEFAULT_SETTINGS.skipBibleCitations))
    ) {
      return settings.skipBibleCitations;
    }
    return fallback;
  }

  return settings.readingOptions?.[id] ?? fallback;
}

/** 取得指定設定頁群組的朗讀選項清單（單一真相來源） */
export function getSettingsReadingOptions(
  placement: 'settings-text' | 'settings-role'
): ReadingOption[] {
  return READING_OPTIONS.filter((opt) => opt.placement === placement);
}

/** 取得選項的註冊預設值 */
export function getDefaultReadingOptionValue(id: ReadingOptionId): boolean | string | undefined {
  const registered = READING_OPTIONS.find((opt) => opt.id === id);
  return registered?.default ?? DEFAULT_SETTINGS.readingOptions[id];
}

/**
 * 取得適用於指定文件且應顯示於閱讀頁工具列的朗讀選項（僅含通用與類別專屬，不含設定頁選項）。
 */
export function getApplicableReadingOptions(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'features'> &
    Partial<Pick<DocumentRecord, 'blocks'>>
): ReadingOption[] {
  const categories = getDistinctDocCategories(doc);
  const features =
    doc.features ?? (doc.blocks ? detectDocumentFeatures(doc.blocks, doc.category) : []);
  const roles: BlockRole[] = doc.blocks
    ? Array.from(new Set(doc.blocks.map((b) => b.role)))
    : [];

  const result: ReadingOption[] = [];
  for (const opt of READING_OPTIONS) {
    if (opt.placement !== 'reader-common' && opt.placement !== 'reader-category') continue;
    const matchesOpt = categories.some((category) =>
      opt.appliesWhen({ category, features, roles })
    );
    if (!matchesOpt) continue;
    if (!opt.choices) {
      result.push(opt);
      continue;
    }
    const filteredChoices = opt.choices.filter(
      (choice) =>
        !choice.appliesWhen ||
        categories.some((category) => choice.appliesWhen!({ category, features, roles }))
    );
    result.push(
      filteredChoices.length === opt.choices.length
        ? opt
        : { ...opt, choices: filteredChoices }
    );
  }
  return result;
}

function asRoleAction(value: unknown, fallback: RolePolicyAction): RolePolicyAction {
  if (value === 'read' || value === 'skip' || value === 'announce') return value;
  return fallback;
}

/**
 * 依朗讀範圍預設與單角色覆寫選項計算完整的角色朗讀政策表。
 */
export function resolveRolePolicy(
  settings?: ReadingOptionSettings
): Record<BlockRole, RolePolicyAction> {
  const preset = getReadingOption(settings, 'reading.preset');
  const verseOpt = getReadingOption(settings, 'role.verse');

  if (preset === 'skim') {
    return {
      heading: 'read',
      numbered: 'read',
      body: 'skip',
      quote: 'skip',
      table: 'skip',
      verse: 'skip',
      caption: 'skip',
      sidenote: 'skip',
      code: 'skip',
      footnote: 'skip',
      meta: 'skip',
      toc: 'skip',
      noise: 'skip',
    };
  }

  if (preset === 'focused') {
    return {
      ...DEFAULT_ROLE_POLICY,
      verse: verseOpt === 'skip' ? 'skip' : 'read',
      caption: 'skip',
      footnote: 'skip',
      sidenote: 'skip',
      meta: 'skip',
      toc: 'skip',
      code: 'skip',
    };
  }

  return {
    ...DEFAULT_ROLE_POLICY,
    verse: verseOpt === 'skip' ? 'skip' : 'read',
    caption: asRoleAction(getReadingOption(settings, 'role.caption'), 'read'),
    footnote: asRoleAction(getReadingOption(settings, 'role.footnote'), 'skip'),
    code: asRoleAction(getReadingOption(settings, 'role.code'), 'skip'),
    sidenote: asRoleAction(getReadingOption(settings, 'role.sidenote'), 'read'),
    meta: asRoleAction(getReadingOption(settings, 'role.meta'), 'skip'),
  };
}

/**
 * 依有效文件類別、文件特徵與使用者設定解析該區塊的朗讀政策與韻律表。
 */
export function resolveReadingProfile(
  category: DocCategory,
  settings?: ReadingOptionSettings,
  features: readonly FeatureId[] = [],
  userLexicon?: readonly LexiconEntry[]
): ReadingProfile {
  const preset = getReadingOption(settings, 'reading.preset');
  const isSkim = preset === 'skim';
  const enableBible = category === 'bible_outline' || features.includes('bible_refs');
  const skipCitations =
    enableBible &&
    !isSkim &&
    Boolean(getReadingOption(settings, 'bible.skipCitations', category));
  const expandRefs =
    enableBible && Boolean(getReadingOption(settings, 'bible.expandRefs'));
  const normalizeEnabled = Boolean(getReadingOption(settings, 'speech.normalize'));
  const lexiconEnabled = Boolean(getReadingOption(settings, 'speech.lexicon'));
  const twLocalizationEnabled =
    lexiconEnabled && Boolean(getReadingOption(settings, 'speech.twLocalization'));
  const verseOpt = getReadingOption(settings, 'role.verse');
  const hasDialogue = features.includes('dialogue');
  const dialogueProsodyEnabled =
    hasDialogue && Boolean(getReadingOption(settings, 'prose.dialogueProsody'));
  const announceSlidePage =
    category === 'slides' && Boolean(getReadingOption(settings, 'slides.announcePage'));
  const rawHeadingStyle = getReadingOption(settings, 'bible.headingStyle');
  const bibleHeadingStyle: 'original' | 'spoken_level' =
    rawHeadingStyle === 'spoken_level' ? 'spoken_level' : 'original';
  const repeatChorus =
    category === 'sheet_music' && Boolean(getReadingOption(settings, 'sheet.repeatChorus'));

  let prosody: Record<BlockRole, ProsodySpec> = DEFAULT_PROSODY_BY_ROLE;
  if (category === 'sheet_music') {
    const lyricProsody: ProsodySpec = {
      afterBreak: '220ms',
      rate: '92%',
      blockEndBreak: '550ms',
    };
    prosody = {
      ...prosody,
      body: lyricProsody,
      numbered: lyricProsody,
    };
  } else if (category === 'slides') {
    prosody = {
      ...prosody,
      body: { afterBreak: '280ms' },
    };
  }
  if (verseOpt === 'soft') {
    prosody = {
      ...prosody,
      verse: { beforeBreak: '180ms', afterBreak: '260ms', rate: '90%' },
    };
  }

  return {
    category,
    spanPolicy: {
      citation_paren: skipCitations ? 'drop' : 'keep',
      citation_dash: 'keep',
      bible_ref: expandRefs ? 'replace' : 'keep',
      url: 'drop',
      footnote_mark: 'drop',
      normalizer: normalizeEnabled ? 'replace' : 'keep',
      lexicon: lexiconEnabled ? 'replace' : 'keep',
    },
    rolePolicy: resolveRolePolicy(settings),
    prosody,
    lexicon: lexiconEnabled ? resolveEffectiveLexicon(userLexicon, category, features) : [],
    twLocalizationEnabled,
    dialogueProsodyEnabled,
    hasDialogue,
    announceSlidePage,
    bibleHeadingStyle,
    repeatChorus,
  };
}
