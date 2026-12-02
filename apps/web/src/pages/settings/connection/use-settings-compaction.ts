import { useCallback, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { createSettingsClient } from '@openAwork/web-client';
import type { SettingsCompactionPolicy } from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';

const DEFAULT_POLICY: SettingsCompactionPolicy = {
  auto: true,
  prune: true,
  recentMessagesKept: 6,
};

interface UseSettingsCompactionInput {
  readonly gatewayUrl: string;
  readonly token: string | null;
}

export interface UseSettingsCompactionResult {
  readonly settings: SettingsCompactionPolicy;
  readonly savedSettings: SettingsCompactionPolicy;
  readonly setSettings: Dispatch<SetStateAction<SettingsCompactionPolicy>>;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly loadError: string | null;
  readonly saveError: string | null;
  readonly loadSettings: () => Promise<void>;
  readonly saveSettings: (override?: SettingsCompactionPolicy) => Promise<void>;
}

function cloneSettings(settings: SettingsCompactionPolicy): SettingsCompactionPolicy {
  return { ...settings };
}

async function runSettingsSave(input: {
  readonly setSaving: (value: boolean) => void;
  readonly setSaveError: (value: string | null) => void;
  readonly onError: (error: unknown) => void;
  readonly run: () => Promise<void>;
}): Promise<void> {
  input.setSaving(true);
  input.setSaveError(null);
  try {
    await input.run();
  } catch (error: unknown) {
    input.onError(error);
  } finally {
    input.setSaving(false);
  }
}

export function useSettingsCompaction({
  gatewayUrl,
  token,
}: UseSettingsCompactionInput): UseSettingsCompactionResult {
  const [settings, setSettings] = useState<SettingsCompactionPolicy>(DEFAULT_POLICY);
  const [savedSettings, setSavedSettings] = useState<SettingsCompactionPolicy>(DEFAULT_POLICY);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await createSettingsClient(gatewayUrl).getCompactionSettings(token);
      const next = cloneSettings({ ...DEFAULT_POLICY, ...response.settings });
      setSettings(next);
      setSavedSettings(next);
    } catch (error: unknown) {
      logger.error('failed to load compaction settings', error);
      setLoadError(error instanceof Error ? error.message : '加载压缩设置失败');
    } finally {
      setLoading(false);
    }
  }, [gatewayUrl, token]);

  const saveSettings = useCallback(
    async (override?: SettingsCompactionPolicy) => {
      if (!token || saving) return;
      const draft = override ?? settings;
      await runSettingsSave({
        setSaving,
        setSaveError,
        onError: (error) => {
          logger.error('failed to save compaction settings', error);
          setSaveError(error instanceof Error ? error.message : '保存压缩设置失败');
        },
        run: async () => {
          const { reserved: _legacyReserved, ...next } = cloneSettings(draft);
          const response = await createSettingsClient(gatewayUrl).putCompactionSettings(
            token,
            next,
          );
          const saved = cloneSettings({ ...DEFAULT_POLICY, ...response.settings });
          setSettings(saved);
          setSavedSettings(saved);
          setSaveError(null);
        },
      });
    },
    [gatewayUrl, saving, settings, token],
  );

  return {
    settings,
    savedSettings,
    setSettings,
    loading,
    saving,
    loadError,
    saveError,
    loadSettings,
    saveSettings,
  };
}
