/**
 * 插件界面挂件的客户端状态。
 *
 * 职责边界：这里只保存「网关投影回来的描述符」与「用户逐个启停的偏好」。
 * 状态判定（idle / thinking / waiting / error）在 `plugin-overlay-state.ts`，
 * 渲染与拖拽在 `PluginOverlayHost.tsx`。
 *
 * 启停偏好存 `localStorage`：它是纯本机界面偏好，不该占用服务端配置。
 * 读写失败（隐私模式 / 配额满）一律降级为「本次会话内生效」，不阻断主流程。
 */

import { create } from 'zustand';
import type { PluginUiOverlay } from '@openAwork/web-client';

const DISABLED_STORAGE_KEY = 'openawork:plugin-overlays:disabled';

/** 稳定身份：同一个插件可以声明多个 overlay。 */
export function pluginOverlayKey(overlay: Pick<PluginUiOverlay, 'installId' | 'id'>): string {
  return `${overlay.installId}:${overlay.id}`;
}

function readDisabledKeys(): ReadonlySet<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISABLED_STORAGE_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === 'string'));
  } catch {
    return new Set();
  }
}

function writeDisabledKeys(keys: ReadonlySet<string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DISABLED_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // 纯偏好写入失败不值得打扰用户：本次会话内仍然生效。
  }
}

export interface PluginOverlaysState {
  readonly overlays: readonly PluginUiOverlay[];
  /** 是否已经完成过一次拉取（用于区分「还没拉」与「拉到了空」）。 */
  readonly loaded: boolean;
  readonly disabled: ReadonlySet<string>;
  /**
   * 「插件集合可能变了」的版本号，每次 +1 让宿主重新拉一次描述符。
   *
   * **为什么需要显式通道**：描述符只在挂载与 token 变化时拉取，而安装 / 卸载 /
   * 重载 / 启停都不改 token。没有这个版本号时，用户在设置页装完插件切回聊天页，
   * 挂件**永远不会出现**（前端不知道要重拉，只有整页刷新才行）。现场就是
   * 「装上了、插件显示 active，但页面上什么都没有」。
   *
   * 不要改成「宿主定时轮询」：插件变更是低频动作，轮询会让空闲页面每 30s 发一次
   * 无意义请求，而真正的信号（用户刚做完操作）本来就是现成的。
   */
  readonly refreshRevision: number;
  applyOverlays(overlays: readonly PluginUiOverlay[]): void;
  /** 请求宿主重新拉取描述符（装 / 卸 / 重载 / 启停成功后调用）。 */
  requestRefresh(): void;
  toggleOverlay(key: string): void;
  resetForTest(): void;
}

export const usePluginOverlaysStore = create<PluginOverlaysState>((set, get) => ({
  overlays: [],
  loaded: false,
  disabled: readDisabledKeys(),
  refreshRevision: 0,

  applyOverlays: (overlays) => set({ overlays, loaded: true }),

  requestRefresh: () => set((state) => ({ refreshRevision: state.refreshRevision + 1 })),

  toggleOverlay: (key) => {
    const next = new Set(get().disabled);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    writeDisabledKeys(next);
    set({ disabled: next });
  },

  resetForTest: () => set({ overlays: [], loaded: false, disabled: new Set(), refreshRevision: 0 }),
}));

/** 该 overlay 当前是否应该渲染。 */
export function isOverlayEnabled(
  overlay: Pick<PluginUiOverlay, 'installId' | 'id'>,
  disabled: ReadonlySet<string>,
): boolean {
  return !disabled.has(pluginOverlayKey(overlay));
}
