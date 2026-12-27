/**
 * team-studio · 生产页面上的 `window.TeamStudio` 调试 / 自动化 API。
 *
 * 多实例（office tab + 全屏浮层）按挂载顺序入栈，栈顶实例暴露到 window；
 * 卸载时自动回退到上一个实例，避免全屏关闭后 API 仍指向已销毁控制器。
 */

import type { CameraPresetName, StudioCameraViewInput } from './camera.js';
import type {
  StudioAgent,
  StudioCapabilities,
  StudioParams,
  StudioPassInfo,
  StudioQualityKey,
  StudioStateSnapshot,
} from './types.js';

export interface TeamStudioGlobalApi {
  setParams(partial: Partial<StudioParams>): StudioParams;
  getParams(): StudioParams;
  getCapabilities(): StudioCapabilities | null;
  getState(): StudioStateSnapshot;
  getPasses(): StudioPassInfo[];
  getAgents(): StudioAgent[];
  selectAgent(id: string | null, opts?: { focus?: boolean }): void;
  focusAgent(id: string): boolean;
  clearSelection(): void;
  setCameraPreset(name: CameraPresetName): boolean;
  setCamera(view: StudioCameraViewInput): boolean;
  resetCamera(opts?: { immediate?: boolean }): void;
  setAutoOrbit(on: boolean): boolean;
  setQuality(q: StudioQualityKey): StudioQualityKey;
  setComparing(on: boolean): boolean;
  screenshot(): void;
  togglePanel(which: 'roster' | 'lab', visible?: boolean): void;
  switchTab(name: 'effects' | 'fbo' | 'perf'): void;
  openTech(): void;
  closeTech(): void;
  resetParams(): StudioParams;
  resetAll(): void;
}

interface GlobalWindow {
  TeamStudio?: TeamStudioGlobalApi;
}

const apiStack: TeamStudioGlobalApi[] = [];

function syncWindowApi(): void {
  if (typeof window === 'undefined') return;
  const win = window as unknown as GlobalWindow;
  const top = apiStack[apiStack.length - 1];
  if (top) win.TeamStudio = top;
  else delete win.TeamStudio;
}

export function registerTeamStudioApi(api: TeamStudioGlobalApi): () => void {
  apiStack.push(api);
  syncWindowApi();
  return () => {
    const idx = apiStack.indexOf(api);
    if (idx >= 0) apiStack.splice(idx, 1);
    syncWindowApi();
  };
}
