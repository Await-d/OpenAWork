import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySettingsPanel } from './memory-settings-panel.js';
import type { MemorySettings } from './memory-types.js';

afterEach(cleanup);
const settings: MemorySettings = {
  enabled: true,
  autoExtract: true,
  maxTokenBudget: 2000,
  minConfidence: 0.3,
  autoWriteMinConfidence: 0.65,
  reviewLowConfidence: true,
};
describe('语义整理设置', () => {
  it('旧设置缺省关闭，并在开启前展示费用和确认边界', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={settings}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    const toggle = screen.getByLabelText('切换模型语义整理');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/可能产生 API 费用/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(updateSettings).toHaveBeenCalledWith({ semanticMaintenance: true });
  });
  it('关闭只提交false，不改变已有确认门设置', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={{ ...settings, semanticMaintenance: true }}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    fireEvent.click(screen.getByLabelText('切换模型语义整理'));
    expect(updateSettings).toHaveBeenCalledWith({ semanticMaintenance: false });
  });
});

describe('候选入队阈值与低置信队列设置', () => {
  it('阈值文案说明现在没有自动写入，且不再出现旧标题', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={settings}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    expect(screen.getByText('候选入队阈值')).toBeTruthy();
    expect(screen.getByText(/低于该值的候选不会被自动写入（现在没有自动写入）/)).toBeTruthy();
    expect(screen.queryByText('候选置信度阈值')).toBeNull();
  });

  it('修改阈值仍提交 autoWriteMinConfidence，键名不变', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={settings}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    fireEvent.change(screen.getByLabelText('候选入队阈值'), { target: { value: '0.8' } });
    expect(updateSettings).toHaveBeenCalledWith({ autoWriteMinConfidence: 0.8 });
  });

  it('「低置信仍进确认队列」说明关闭时直接丢弃，切换仍提交 reviewLowConfidence', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={settings}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    const toggle = screen.getByLabelText('切换低置信仍进确认队列');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/关闭时，低于阈值的候选直接丢弃/)).toBeTruthy();
    expect(screen.queryByText('保留低置信候选')).toBeNull();
    fireEvent.click(toggle);
    expect(updateSettings).toHaveBeenCalledWith({ reviewLowConfidence: false });
  });
});

describe('低风险整理自动应用设置', () => {
  it('缺省关闭，并说明只覆盖合并与归档、冲突仍需确认', () => {
    const updateSettings = vi.fn(async () => undefined);
    render(
      <MemorySettingsPanel
        settings={settings}
        settingsStatus="loaded"
        updateSettings={updateSettings}
      />,
    );
    const toggle = screen.getByLabelText('切换低风险整理自动应用');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/归档会直接生效（可回滚）/)).toBeTruthy();
    expect(screen.getByText(/冲突与删除仍需你确认/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(updateSettings).toHaveBeenCalledWith({ autoApplySafeMaintenance: true });
  });
});
