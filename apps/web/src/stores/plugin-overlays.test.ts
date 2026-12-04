/**
 * 插件挂件的客户端偏好状态回归。
 *
 * 重点锁住三件事：
 *   1. 身份是 `installId:id`（同一插件的多个挂件互不影响）；
 *   2. 启停写穿 localStorage（刷新后仍是关的）；
 *   3. 存储不可用 / 内容损坏时降级为「本次会话内生效」，不抛错。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isOverlayEnabled, pluginOverlayKey, usePluginOverlaysStore } from './plugin-overlays.js';

const STORAGE_KEY = 'openawork:plugin-overlays:disabled';

describe('pluginOverlayKey', () => {
  it('用 installId + id 组成稳定身份', () => {
    expect(pluginOverlayKey({ installId: 'abc', id: 'pet' })).toBe('abc:pet');
  });

  it('同一插件的不同挂件互不冲突', () => {
    expect(pluginOverlayKey({ installId: 'abc', id: 'pet' })).not.toBe(
      pluginOverlayKey({ installId: 'abc', id: 'clock' }),
    );
  });
});

describe('usePluginOverlaysStore', () => {
  beforeEach(() => {
    usePluginOverlaysStore.getState().resetForTest();
    window.localStorage.clear();
  });

  it('applyOverlays 记录描述符并标记 loaded', () => {
    expect(usePluginOverlaysStore.getState().loaded).toBe(false);
    usePluginOverlaysStore.getState().applyOverlays([]);
    expect(usePluginOverlaysStore.getState().loaded).toBe(true);
  });

  it('toggleOverlay 关闭后 isOverlayEnabled 为 false，再切回来为 true', () => {
    const key = pluginOverlayKey({ installId: 'abc', id: 'pet' });
    const overlay = { installId: 'abc', id: 'pet' };

    expect(isOverlayEnabled(overlay, usePluginOverlaysStore.getState().disabled)).toBe(true);

    usePluginOverlaysStore.getState().toggleOverlay(key);
    expect(isOverlayEnabled(overlay, usePluginOverlaysStore.getState().disabled)).toBe(false);

    usePluginOverlaysStore.getState().toggleOverlay(key);
    expect(isOverlayEnabled(overlay, usePluginOverlaysStore.getState().disabled)).toBe(true);
  });

  it('启停写穿 localStorage（刷新后仍是关的）', () => {
    const key = pluginOverlayKey({ installId: 'abc', id: 'pet' });
    usePluginOverlaysStore.getState().toggleOverlay(key);

    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]')).toEqual([key]);
  });

  it('storage 里的内容损坏时按「全部启用」处理，不抛错', async () => {
    window.localStorage.setItem(STORAGE_KEY, '{ not json');
    vi.resetModules();
    const fresh = await import('./plugin-overlays.js');
    expect(fresh.usePluginOverlaysStore.getState().disabled.size).toBe(0);
  });

  it('storage 里混入非字符串项时只保留字符串', async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(['abc:pet', 42, null, { x: 1 }]));
    vi.resetModules();
    const fresh = await import('./plugin-overlays.js');
    expect([...fresh.usePluginOverlaysStore.getState().disabled]).toEqual(['abc:pet']);
  });

  it('写入失败（配额满）时仍在本会话内生效', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    try {
      const key = pluginOverlayKey({ installId: 'abc', id: 'pet' });
      expect(() => usePluginOverlaysStore.getState().toggleOverlay(key)).not.toThrow();
      expect(usePluginOverlaysStore.getState().disabled.has(key)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * `refreshRevision` 是「插件集合变了」的唯一信号。
   *
   * 宿主只在挂载与 token 变化时拉 `/plugins/ui`，而安装 / 卸载 / 重载 / 启停
   * 都不改 token——没有这个版本号，用户装完插件切回页面会看到「列表 active
   * 但页面上什么都没有」，只能整页刷新。
   */
  it('requestRefresh 递增 refreshRevision', () => {
    const before = usePluginOverlaysStore.getState().refreshRevision;
    usePluginOverlaysStore.getState().requestRefresh();
    usePluginOverlaysStore.getState().requestRefresh();
    expect(usePluginOverlaysStore.getState().refreshRevision).toBe(before + 2);
  });

  it('resetForTest 把 refreshRevision 归零', () => {
    usePluginOverlaysStore.getState().requestRefresh();
    usePluginOverlaysStore.getState().resetForTest();
    expect(usePluginOverlaysStore.getState().refreshRevision).toBe(0);
  });
});
