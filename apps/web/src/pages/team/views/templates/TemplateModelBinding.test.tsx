// @vitest-environment jsdom

/**
 * 模板模型绑定的展示口径：
 * - 只回显 settings/connection 已启用目录（provider 已启用 + model 已启用）里的模型；
 * - 目录外的绑定（provider 被禁用 / 模型被关闭）按未绑定展示，不露出旧模型名；
 * - 按层 / 按成员微调的下拉选项来自已启用目录，而不是模板自己的模型池。
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FixedTeamMemberSlot } from '@openAwork/shared';
import type { ChatSettingsProvider } from '../../../../utils/chat/chat-session-defaults.js';
import { TemplateLayerRosterEditor } from './TemplateLayerRosterEditor.js';
import { TemplateModelConfigModal } from './TemplateModelConfigModal.js';
import { TemplateModelPoolPicker } from './TemplateModelPoolPicker.js';
import type { ModelCandidate } from './model-assignment.js';

function slot(overrides: Partial<FixedTeamMemberSlot>): FixedTeamMemberSlot {
  const layer = overrides.layer ?? 'reception';
  const specialty = overrides.specialty ?? 'intake';
  return {
    id: overrides.id ?? `${layer}:${specialty}`,
    layer,
    specialty,
    displayName: overrides.displayName ?? '接待官',
    personaKey: `${layer}:${specialty}`,
    toolsets: ['read'],
    required: false,
    ...overrides,
  };
}

const CATALOG: ModelCandidate[] = [
  {
    providerId: 'p-enabled',
    providerName: 'Enabled Provider',
    modelId: 'm-enabled',
    label: 'Enabled Model',
  },
];

afterEach(() => {
  cleanup();
});

describe('TemplateLayerRosterEditor · 模型绑定展示', () => {
  it('绑定模型在已启用目录内时展示 provider 名与模型 label', () => {
    const roster = [slot({ providerId: 'p-enabled', modelId: 'm-enabled' })];
    render(<TemplateLayerRosterEditor roster={roster} editable={false} catalogModels={CATALOG} />);
    expect(screen.getByText('Enabled Provider · Enabled Model')).toBeTruthy();
  });

  it('绑定模型不在已启用目录内（provider 被禁用）时按默认模型展示，不露出旧模型名', () => {
    const roster = [slot({ providerId: 'p-disabled', modelId: 'm-disabled' })];
    render(<TemplateLayerRosterEditor roster={roster} editable={false} catalogModels={CATALOG} />);
    expect(screen.getAllByText('默认模型').length).toBeGreaterThan(0);
    expect(screen.getByText('模型：默认解析')).toBeTruthy();
    expect(screen.queryByText(/m-disabled/)).toBeNull();
  });
});

describe('TemplateModelConfigModal · 模型绑定下拉', () => {
  it('按层 / 按成员微调的下拉选项来自已启用目录，不依赖模板模型池', () => {
    const roster = [slot({ providerId: 'p-disabled', modelId: 'm-disabled' })];
    render(
      <TemplateModelConfigModal
        open
        editable
        roster={roster}
        pool={[]}
        poolCandidates={[]}
        catalogModels={CATALOG}
        strategy="balanced"
        providers={[]}
        catalogLoading={false}
        catalogError={null}
        onReloadCatalog={vi.fn()}
        onChangePool={vi.fn()}
        onChangeStrategy={vi.fn()}
        assigning={false}
        assignReasons={{}}
        onAssign={vi.fn()}
        onClearAssign={vi.fn()}
        onChangeRoster={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 目录里的模型出现在下拉选项中
    expect(screen.getAllByText('Enabled Provider · Enabled Model').length).toBeGreaterThan(0);
    // 目录外的旧绑定不再以选项形式展示
    expect(screen.queryByText(/m-disabled/)).toBeNull();
    // 不再被「模型池为空」阻断微调
    expect(screen.queryByText('勾选模型池后即可在此微调。')).toBeNull();
  });
});

const CHANNELS: ChatSettingsProvider[] = [
  {
    id: 'channel-a',
    name: 'aaa',
    type: 'custom',
    enabled: true,
    defaultModels: [{ id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash', enabled: true }],
  },
  {
    id: 'channel-b',
    name: '自定义渠道',
    type: 'custom',
    enabled: true,
    defaultModels: [{ id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash', enabled: true }],
  },
];

describe('TemplateModelPoolPicker · 按渠道展示候选模型', () => {
  it('同名模型出现在多个渠道时分别列出，并在分组头与候选 chip 上显示渠道名', () => {
    render(
      <TemplateModelPoolPicker
        providers={CHANNELS}
        loading={false}
        error={null}
        editable
        pool={[{ providerId: 'channel-a', modelId: 'deepseek-v4.1-flash' }]}
        onChange={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    // 两个渠道各自一个分组，分组头标注渠道类型
    expect(screen.getAllByText('渠道 · custom').length).toBe(2);
    // 同名模型按渠道分别渲染，chip 文本带渠道名，不合并成一项
    const chips = screen.getAllByRole('button', { name: /deepseek-v4.1-flash/ });
    expect(chips.length).toBe(2);
    expect(chips.some((chip) => (chip.textContent ?? '').includes('aaa'))).toBe(true);
    expect(chips.some((chip) => (chip.textContent ?? '').includes('自定义渠道'))).toBe(true);
  });

  it('勾选一个渠道的同名模型不会误选另一个渠道', () => {
    const onChange = vi.fn();
    render(
      <TemplateModelPoolPicker
        providers={CHANNELS}
        loading={false}
        error={null}
        editable
        pool={[{ providerId: 'channel-a', modelId: 'deepseek-v4.1-flash' }]}
        onChange={onChange}
        onReload={vi.fn()}
      />,
    );

    const other = screen
      .getAllByRole('button', { name: /deepseek-v4\.1-flash/ })
      .find((chip) => (chip.textContent ?? '').includes('自定义渠道'));
    expect(other).toBeTruthy();
    other!.click();

    expect(onChange).toHaveBeenCalledWith([
      { providerId: 'channel-a', modelId: 'deepseek-v4.1-flash' },
      { providerId: 'channel-b', modelId: 'deepseek-v4.1-flash' },
    ]);
  });
});

describe('TemplateLayerRosterEditor · 层模型概览', () => {
  it('整层统一绑定同一模型时，层概览带上渠道名', () => {
    const roster = [slot({ providerId: 'p-enabled', modelId: 'm-enabled' })];
    render(<TemplateLayerRosterEditor roster={roster} editable={false} catalogModels={CATALOG} />);
    expect(screen.getByText('模型：Enabled Provider · Enabled Model')).toBeTruthy();
  });
});
