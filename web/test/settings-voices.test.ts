// S10 測試依模組拆分（P27）：原 core.test.ts 之「設定與聲線（settings / voice groups / 選項註冊表）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
} from '../src/types/settings';
import type { VoiceOption } from '../src/api/client';
import {
  buildVoiceGroups,
  formatVoiceOptionLabel,
  reconcileVoiceSettings,
} from '../src/components/SettingsDrawer';
import { fillSettingsDefaults } from '../src/adapters/db';
import {
  getApplicableReadingOptions,
  getDisplayHeadingLevel,
  getReadingOption,
  getSettingsReadingOptions,
} from '../src/core/speech';

describe('設定與聲線（settings / voice groups / 選項註冊表）', () => {
  it('buildVoiceGroups、formatVoiceOptionLabel 與 reconcileVoiceSettings 依語系與等級分組並標註性別', () => {
    const gcpVoices: VoiceOption[] = [
      { name: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'FEMALE' },
      { name: 'cmn-TW-Wavenet-B', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Wavenet-A', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Achernar', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Aoede', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Kore', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Leda', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Charon', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Orus', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Iapetus', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Zubenelgenubi', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'en-US-Wavenet-D', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'MALE' },
      { name: 'en-US-Neural2-D', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'MALE' },
      { name: 'en-US-Chirp3-HD-Achernar', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'en-US-Chirp3-HD-Aoede', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'en-US-Chirp3-HD-Charon', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'MALE' },
    ];

    expect(formatVoiceOptionLabel(gcpVoices[0])).toBe('cmn-TW-Wavenet-A（女）');
    expect(formatVoiceOptionLabel(gcpVoices[1])).toBe('cmn-TW-Wavenet-B（男）');

    const zhGroups = buildVoiceGroups(gcpVoices, 'zh');
    expect(zhGroups.map((g) => g.label)).toEqual([
      '繁體中文・WaveNet（基本）',
      '簡體中文・Chirp 3（最自然）',
    ]);
    expect(zhGroups[1].voices.map((v) => v.name)).toEqual([
      'cmn-CN-Chirp3-HD-Aoede',
      'cmn-CN-Chirp3-HD-Kore',
      'cmn-CN-Chirp3-HD-Leda',
      'cmn-CN-Chirp3-HD-Charon',
      'cmn-CN-Chirp3-HD-Orus',
      'cmn-CN-Chirp3-HD-Iapetus',
    ]);

    const enGroups = buildVoiceGroups(gcpVoices, 'en-US');
    expect(enGroups.map((g) => g.label)).toEqual([
      'WaveNet（基本）',
      'Neural2（進階）',
      'Chirp 3（最自然）',
    ]);
    expect(enGroups[2].voices.map((v) => v.name)).toEqual([
      'en-US-Chirp3-HD-Aoede',
      'en-US-Chirp3-HD-Charon',
    ]);

    // 離線空清單時僅提供繁中 WaveNet 備援，且不得出現簡中 WaveNet 或不存在的 cmn-TW Neural2／Chirp 3 假聲線
    const fallbackZh = buildVoiceGroups([], 'zh');
    expect(fallbackZh.map((g) => g.label)).toEqual(['繁體中文・WaveNet（基本）']);
    expect(formatVoiceOptionLabel(fallbackZh[0].voices[0])).toBe('cmn-TW-Wavenet-A（女）');
    const fallbackZhNames = fallbackZh.flatMap((g) => g.voices.map((v) => v.name));
    expect(fallbackZhNames).not.toContain('cmn-TW-Neural2-A');
    expect(fallbackZhNames).not.toContain('cmn-TW-Chirp3-HD-Aoede');

    // 自動修正已存進 IndexedDB 的無效 cmn-TW-Neural2-A，同時保留有效 en-US-Neural2-D
    const broken = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-TW-Neural2-A',
      enVoiceName: 'en-US-Neural2-D',
    };
    const fixed = reconcileVoiceSettings(broken, gcpVoices);
    expect(fixed.zhVoiceName).toBe('cmn-TW-Wavenet-A');
    expect(fixed.enVoiceName).toBe('en-US-Neural2-D');
    expect(reconcileVoiceSettings(fixed, gcpVoices)).toBe(fixed);

    // 保留精選 cmn-CN-Chirp3-HD-Aoede，校正被刪減的 cmn-CN-Chirp3-HD-Achernar
    const chosenCn = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Chirp3-HD-Aoede',
      enVoiceName: 'en-US-Chirp3-HD-Aoede',
    };
    expect(reconcileVoiceSettings(chosenCn, gcpVoices)).toBe(chosenCn);

    const removedCn = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Chirp3-HD-Achernar',
      enVoiceName: 'en-US-Chirp3-HD-Aoede',
    };
    expect(reconcileVoiceSettings(removedCn, gcpVoices).zhVoiceName).toBe('cmn-TW-Wavenet-A');

    // 已存的簡中 WaveNet 自動校正回繁中 WaveNet
    const removedCnWavenet = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Wavenet-A',
      enVoiceName: 'en-US-Wavenet-D',
    };
    expect(reconcileVoiceSettings(removedCnWavenet, gcpVoices).zhVoiceName).toBe('cmn-TW-Wavenet-A');
  });

  it('設定只補缺省（fillSettingsDefaults，Q-19）與選項註冊表（getApplicableReadingOptions / getSettingsReadingOptions）', () => {
    // 1. 已存值永不覆蓋（含 false）；缺漏欄位與 readingOptions 逐鍵補預設；版號從 1 重起
    const filled = fillSettingsDefaults({
      skipBibleCitations: true,
      readingOptions: {
        'reading.preset': 'verses_only',
        'bible.expandRefs': false,
        'speech.normalize': false,
        'speech.lexicon': false,
        'prose.dialogueProsody': false,
      },
    });
    expect(filled.settingsVersion).toBe(1);
    expect(filled.readingOptions['reading.preset']).toBe('verses_only');
    expect(filled.readingOptions['bible.expandRefs']).toBe(false);
    expect(filled.readingOptions['speech.normalize']).toBe(false);
    expect(filled.readingOptions['speech.lexicon']).toBe(false);
    expect(filled.readingOptions['prose.dialogueProsody']).toBe(false);
    expect(filled.skipBibleCitations).toBe(true);
    expect(filled.fontSizePx).toBe(DEFAULT_SETTINGS.fontSizePx);
    expect(getReadingOption(filled, 'bible.skipCitations')).toBe(true);

    // 1b. 已存 'bible.skipCitations': false 不被補缺省覆蓋；缺省時依類別預設
    const filledFalse = fillSettingsDefaults({
      skipBibleCitations: false,
      readingOptions: { 'bible.skipCitations': false },
    });
    expect(filledFalse.settingsVersion).toBe(1);
    expect(filledFalse.readingOptions['bible.skipCitations']).toBe(false);
    expect(getReadingOption(filledFalse, 'bible.skipCitations', 'bible_outline')).toBe(false);
    expect(getReadingOption(DEFAULT_SETTINGS, 'bible.skipCitations', 'bible_outline')).toBe(true);
    expect(getReadingOption(DEFAULT_SETTINGS, 'bible.skipCitations', 'prose')).toBe(false);

    // 2. 使用者手動關閉文字處理與行內出處略過 → 補缺省不覆蓋
    const custom = fillSettingsDefaults({
      settingsVersion: 1,
      skipBibleCitations: false,
      readingOptions: {
        'bible.skipCitations': false,
        'bible.expandRefs': false,
        'speech.normalize': false,
      },
    });
    expect(custom.readingOptions['bible.skipCitations']).toBe(false);
    expect(custom.readingOptions['bible.expandRefs']).toBe(false);
    expect(custom.readingOptions['speech.normalize']).toBe(false);
    expect(custom.skipBibleCitations).toBe(false);
    expect(getReadingOption(custom, 'bible.skipCitations', 'bible_outline')).toBe(false);

    // 2b. 朗讀範圍「精讀」選項需清楚標示略過項目
    const presetOpt = getApplicableReadingOptions({ category: 'prose' }).find(
      (o) => o.id === 'reading.preset'
    );
    expect(presetOpt?.choices?.find((c) => c.value === 'focused')?.label).toBe(
      '精讀（略過圖表、附註、程式碼）'
    );

    // 3. 動態閱讀頁選項查詢：只含通用與類別專屬，文字處理與角色朗讀改由設定頁管理
    expect(getApplicableReadingOptions({ category: 'prose' }).map((o) => o.id)).toEqual([
      'reading.preset',
    ]);
    expect(
      getApplicableReadingOptions({ category: 'bible_outline' }).map((o) => o.id)
    ).toEqual([
      'reading.preset',
      'bible.headingStyle',
      'role.verse',
      'bible.skipCitations',
    ]);
    expect(
      getApplicableReadingOptions({
        category: 'prose',
        pageCategories: { 1: 'prose', 2: 'bible_outline' },
      }).map((o) => o.id)
    ).toEqual([
      'reading.preset',
      'bible.headingStyle',
      'role.verse',
      'bible.skipCitations',
    ]);
    expect(getSettingsReadingOptions('settings-text').map((o) => o.id)).toEqual([
      'prose.dialogueProsody',
      'speech.normalize',
      'speech.lexicon',
      'speech.twLocalization',
      'bible.expandRefs',
    ]);
    expect(getSettingsReadingOptions('settings-role').map((o) => o.id)).toEqual([
      'role.caption',
      'role.footnote',
      'role.code',
      'role.sidenote',
      'role.meta',
    ]);
  });

  it('getDisplayHeadingLevel：heading 對應 L1–L6，numbered 往後延一位對應 L2–L6（L6 夾限為 6）', () => {
    expect([1, 2, 3, 4, 5, 6].map((level) => getDisplayHeadingLevel({ role: 'heading', level }))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect([1, 2, 3, 4, 5, 6].map((level) => getDisplayHeadingLevel({ role: 'numbered', level }))).toEqual([
      2, 3, 4, 5, 6, 6,
    ]);
    expect(getDisplayHeadingLevel({ role: 'numbered' })).toBe(2);
  });
});
