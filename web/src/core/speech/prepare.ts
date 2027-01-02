import type {
  BlockRole,
  DocumentRecord,
  SentenceItem,
  TtsLanguageCode,
  VoiceTier,
} from '@reader/shared';
import type { UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';
import {
  DEFAULT_PROSODY_BY_ROLE,
  getDocOptionContext,
  getProsodyForSentence,
  resolveReadingProfile,
  type ReadingProfile,
  type RolePolicyAction,
} from './options';
import { renderSentenceScript, resolveSentenceVoiceName } from './script';
import {
  buildRoleSsmlNodes,
  inferVoiceTier,
  serializeSsml,
} from './ssml-builder';

/**
 * 朗讀稿門面（S10 自 core/ssml.ts 併入 speech/，P32 ssml 雙家收斂）：
 * prepareSentenceSpeech / buildSpeakingPayload 組合政策→標註→渲染→SSML 四段，
 * 對外經 speech/index.ts 出口；SSML 節點建構在 ssml-builder.ts。
 */

const ALL_READ_ROLE_POLICY: Record<BlockRole, RolePolicyAction> = {
  heading: 'read',
  numbered: 'read',
  body: 'read',
  quote: 'read',
  noise: 'read',
  code: 'read',
  table: 'read',
  footnote: 'read',
  verse: 'read',
  caption: 'read',
  sidenote: 'read',
  meta: 'read',
  toc: 'read',
};

export interface SpeakingPayload {
  inputType: 'ssml' | 'text';
  content: string;
  languageCode: TtsLanguageCode;
}

export interface SpeakingPayloadOptions {
  skipBibleCitations?: boolean;
  expandBibleRefs?: boolean;
  normalize?: boolean;
  lexicon?: readonly LexiconEntry[];
}

export interface PreparedSentenceSpeech extends SpeakingPayload {
  voiceName: string;
  tier: VoiceTier;
  cacheKeyInput: string;
}

function resolveLanguageCode(
  sentence: SentenceItem,
  voiceName: string
): TtsLanguageCode {
  if (voiceName.startsWith('cmn-TW')) return 'cmn-TW';
  if (voiceName.startsWith('cmn-CN')) return 'cmn-CN';
  if (voiceName.startsWith('en-US')) return 'en-US';
  return sentence.lang === 'zh' ? 'cmn-TW' : 'en-US';
}

function renderPayloadWithProfile(
  sentence: SentenceItem,
  profile: ReadingProfile,
  voiceName: string,
  tier: VoiceTier,
  ssmlEnabled: boolean
): SpeakingPayload {
  const languageCode = resolveLanguageCode(sentence, voiceName);
  const rendered = renderSentenceScript(sentence, profile, { ssmlEnabled, tier, voiceName });
  if (!rendered.spoken) {
    return {
      inputType: 'text',
      content: '',
      languageCode,
    };
  }

  if (!ssmlEnabled) {
    return {
      inputType: 'text',
      content: rendered.spoken,
      languageCode,
    };
  }

  const prosody = getProsodyForSentence(profile.prosody, sentence.role, sentence.level);
  const nodes =
    rendered.ssmlNodes ?? buildRoleSsmlNodes(rendered.spoken, prosody, sentence.isBlockEnd);
  const content = serializeSsml(nodes, tier);

  return {
    inputType: 'ssml',
    content,
    languageCode,
  };
}

/**
 * 依區塊角色、語音等級與 SSML 開關組裝送往後端 /api/tts 的內容。
 * - Chirp 3: HD 不使用不支援的 pitch 屬性，僅保留 <break> 與 rate
 * - ssmlEnabled 為 false 時回傳純文字
 */
export function buildSpeakingPayload(
  sentence: SentenceItem,
  voiceName: string,
  tier: VoiceTier,
  ssmlEnabled: boolean,
  options?: SpeakingPayloadOptions
): SpeakingPayload {
  const lexicon = options?.lexicon ?? [];
  const profile: ReadingProfile = {
    category: options?.skipBibleCitations || options?.expandBibleRefs ? 'bible_outline' : 'prose',
    spanPolicy: {
      citation_paren: options?.skipBibleCitations ? 'drop' : 'keep',
      citation_dash: 'keep',
      bible_ref: options?.expandBibleRefs ? 'replace' : 'keep',
      url: 'drop',
      footnote_mark: 'drop',
      normalizer: options?.normalize ? 'replace' : 'keep',
      lexicon: lexicon.length > 0 ? 'replace' : 'keep',
    },
    rolePolicy: ALL_READ_ROLE_POLICY,
    prosody: DEFAULT_PROSODY_BY_ROLE,
    lexicon,
    twLocalizationEnabled: false,
    dialogueProsodyEnabled: false,
    hasDialogue: false,
    announceSlidePage: false,
    bibleHeadingStyle: 'original',
    repeatChorus: false,
  };
  return renderPayloadWithProfile(sentence, profile, voiceName, tier, ssmlEnabled);
}

/**
 * S5 memo 化（架構書 §14）：docCtx／profile／逐句結果以
 * 文件物件＋settings 物件＋lexicon 物件為 key 快取（WeakMap，文件釋放即回收），
 * 消除每句 O(blocks) 的 getDocOptionContext／blocks.find。
 * 前提：文件與設定皆不可變更新（全 App 既有紀律）；新物件即新 key，不會讀到舊值。
 */
type PrepareDoc = Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks' | 'features'> &
  Partial<Pick<DocumentRecord, 'sentences'>>;
type PrepareSettings = Pick<
  UserSettings,
  'ssmlEnabled' | 'zhVoiceName' | 'enVoiceName' | 'defaultTier'
> &
  Partial<
    Pick<
      UserSettings,
      'skipBibleCitations' | 'readingOptions' | 'zhDialogueVoiceName' | 'enDialogueVoiceName'
    >
  >;

interface PrepareDocMeta {
  docCtx: ReturnType<typeof getDocOptionContext>;
  blockById: Map<string, DocumentRecord['blocks'][number]>;
  sentencePosById: Map<string, number>;
}

const EMPTY_LEXICON: readonly LexiconEntry[] = [];
const docMetaCache = new WeakMap<object, PrepareDocMeta>();
const resultCache = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, Map<string, PreparedSentenceSpeech | null>>>
>();

function getDocMeta(doc: PrepareDoc): PrepareDocMeta {
  let meta = docMetaCache.get(doc);
  if (!meta) {
    meta = {
      docCtx: getDocOptionContext(doc),
      blockById: new Map(doc.blocks.map((b) => [b.id, b])),
      sentencePosById: new Map((doc.sentences ?? []).map((s, i) => [s.id, i])),
    };
    docMetaCache.set(doc, meta);
  }
  return meta;
}

/**
 * 單一朗讀準備入口：判定有效類別、解析朗讀政策與發音詞典、標註與渲染朗讀稿、
 * 透過型別化 SSML 建構器組裝內容與快取鍵輸入。不可朗讀時回傳 null。
 */
export function prepareSentenceSpeech(
  doc: PrepareDoc,
  sentence: SentenceItem,
  settings: PrepareSettings,
  userLexicon?: readonly LexiconEntry[]
): PreparedSentenceSpeech | null {
  const lexiconKey = userLexicon ?? EMPTY_LEXICON;
  let bySettings = resultCache.get(doc);
  if (!bySettings) {
    bySettings = new WeakMap();
    resultCache.set(doc, bySettings);
  }
  let byLexicon = bySettings.get(settings);
  if (!byLexicon) {
    byLexicon = new WeakMap();
    bySettings.set(settings, byLexicon);
  }
  let bySentence = byLexicon.get(lexiconKey);
  if (!bySentence) {
    bySentence = new Map();
    byLexicon.set(lexiconKey, bySentence);
  }
  // 快取鍵含句子內容指紋：同 id 但內容不同的句子物件（測試/重建）不誤命中
  const sentenceKey = JSON.stringify([
    sentence.id,
    sentence.blockId,
    sentence.text,
    sentence.lang,
    sentence.role,
    sentence.level ?? null,
    sentence.isBlockEnd,
    sentence.sceneBreakAfter ?? false,
    sentence.numbering ?? null,
  ]);
  const cached = bySentence.get(sentenceKey);
  if (cached !== undefined) return cached;

  const meta = getDocMeta(doc);
  // 與 getEffectiveCategory 等價，但以 blockById 索引取代每句 blocks.find
  const fallback = doc.category ?? 'prose';
  let category = fallback;
  if (doc.pageCategories && sentence.blockId) {
    const pageNumber = meta.blockById.get(sentence.blockId)?.pageNumber;
    if (pageNumber !== undefined) category = doc.pageCategories[pageNumber] ?? fallback;
  }
  const profile = resolveReadingProfile(category, settings, meta.docCtx.features, userLexicon);
  const voiceName = resolveSentenceVoiceName(sentence, profile, settings);
  const tier = inferVoiceTier(voiceName, settings.defaultTier);

  let slidePageNumber: number | undefined;
  let isSlidePageStart = false;
  if (profile.category === 'slides' && profile.announceSlidePage) {
    slidePageNumber = meta.blockById.get(sentence.blockId)?.pageNumber;
    if (slidePageNumber !== undefined && doc.sentences) {
      const idx = meta.sentencePosById.get(sentence.id);
      if (idx === 0) {
        isSlidePageStart = true;
      } else if (idx !== undefined && idx > 0) {
        const prevBlock = meta.blockById.get(doc.sentences[idx - 1].blockId);
        isSlidePageStart = prevBlock?.pageNumber !== slidePageNumber;
      }
    }
  }

  const languageCode = resolveLanguageCode(sentence, voiceName);
  const rendered = renderSentenceScript(sentence, profile, {
    ssmlEnabled: settings.ssmlEnabled,
    tier,
    voiceName,
    slidePageNumber,
    isSlidePageStart,
  });
  let result: PreparedSentenceSpeech | null = null;
  if (rendered.spoken) {
    const content = settings.ssmlEnabled
      ? serializeSsml(
          rendered.ssmlNodes ??
            buildRoleSsmlNodes(
              rendered.spoken,
              getProsodyForSentence(profile.prosody, sentence.role, sentence.level),
              sentence.isBlockEnd
            ),
          tier
        )
      : rendered.spoken;
    if (content) {
      result = {
        inputType: settings.ssmlEnabled ? 'ssml' : 'text',
        content,
        languageCode,
        voiceName,
        tier,
        cacheKeyInput: `${voiceName}|${settings.ssmlEnabled}|${content}`,
      };
    }
  }
  bySentence.set(sentenceKey, result);
  return result;
}
