import type {
  DocumentRecord,
  SentenceItem,
  TtsLanguageCode,
  UserSettings,
  VoiceTier,
} from '@reader/shared';
import {
  cleanTextForSpeech,
  expandBibleReferencesForSpeech,
  hasSpeakableContent,
  stripBibleCitationsForSpeech,
} from './cleaner';
import { getEffectiveCategory } from './rule-registry';

export interface SpeakingPayload {
  inputType: 'ssml' | 'text';
  content: string;
  languageCode: TtsLanguageCode;
}

export interface SpeakingPayloadOptions {
  skipBibleCitations?: boolean;
  expandBibleRefs?: boolean;
}

export interface PreparedSentenceSpeech extends SpeakingPayload {
  voiceName: string;
  tier: VoiceTier;
  cacheKeyInput: string;
}

/**
 * 依聲線名稱推斷語音層級（與 server/src/gcp-tts.ts detectVoiceTier 對齊）。
 */
export function inferVoiceTier(voiceName: string, fallback: VoiceTier): VoiceTier {
  const lower = voiceName.toLowerCase();
  if (lower.includes('chirp3-hd') || lower.includes('chirp3_hd') || lower.includes('chirp')) {
    return 'chirp3_hd';
  }
  if (lower.includes('neural2')) return 'neural2';
  if (lower.includes('wavenet')) return 'wavenet';
  return fallback;
}

/**
 * 跳脫 XML 保留字元（& < > " '）。
 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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
  const languageCode = resolveLanguageCode(sentence, voiceName);
  const afterSkip = options?.skipBibleCitations
    ? stripBibleCitationsForSpeech(sentence.text)
    : sentence.text;
  const baseText = options?.expandBibleRefs
    ? expandBibleReferencesForSpeech(afterSkip)
    : afterSkip;
  const cleaned = cleanTextForSpeech(baseText);
  if (!hasSpeakableContent(cleaned)) {
    return {
      inputType: 'text',
      content: '',
      languageCode,
    };
  }

  if (!ssmlEnabled) {
    return {
      inputType: 'text',
      content: cleaned,
      languageCode,
    };
  }

  const escaped = escapeXml(cleaned);
  const supportPitch = tier !== 'chirp3_hd';

  let content: string;
  switch (sentence.role) {
    case 'h1': {
      const prosody = supportPitch
        ? `<prosody rate="92%" pitch="-1st">${escaped}</prosody>`
        : `<prosody rate="92%">${escaped}</prosody>`;
      content = `<speak><break time="400ms"/>${prosody}<break time="650ms"/></speak>`;
      break;
    }
    case 'h2':
    case 'h3': {
      const prosody = supportPitch
        ? `<prosody rate="95%" pitch="-0.5st">${escaped}</prosody>`
        : `<prosody rate="95%">${escaped}</prosody>`;
      content = `<speak><break time="280ms"/>${prosody}<break time="450ms"/></speak>`;
      break;
    }
    case 'quote': {
      content = `<speak><break time="220ms"/><prosody rate="94%">${escaped}</prosody><break time="350ms"/></speak>`;
      break;
    }
    default: {
      content = sentence.isBlockEnd
        ? `<speak>${escaped}<break time="320ms"/></speak>`
        : `<speak>${escaped}</speak>`;
      break;
    }
  }

  return {
    inputType: 'ssml',
    content,
    languageCode,
  };
}

/**
 * 單一朗讀準備入口：判定有效類別、決定是否略過經文出處、清理文字、檢查可唸性、
 * 組裝 SSML／純文字與快取鍵輸入。不可朗讀時回傳 null。
 */
export function prepareSentenceSpeech(
  doc: Pick<DocumentRecord, 'category' | 'pageCategories' | 'blocks'>,
  sentence: SentenceItem,
  settings: Pick<
    UserSettings,
    | 'skipBibleCitations'
    | 'ssmlEnabled'
    | 'zhVoiceName'
    | 'enVoiceName'
    | 'defaultTier'
  >
): PreparedSentenceSpeech | null {
  const isBibleOutline = getEffectiveCategory(doc, sentence.blockId) === 'bible_outline';
  const skipBibleCitations = settings.skipBibleCitations && isBibleOutline;
  const voiceName = sentence.lang === 'en' ? settings.enVoiceName : settings.zhVoiceName;
  const tier = inferVoiceTier(voiceName, settings.defaultTier);
  const payload = buildSpeakingPayload(sentence, voiceName, tier, settings.ssmlEnabled, {
    skipBibleCitations,
    expandBibleRefs: isBibleOutline,
  });
  if (!payload.content) return null;

  return {
    ...payload,
    voiceName,
    tier,
    cacheKeyInput: `${voiceName}|${settings.ssmlEnabled}|${payload.content}`,
  };
}
