/**
 * 聲線分組與 reconcile（S5 自 SettingsDrawer 拆出，純函數）。
 */
import type { VoiceTier } from '@reader/shared';
import type { UserSettings } from '../../types/settings';
import type { VoiceOption } from '../../api/client';

const TIER_ORDER: readonly VoiceTier[] = ['wavenet', 'neural2', 'chirp3_hd'];

export const TIER_LABELS: Record<VoiceTier, string> = {
  wavenet: 'WaveNet（基本）',
  neural2: 'Neural2（進階）',
  chirp3_hd: 'Chirp 3（最自然）',
};

const CURATED_CHIRP3_SUFFIXES = [
  'Aoede',
  'Kore',
  'Leda',
  'Charon',
  'Orus',
  'Iapetus',
] as const;

const FALLBACK_VOICES: readonly VoiceOption[] = [
  { name: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'cmn-TW-Wavenet-B', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-TW-Wavenet-C', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'en-US-Wavenet-D', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'en-US-Wavenet-F', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'en-US-Neural2-D', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'MALE' },
  { name: 'en-US-Neural2-F', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'FEMALE' },
  { name: 'en-US-Chirp3-HD-Aoede', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
  { name: 'en-US-Chirp3-HD-Charon', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'MALE' },
];

export interface VoiceOptionGroup {
  label: string;
  voices: VoiceOption[];
}

export function formatVoiceOptionLabel(
  voice: Pick<VoiceOption, 'name' | 'ssmlGender'>,
): string {
  if (voice.ssmlGender === 'FEMALE') return `${voice.name}（女）`;
  if (voice.ssmlGender === 'MALE') return `${voice.name}（男）`;
  return voice.name;
}

function curateChirp3(list: VoiceOption[]): VoiceOption[] {
  const picked: VoiceOption[] = [];
  for (const suffix of CURATED_CHIRP3_SUFFIXES) {
    const match = list.find((v) => v.name.endsWith(`-${suffix}`));
    if (match) picked.push(match);
  }
  return picked.length > 0 ? picked : list.slice(0, 6);
}

export function buildVoiceGroups(
  voices: VoiceOption[],
  lang: 'zh' | 'en-US',
): VoiceOptionGroup[] {
  if (lang === 'en-US') {
    const raw = voices.filter((v) => v.languageCode === 'en-US');
    const source =
      raw.length > 0 ? raw : FALLBACK_VOICES.filter((v) => v.languageCode === 'en-US');
    return TIER_ORDER.map((tier) => {
      const matched = source.filter((v) => v.tier === tier);
      return {
        label: TIER_LABELS[tier],
        voices: tier === 'chirp3_hd' ? curateChirp3(matched) : matched,
      };
    }).filter((g) => g.voices.length > 0);
  }

  const rawZh = voices.filter(
    (v) => v.languageCode === 'cmn-TW' || v.languageCode === 'cmn-CN',
  );
  const source =
    rawZh.length > 0
      ? rawZh
      : FALLBACK_VOICES.filter(
          (v) => v.languageCode === 'cmn-TW' || v.languageCode === 'cmn-CN',
        );
  const locales: Array<{ code: 'cmn-TW' | 'cmn-CN'; label: string }> = [
    { code: 'cmn-TW', label: '繁體中文' },
    { code: 'cmn-CN', label: '簡體中文' },
  ];
  const groups: VoiceOptionGroup[] = [];
  for (const loc of locales) {
    const byLoc = source.filter((v) => v.languageCode === loc.code);
    for (const tier of TIER_ORDER) {
      if (loc.code === 'cmn-CN' && tier === 'wavenet') continue;
      const matched = byLoc.filter((v) => v.tier === tier);
      if (matched.length === 0) continue;
      groups.push({
        label: `${loc.label}・${TIER_LABELS[tier]}`,
        voices: tier === 'chirp3_hd' ? curateChirp3(matched) : matched,
      });
    }
  }
  return groups;
}

export function reconcileVoiceSettings(
  settings: UserSettings,
  voices: VoiceOption[],
): UserSettings {
  if (voices.length === 0) return settings;
  const zhOptions = buildVoiceGroups(voices, 'zh').flatMap((g) =>
    g.voices.map((v) => v.name),
  );
  const enOptions = buildVoiceGroups(voices, 'en-US').flatMap((g) =>
    g.voices.map((v) => v.name),
  );
  const nextZh =
    zhOptions.length > 0 && !zhOptions.includes(settings.zhVoiceName)
      ? zhOptions[0]
      : settings.zhVoiceName;
  const nextEn =
    enOptions.length > 0 && !enOptions.includes(settings.enVoiceName)
      ? enOptions[0]
      : settings.enVoiceName;
  const nextZhDialogue =
    settings.zhDialogueVoiceName && !zhOptions.includes(settings.zhDialogueVoiceName)
      ? ''
      : settings.zhDialogueVoiceName;
  const nextEnDialogue =
    settings.enDialogueVoiceName && !enOptions.includes(settings.enDialogueVoiceName)
      ? ''
      : settings.enDialogueVoiceName;
  if (
    nextZh === settings.zhVoiceName &&
    nextEn === settings.enVoiceName &&
    nextZhDialogue === settings.zhDialogueVoiceName &&
    nextEnDialogue === settings.enDialogueVoiceName
  ) {
    return settings;
  }
  return {
    ...settings,
    zhVoiceName: nextZh,
    enVoiceName: nextEn,
    zhDialogueVoiceName: nextZhDialogue,
    enDialogueVoiceName: nextEnDialogue,
  };
}
