import type { SentenceItem, VoiceTier } from '@reader/shared';
import { cleanTextForSpeech, stripBibleCitationsForSpeech } from './cleaner';

export interface SpeakingPayload {
  inputType: 'ssml' | 'text';
  content: string;
  languageCode: 'cmn-TW' | 'en-US';
}

export interface SpeakingPayloadOptions {
  skipBibleCitations?: boolean;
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
): 'cmn-TW' | 'en-US' {
  if (voiceName.startsWith('cmn-TW')) return 'cmn-TW';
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
  const baseText = options?.skipBibleCitations
    ? stripBibleCitationsForSpeech(sentence.text)
    : sentence.text;
  const cleaned = cleanTextForSpeech(baseText);
  if (!cleaned) {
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
