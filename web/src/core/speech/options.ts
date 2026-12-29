import {
  DEFAULT_SETTINGS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type FeatureId,
  type LexiconEntry,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import { detectDocumentFeatures } from '../features';
import { getDistinctDocCategories } from '../rule-registry';
import { resolveEffectiveLexicon } from './lexicon';
import type { ProsodySpec } from './ssml-builder';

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

export type ReadingPreset = 'full' | 'focused' | 'skim' | 'verses_only';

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

export interface ReadingOption {
  id: string;
  label: string;
  hint?: string;
  type: 'toggle' | 'select';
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

/** 判斷文件情境是否適用「僅讀經文」模式 */
export function isVersesOnlyApplicable(ctx: ReadingOptionContext): boolean {
  return (
    ctx.category === 'bible_outline' ||
    ctx.features.includes('bible_refs') ||
    Boolean(ctx.roles?.includes('verse'))
  );
}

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

/** 判斷預設跳過且允許由 rolePolicy 覆寫開啟的角色（不含 noise） */
export function isPolicyOverridableSkippedRole(role: BlockRole): boolean {
  return role === 'code' || role === 'footnote' || role === 'toc' || role === 'meta';
}

/** 判斷區塊在目前角色政策下是否納入朗讀句子列表（單一真相來源） */
export function isBlockIncludedByPolicy(
  block: Pick<TextBlock, 'role' | 'roleSource' | 'skipped'>,
  rolePolicy: Readonly<Record<BlockRole, RolePolicyAction>>
): boolean {
  if (!block.skipped) return true;
  if (block.roleSource === 'user') return false;
  return isPolicyOverridableSkippedRole(block.role) && rolePolicy[block.role] !== 'skip';
}

/** 朗讀選項註冊表：新增選項僅需於此登記，UI 會依文件類別、特徵與區塊角色動態顯示 */
export const READING_OPTIONS: readonly ReadingOption[] = [
  {
    id: 'reading.preset',
    label: '朗讀模式',
    hint: '切換完整朗讀、精讀（略過附註與引文出處）、速覽（僅唸標題）或僅讀經文',
    type: 'select',
    default: 'full',
    choices: [
      { value: 'full', label: '完整' },
      { value: 'focused', label: '精讀' },
      { value: 'skim', label: '速覽（僅標題）' },
      {
        value: 'verses_only',
        label: '僅讀經文',
        appliesWhen: isVersesOnlyApplicable,
      },
    ],
    appliesWhen: () => true,
  },
  {
    id: 'bible.skipCitations',
    label: '閱讀時略過引用經文',
    hint: '朗讀時略過括號與破折號引出的純經文出處，畫面仍保留原文',
    type: 'toggle',
    default: false,
    appliesWhen: ({ category, features }) =>
      category === 'bible_outline' || features.includes('bible_refs'),
  },
  {
    id: 'bible.expandRefs',
    label: '展開聖經書卷簡稱',
    hint: '朗讀時將書卷簡稱與章節展開為中文口語（如 羅5:12 → 羅馬書5章12節）',
    type: 'toggle',
    default: true,
    appliesWhen: ({ category, features }) =>
      category === 'bible_outline' || features.includes('bible_refs'),
  },
  {
    id: 'bible.headingStyle',
    label: '綱目序號唸法',
    hint: '原樣保留壹／一／1 並於序號後停頓，或展開為「第一大點／第二中點／第三小點」（畫面原文不變）',
    type: 'select',
    default: 'original',
    choices: [
      { value: 'original', label: '原樣（序號後停頓）' },
      { value: 'spoken_level', label: '口語層級（第一大點…）' },
    ],
    appliesWhen: ({ category }) => category === 'bible_outline',
  },
  {
    id: 'sheet.repeatChorus',
    label: '每節後重複副歌',
    hint: '開啟後於（二）（三）…每節歌詞結尾自動重複一次副歌（預設照原文順序）',
    type: 'toggle',
    default: false,
    appliesWhen: ({ category }) => category === 'sheet_music',
  },
  {
    id: 'slides.announcePage',
    label: '換頁時報讀頁碼',
    hint: '簡報翻頁時先唸「第 N 頁。」並加長換張停頓',
    type: 'toggle',
    default: false,
    appliesWhen: ({ category }) => category === 'slides',
  },
  {
    id: 'prose.dialogueProsody',
    label: '對白韻律微調',
    hint: '為引號內獨立對白加上短停頓與輕微語速變化（相容 Chirp 3）',
    type: 'toggle',
    default: true,
    appliesWhen: ({ features }) => features.includes('dialogue'),
  },
  {
    id: 'speech.normalize',
    label: '文字口語正規化',
    hint: '修正千分位逗號、貨幣、版本號、台灣單位、電話、耗時、比分、代碼與大寫序號「參」等唸法',
    type: 'toggle',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'speech.lexicon',
    label: '發音詞典修正',
    hint: '套用內建與自訂多音字／專名發音詞典',
    type: 'toggle',
    default: true,
    appliesWhen: () => true,
  },
  {
    id: 'role.verse',
    label: '附經文',
    type: 'select',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'soft', label: '降速柔和' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: ({ roles }) => Boolean(roles?.includes('verse')),
  },
  {
    id: 'role.caption',
    label: '圖表說明',
    type: 'select',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'announce', label: '只提示有圖表' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: ({ roles }) => Boolean(roles?.includes('caption')),
  },
  {
    id: 'role.footnote',
    label: '註腳',
    type: 'select',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'read', label: '照唸' },
    ],
    appliesWhen: ({ features, roles }) =>
      Boolean(roles?.includes('footnote')) || features.includes('footnotes'),
  },
  {
    id: 'role.code',
    label: '程式碼',
    type: 'select',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'announce', label: '提示有程式碼' },
      { value: 'read', label: '照唸' },
    ],
    appliesWhen: ({ features, roles }) =>
      Boolean(roles?.includes('code')) || features.includes('code'),
  },
  {
    id: 'role.sidenote',
    label: '旁註／短筆記',
    type: 'select',
    default: 'read',
    choices: [
      { value: 'read', label: '照唸' },
      { value: 'skip', label: '略過' },
    ],
    appliesWhen: ({ roles }) => Boolean(roles?.includes('sidenote')),
  },
  {
    id: 'role.meta',
    label: '作者與中繼資訊',
    type: 'select',
    default: 'skip',
    choices: [
      { value: 'skip', label: '略過' },
      { value: 'read', label: '開頭朗讀' },
    ],
    appliesWhen: ({ roles }) => Boolean(roles?.includes('meta')),
  },
];

