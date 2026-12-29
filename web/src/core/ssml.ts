import type {
  BlockRole,
  DocumentRecord,
  LexiconEntry,
  SentenceItem,
  TtsLanguageCode,
  UserSettings,
  VoiceTier,
} from '@reader/shared';
import { getEffectiveCategory } from './rule-registry';
import {
  buildRoleSsmlNodes,
  DEFAULT_PROSODY_BY_ROLE,
  escapeXml,
  getDocOptionContext,
  inferVoiceTier,
  isDialogueSentence,
  renderSentenceScript,
  resolveReadingProfile,
  serializeSsml,
  type ReadingProfile,
  type RolePolicyAction,
} from './speech';

const ALL_READ_ROLE_POLICY: Record<BlockRole, RolePolicyAction> = {
  h1: 'read',
  h2: 'read',
  h3: 'read',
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

export { escapeXml, inferVoiceTier };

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
  const rendered = renderSentenceScript(sentence, profile, { ssmlEnabled, tier });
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

  const prosody = profile.prosody[sentence.role] ?? DEFAULT_PROSODY_BY_ROLE.body;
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
      citation_dash: options?.skipBibleCitations ? 'drop' : 'keep',
      bible_ref: options?.expandBibleRefs ? 'replace' : 'keep',
      url: 'drop',
      footnote_mark: 'drop',
      normalizer: options?.normalize ? 'replace' : 'keep',
      lexicon: lexicon.length > 0 ? 'replace' : 'keep',
    },
    rolePolicy: ALL_READ_ROLE_POLICY,
    prosody: DEFAULT_PROSODY_BY_ROLE,
    lexicon,
    dialogueProsodyEnabled: false,
    hasDialogue: false,
    announceSlidePage: false,
    bibleHeadingStyle: 'original',
    repeatChorus: false,
  };
  return renderPayloadWithProfile(sentence, profile, voiceName, tier, ssmlEnabled);
}

/**
 * 單一朗讀準備入口：判定有效類別、解析朗讀政策與發音詞典、標註與渲染朗讀稿、
 * 透過型別化 SSML 建構器組裝內容與快取鍵輸入。不可朗讀時回傳 null。
 */
export function prepareSentenceSpeech(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks' | 'features'> &
    Partial<Pick<DocumentRecord, 'sentences'>>,
  sentence: SentenceItem,
  settings: Pick<
    UserSettings,
    'ssmlEnabled' | 'zhVoiceName' | 'enVoiceName' | 'defaultTier'
  > &
    Partial<Pick<UserSettings, 'skipBibleCitations' | 'readingOptions' | 'dialogueVoiceName'>>,
  userLexicon?: readonly LexiconEntry[]
): PreparedSentenceSpeech | null {
  const category = getEffectiveCategory(doc, sentence.blockId);
  const docCtx = getDocOptionContext(doc);
  const profile = resolveReadingProfile(category, settings, docCtx.features, userLexicon, docCtx);
  const isAnnounce = profile.rolePolicy[sentence.role] === 'announce';
  const useDialogueVoice =
    !isAnnounce &&
    profile.hasDialogue &&
    Boolean(settings.dialogueVoiceName) &&
    isDialogueSentence(sentence.text);
  const voiceName = useDialogueVoice
    ? settings.dialogueVoiceName!
    : !isAnnounce && sentence.lang === 'en'
      ? settings.enVoiceName
      : settings.zhVoiceName;
  const tier = inferVoiceTier(voiceName, settings.defaultTier);

  let slidePageNumber: number | undefined;
  let isSlidePageStart = false;
  if (profile.category === 'slides' && profile.announceSlidePage) {
    const currBlock = doc.blocks.find((b) => b.id === sentence.blockId);
    slidePageNumber = currBlock?.pageNumber;
    if (slidePageNumber !== undefined && doc.sentences) {
      const idx = doc.sentences.findIndex((s) => s.id === sentence.id);
      if (idx === 0) {
        isSlidePageStart = true;
      } else if (idx > 0) {
        const prevBlock = doc.blocks.find((b) => b.id === doc.sentences![idx - 1].blockId);
        isSlidePageStart = prevBlock?.pageNumber !== slidePageNumber;
      }
    }
  }

  const languageCode = resolveLanguageCode(sentence, voiceName);
  const rendered = renderSentenceScript(sentence, profile, {
    ssmlEnabled: settings.ssmlEnabled,
    tier,
    slidePageNumber,
    isSlidePageStart,
  });
  if (!rendered.spoken) return null;

  const content = settings.ssmlEnabled
    ? serializeSsml(
        rendered.ssmlNodes ??
          buildRoleSsmlNodes(
            rendered.spoken,
            profile.prosody[sentence.role] ?? DEFAULT_PROSODY_BY_ROLE.body,
            sentence.isBlockEnd
          ),
        tier
      )
    : rendered.spoken;
  const payload: SpeakingPayload = {
    inputType: settings.ssmlEnabled ? 'ssml' : 'text',
    content,
    languageCode,
  };
  if (!payload.content) return null;

  return {
    ...payload,
    voiceName,
    tier,
    cacheKeyInput: `${voiceName}|${settings.ssmlEnabled}|${payload.content}`,
  };
}
