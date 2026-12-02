// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SettingsCompactionPolicy } from '@openAwork/web-client';
import { CompactionSettingsSection } from './compaction-settings-section.js';
import { useSettingsCompaction } from './use-settings-compaction.js';

const { getCompactionSettings, putCompactionSettings } = vi.hoisted(() => ({
  getCompactionSettings: vi.fn(),
  putCompactionSettings: vi.fn(),
}));

vi.mock('@openAwork/web-client', async (original) => ({
  ...(await original<typeof import('@openAwork/web-client')>()),
  createSettingsClient: () => ({ getCompactionSettings, putCompactionSettings }),
}));

const defaultSettings: SettingsCompactionPolicy = {
  auto: true,
  prune: true,
  recentMessagesKept: 6,
};

beforeEach(() => {
  vi.clearAllMocks();
  getCompactionSettings.mockResolvedValue({ settings: defaultSettings });
  putCompactionSettings.mockImplementation(async (_token, settings) => ({ settings }));
});

afterEach(cleanup);

it('读取设置、保存编辑值并提交新的压缩策略', async () => {
  const { result } = renderHook(() =>
    useSettingsCompaction({ gatewayUrl: 'http://gateway.test', token: 'token-1' }),
  );

  await act(async () => result.current.loadSettings());
  expect(getCompactionSettings).toHaveBeenCalledWith('token-1');

  const changed: SettingsCompactionPolicy = { ...defaultSettings, buffer: '20%', auto: false };
  act(() => result.current.setSettings(changed));
  await act(async () => result.current.saveSettings());

  expect(putCompactionSettings).toHaveBeenCalledWith('token-1', changed);
  expect(result.current.savedSettings).toEqual(changed);
  expect(result.current.saveError).toBeNull();
});

it('读取失败时保留默认草稿并报告错误；保存失败时不吞掉草稿', async () => {
  getCompactionSettings.mockRejectedValueOnce(new Error('网关不可用'));
  const { result } = renderHook(() =>
    useSettingsCompaction({ gatewayUrl: 'http://gateway.test', token: 'token-1' }),
  );
  await act(async () => result.current.loadSettings());
  expect(result.current.loadError).toBe('网关不可用');

  const draft = { ...defaultSettings, buffer: 24000 };
  act(() => result.current.setSettings(draft));
  putCompactionSettings.mockRejectedValueOnce(new Error('保存失败'));
  await act(async () => result.current.saveSettings());
  expect(result.current.saveError).toBe('保存失败');
  expect(result.current.settings).toEqual(draft);
});

it('设置面板校验缓冲输入、展示状态并启用保存', async () => {
  const view = render(
    <CompactionSettingsSection
      settings={defaultSettings}
      savedSettings={defaultSettings}
      loading={false}
      saving={false}
      loadError={null}
      saveError={null}
      onChange={vi.fn()}
      onSave={vi.fn()}
    />,
  );
  expect((view.getByText('保存压缩设置') as HTMLButtonElement).disabled).toBe(true);

  const onChange = vi.fn();
  view.rerender(
    <CompactionSettingsSection
      settings={defaultSettings}
      savedSettings={defaultSettings}
      loading={false}
      saving={false}
      loadError="加载失败"
      saveError={null}
      onChange={onChange}
      onSave={vi.fn()}
    />,
  );
  expect(view.getByRole('alert').textContent).toContain('加载失败');
  fireEvent.change(view.getByLabelText('压缩预留余量'), { target: { value: '20%' } });
  expect(onChange).toHaveBeenCalledWith({ ...defaultSettings, buffer: '20%' });

  const saving = vi.fn();
  view.rerender(
    <CompactionSettingsSection
      settings={{ ...defaultSettings, buffer: '20%' }}
      savedSettings={defaultSettings}
      loading={false}
      saving={false}
      loadError={null}
      saveError="保存失败"
      onChange={onChange}
      onSave={saving}
    />,
  );
  expect((view.getByText('保存压缩设置') as HTMLButtonElement).disabled).toBe(false);
  expect(view.getByRole('alert').textContent).toContain('保存失败');
  fireEvent.click(view.getByText('保存压缩设置'));
  await waitFor(() => expect(saving).toHaveBeenCalledOnce());
});
