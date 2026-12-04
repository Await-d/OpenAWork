/**
 * 单个插件的「界面挂件」开关组。
 *
 * **为什么必须有这块 UI**：挂件装上后默认常驻在页面右下角（`PluginOverlayHost`
 * 挂在 `App.tsx` 根，全站可见）。若 `usePluginOverlaysStore.toggleOverlay` 没有
 * 任何调用方，用户唯一的关闭方式就只剩「停用整个插件」或手改 localStorage ——
 * 前者连插件的工具一起失去，后者普通用户不知道那个键。方案的安全边界里明确写了
 * 「遮挡 UI → 尺寸夹取 + z-index 上限 + **用户可关闭**」。
 *
 * 数据来源是 `GET /plugins/ui` 的描述符（`PluginOverlayHost` 在全站根部已拉过
 * 一次），这里只按 `installId` 过滤，**不重复请求**——两处各自拉一次会让「谁的
 * 快照更新」变成一个新的不一致源。
 *
 * 三条不变量：
 *   1. **`loaded === false` 时不渲染**：还没拉到就说「没有挂件」是误导。
 *   2. **没有该插件的挂件时不渲染**（含插件已停用——网关只聚合已启用插件的
 *      挂件，停用后描述符自然消失），不留一个空标题。
 *   3. 开关状态**只从 store 读**，不在本地留副本：`toggleOverlay` 已负责写穿
 *      localStorage 并更新 store，本地再存一份就会与 `PluginOverlayHost` 的
 *      过滤结果分叉。
 */

import type { ReactElement } from 'react';
import {
  isOverlayEnabled,
  pluginOverlayKey,
  usePluginOverlaysStore,
} from '../../../stores/plugin-overlays.js';

export interface PluginOverlayTogglesProps {
  readonly installId: string;
}

export function PluginOverlayToggles({
  installId,
}: PluginOverlayTogglesProps): ReactElement | null {
  const overlays = usePluginOverlaysStore((s) => s.overlays);
  const loaded = usePluginOverlaysStore((s) => s.loaded);
  const disabled = usePluginOverlaysStore((s) => s.disabled);
  const toggleOverlay = usePluginOverlaysStore((s) => s.toggleOverlay);

  if (!loaded) return null;

  const mine = overlays.filter((overlay) => overlay.installId === installId);
  if (mine.length === 0) return null;

  return (
    <div data-tpp-overlays={mine.length} style={{ display: 'grid', gap: 4, paddingTop: 2 }}>
      <span style={{ color: 'var(--fg-muted)', fontSize: 11 }}>界面挂件</span>
      {mine.map((overlay) => {
        const key = pluginOverlayKey(overlay);
        const enabled = isOverlayEnabled(overlay, disabled);
        return (
          <label
            key={key}
            data-tpp-overlay={key}
            data-tpp-overlay-enabled={enabled ? 'true' : 'false'}
            style={{
              alignItems: 'center',
              color: enabled ? 'var(--fg-default)' : 'var(--fg-muted)',
              cursor: 'pointer',
              display: 'flex',
              fontSize: 11,
              gap: 6,
              lineHeight: 1.5,
            }}
          >
            <input
              type="checkbox"
              checked={enabled}
              onChange={() => toggleOverlay(key)}
              style={{
                accentColor: 'var(--accent)',
                cursor: 'pointer',
                flexShrink: 0,
                margin: 0,
              }}
            />
            <span>{overlay.label}</span>
            <span style={{ color: 'var(--fg-subtle)' }}>
              {overlay.kind === 'sprite' ? '逐帧' : overlay.kind === 'video' ? '视频' : '图片'}
            </span>
          </label>
        );
      })}
    </div>
  );
}
