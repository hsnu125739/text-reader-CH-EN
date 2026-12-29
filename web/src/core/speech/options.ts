import {
  DEFAULT_SETTINGS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type FeatureId,
  type LexiconEntry,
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

export interface ReadingOption {
  id: string;
  label: string;
  hint?: string;
  type: 'toggle' | 'select';
  default: boolean | string;
  choices?: readonly { value: string; label: string }[];
  appliesWhen: (ctx: { category: DocCategory; features: readonly FeatureId[] }) => boolean;
}

export interface ReadingProfile {
  category: DocCategory;
  spanPolicy: Record<SpanType, SpanActionKind>;
  prosody: Record<BlockRole, ProsodySpec>;
  /** 啟用發音詞典時的生效詞條（已依使用者 > 內建排序） */
  lexicon: readonly LexiconEntry[];
}

export type ReadingOptionSettings = Pick<
  Partial<UserSettings>,
  'readingOptions' | 'skipBibleCitations'
>;

/** 朗讀選項註冊表：新增選項僅需於此登記，UI 會依文件類別與特徵動態顯示 */
export const READING_OPTIONS: readonly ReadingOption[] = [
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
];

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
 * 取得適用於指定文件（含逐頁多類別與特徵偵測）的朗讀選項清單，供 UI 動態渲染。
 */
export function getApplicableReadingOptions(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'features'> &
    Partial<Pick<DocumentRecord, 'blocks'>>
): ReadingOption[] {
  const categories = getDistinctDocCategories(doc);
  const features =
    doc.features ?? (doc.blocks ? detectDocumentFeatures(doc.blocks, doc.category) : []);
  return READING_OPTIONS.filter((opt) =>
    categories.some((category) => opt.appliesWhen({ category, features }))
  );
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
  const enableBible = category === 'bible_outline' || features.includes('bible_refs');
  const skipCitations =
    enableBible && Boolean(getReadingOption(settings, 'bible.skipCitations'));
  const expandRefs =
    enableBible && Boolean(getReadingOption(settings, 'bible.expandRefs'));
  const normalizeEnabled = Boolean(getReadingOption(settings, 'speech.normalize'));
  const lexiconEnabled = Boolean(getReadingOption(settings, 'speech.lexicon'));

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
    prosody: DEFAULT_PROSODY_BY_ROLE,
    lexicon: lexiconEnabled ? resolveEffectiveLexicon(userLexicon, category, features) : [],
  };
}
