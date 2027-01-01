/**
 * 設定抽屜組裝（S5 section 拆分後）：只做組裝與 manageModal 狀態，
 * 各 section 以 settings 切片＋patch 語意傳遞（架構書 §8.2/§8.3）。
 */
import { useState } from 'react';
import type { VoiceOption } from '../api/client';
import type { PatchSettings, UserSettings } from '../types/settings';
import { Dialog } from './Dialog';
import { AdvancedSection, type SettingsStorageProps } from './settings/AdvancedSection';
import { AppearanceSection } from './settings/AppearanceSection';
import {
  ManageDialogs,
  type SettingsLexiconProps,
  type SettingsTemplatesProps,
} from './settings/ManageDialogs';
import { QuotaSection, type SettingsQuotaProps } from './settings/QuotaSection';
import { AiSection, VoiceSection } from './settings/VoiceSection';

export {
  buildVoiceGroups,
  formatVoiceOptionLabel,
  reconcileVoiceSettings,
  type VoiceOptionGroup,
} from './settings/voice-groups';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  settings: UserSettings;
  onPatch: PatchSettings;
  voices: VoiceOption[];
  quota: SettingsQuotaProps;
  storage: SettingsStorageProps;
  templates: SettingsTemplatesProps;
  lexicon: SettingsLexiconProps;
  onLock: () => void;
}

export function SettingsDrawer({
  open,
  onClose,
  settings,
  onPatch,
  voices,
  quota,
  storage,
  templates,
  lexicon,
  onLock,
}: SettingsDrawerProps) {
  const [manageModal, setManageModal] = useState<'templates' | 'lexicon' | null>(null);

  const handleCloseDrawer = () => {
    setManageModal(null);
    onClose();
  };

  return (
    <>
      <Dialog open={open} onClose={handleCloseDrawer} title="閱讀與語音設定" variant="drawer-right">
        <AppearanceSection settings={settings} onPatch={onPatch} />
        <VoiceSection settings={settings} voices={voices} onPatch={onPatch} />
        <AiSection settings={settings} onPatch={onPatch} />
        <QuotaSection {...quota} />
        <AdvancedSection
          settings={settings}
          onPatch={onPatch}
          storage={storage}
          templateCount={templates.items.length}
          lexiconCount={lexicon.items.length}
          onManage={setManageModal}
          onLock={onLock}
        />
      </Dialog>

      <ManageDialogs
        open={open}
        manageModal={manageModal}
        onCloseManage={() => setManageModal(null)}
        templates={templates}
        lexicon={lexicon}
      />
    </>
  );
}
