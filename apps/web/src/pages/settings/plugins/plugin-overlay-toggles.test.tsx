/**
 * 插件「界面挂件」开关组（`plugin-overlay-toggles.tsx`）。
 *
 * 这块 UI 的存在理由见组件文件头：`toggleOverlay` 若没有调用方，用户唯一的
 * 关闭方式就只剩「停用整个插件」或手改 localStorage。
 *
 * 锁住四条语义：
 *   1. 还没拉到描述符（`loaded === false`）时不渲染——「没有挂件」与「还没拉」
 *      在 UI 上必须区分，否则用户会以为该插件本来就没有挂件；
 *   2. 该 `installId` 没有挂件时不渲染（含插件已停用：网关只聚合已启用插件）；
 *   3. 勾选状态只从 store 读，取消勾选写穿 localStorage；
 *   4. 同一插件多个挂件各自独立。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PluginUiOverlay } from '@openAwork/web-client';
import { PluginOverlayToggles } from './plugin-overlay-toggles.js';
import { usePluginOverlaysStore } from '../../../stores/plugin-overlays.js';

const STORAGE_KEY = 'openawork:plugin-overlays:disabled';

function makeOverlay(patch: Partial<PluginUiOverlay> = {}): PluginUiOverlay {
  return {
    installId: 'inst-1',
    pluginId: 'plugin-pet',
    pluginName: '示例宠物',
    id: 'pet',
    label: '示例宠物',
    kind: 'image',
    anchor: 'bottom-right',
    size: { width: 96, height: 96 },
    interaction: { draggable: true, clickBubble: false },
    states: { idle: { url: '/plugins/inst-1/assets/idle.png', loop: false } },
    ...patch,
  };
}

function rows(): NodeListOf<HTMLElement> {
  return document.querySelectorAll<HTMLElement>('[data-tpp-overlay]');
}

function checkboxFor(key: string): HTMLInputElement {
  const row = document.querySelector<HTMLElement>(`[data-tpp-overlay="${key}"]`);
  const input = row?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`找不到 ${key} 的 checkbox`);
  return input;
}

beforeEach(() => {
  usePluginOverlaysStore.getState().resetForTest();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('PluginOverlayToggles', () => {
  it('描述符还没拉回来时不渲染', () => {
    // loaded 仍为 false（resetForTest 后就是初始态）。
    render(<PluginOverlayToggles installId="inst-1" />);
    expect(rows()).toHaveLength(0);
  });

  it('该插件没有挂件时不渲染（不留空标题）', () => {
    usePluginOverlaysStore.getState().applyOverlays([makeOverlay({ installId: 'other' })]);
    render(<PluginOverlayToggles installId="inst-1" />);
    expect(rows()).toHaveLength(0);
    expect(screen.queryByText('界面挂件')).toBeNull();
  });

  it('有挂件时渲染开关，默认全部启用', () => {
    usePluginOverlaysStore.getState().applyOverlays([makeOverlay()]);
    render(<PluginOverlayToggles installId="inst-1" />);

    expect(screen.getByText('界面挂件')).toBeTruthy();
    expect(rows()).toHaveLength(1);
    const input = checkboxFor('inst-1:pet');
    expect(input.checked).toBe(true);
    expect(
      document
        .querySelector('[data-tpp-overlay="inst-1:pet"]')
        ?.getAttribute('data-tpp-overlay-enabled'),
    ).toBe('true');
  });

  it('取消勾选写穿 store 与 localStorage，再勾回来恢复', () => {
    usePluginOverlaysStore.getState().applyOverlays([makeOverlay()]);
    render(<PluginOverlayToggles installId="inst-1" />);

    fireEvent.click(checkboxFor('inst-1:pet'));

    expect(usePluginOverlaysStore.getState().disabled.has('inst-1:pet')).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]')).toEqual(['inst-1:pet']);
    expect(checkboxFor('inst-1:pet').checked).toBe(false);

    fireEvent.click(checkboxFor('inst-1:pet'));

    expect(usePluginOverlaysStore.getState().disabled.size).toBe(0);
    expect(checkboxFor('inst-1:pet').checked).toBe(true);
  });

  it('同一插件的多个挂件各自独立', () => {
    usePluginOverlaysStore
      .getState()
      .applyOverlays([makeOverlay(), makeOverlay({ id: 'clock', label: '时钟', kind: 'sprite' })]);
    render(<PluginOverlayToggles installId="inst-1" />);

    expect(rows()).toHaveLength(2);

    fireEvent.click(checkboxFor('inst-1:clock'));

    expect(checkboxFor('inst-1:clock').checked).toBe(false);
    // 另一个不受影响。
    expect(checkboxFor('inst-1:pet').checked).toBe(true);
  });

  it('只渲染属于该 installId 的挂件', () => {
    usePluginOverlaysStore
      .getState()
      .applyOverlays([
        makeOverlay(),
        makeOverlay({ installId: 'inst-2', pluginId: 'other', id: 'pet', label: '别人的宠物' }),
      ]);
    render(<PluginOverlayToggles installId="inst-1" />);

    expect(rows()).toHaveLength(1);
    expect(document.querySelector('[data-tpp-overlay="inst-2:pet"]')).toBeNull();
  });
});