/** 預設角色朗讀政策（對應完整模式） */
export const DEFAULT_ROLE_POLICY: Record<BlockRole, RolePolicyAction> = {
  h1: 'read',
  h2: 'read',
  h3: 'read',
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

/** 各區塊角色的預設韻律表（取代原 ssml.ts 的硬編碼 switch） */
export const DEFAULT_PROSODY_BY_ROLE: Record<BlockRole, ProsodySpec> = {
  h1: { beforeBreak: '400ms', afterBreak: '650ms', rate: '92%', pitch: '-1st' },
  h2: { beforeBreak: '280ms', afterBreak: '450ms', rate: '95%', pitch: '-0.5st' },
  h3: { beforeBreak: '280ms', afterBreak: '450ms', rate: '95%', pitch: '-0.5st' },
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
 * 讀取通用朗讀選項值，並於過渡期相容僅傳入舊欄位 `skipBibleCitations` 的呼叫端。
 */
export function getReadingOption(
  settings: ReadingOptionSettings | undefined,
  id: string
): boolean | string | undefined {
  const registered = READING_OPTIONS.find((opt) => opt.id === id);
  const fallback = registered?.default ?? DEFAULT_SETTINGS.readingOptions[id];
  if (!settings) return fallback;

  if (id === 'bible.skipCitations') {
    const fromMap = settings.readingOptions?.[id];
    if (
      fromMap === undefined ||
      (settings.readingOptions === DEFAULT_SETTINGS.readingOptions &&
        settings.skipBibleCitations !== undefined)
    ) {
      return settings.skipBibleCitations ?? fallback;
    }
    return fromMap;
  }

  return settings.readingOptions?.[id] ?? fallback;
}

/**
 * 取得適用於指定文件（含逐頁多類別、特徵偵測與實際區塊角色）的朗讀選項清單與過濾後選項值，供 UI 動態渲染。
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
 * 依朗讀模式預設與單角色覆寫選項計算完整的角色朗讀政策表。
 * 若指定文件情境且不適用 `verses_only`，自動退回 `'full'` 以避免非經文文件全部被跳過。
 */
export function resolveRolePolicy(
  settings?: ReadingOptionSettings,
  ctx?: ReadingOptionContext
): Record<BlockRole, RolePolicyAction> {
  const rawPreset = getReadingOption(settings, 'reading.preset');
  const preset =
    rawPreset === 'verses_only' && ctx && !isVersesOnlyApplicable(ctx)
      ? 'full'
      : rawPreset;
  const verseOpt = getReadingOption(settings, 'role.verse');

  if (preset === 'skim') {
    return {
      h1: 'read',
      h2: 'read',
      h3: 'read',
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

  if (preset === 'verses_only') {
    return {
      h1: 'skip',
      h2: 'skip',
      h3: 'skip',
      body: 'skip',
      quote: 'skip',
      table: 'skip',
      verse: 'read',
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
  userLexicon?: readonly LexiconEntry[],
  optionCtx?: ReadingOptionContext
): ReadingProfile {
  const preset = getReadingOption(settings, 'reading.preset');
  const enableBible = category === 'bible_outline' || features.includes('bible_refs');
  const skipCitations =
    enableBible &&
    (preset === 'focused' || Boolean(getReadingOption(settings, 'bible.skipCitations')));
  const expandRefs =
    enableBible && Boolean(getReadingOption(settings, 'bible.expandRefs'));
  const normalizeEnabled = Boolean(getReadingOption(settings, 'speech.normalize'));
  const lexiconEnabled = Boolean(getReadingOption(settings, 'speech.lexicon'));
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
    prosody = {
      ...prosody,
      body: { afterBreak: '220ms', rate: '92%', blockEndBreak: '550ms' },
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
      citation_dash: skipCitations ? 'drop' : 'keep',
      bible_ref: expandRefs ? 'replace' : 'keep',
      url: 'drop',
      footnote_mark: 'drop',
      normalizer: normalizeEnabled ? 'replace' : 'keep',
      lexicon: lexiconEnabled ? 'replace' : 'keep',
    },
    rolePolicy: resolveRolePolicy(settings, optionCtx ?? { category, features }),
    prosody,
    lexicon: lexiconEnabled ? resolveEffectiveLexicon(userLexicon, category, features) : [],
    dialogueProsodyEnabled,
    hasDialogue,
    announceSlidePage,
    bibleHeadingStyle,
    repeatChorus,
  };
}
