/**
 * UI overlay registry — the gateway-side projection of plugin-declared
 * overlays (`openawork.ui.overlays`).
 *
 * 生命周期与插件激活严格绑定：`PluginRegistry.activate` 成功后注册、
 * `deactivate` 时注销。因此「能查到」== 「插件此刻激活且启用」，
 * `GET /plugins/ui` 不需要再做二次过滤。
 *
 * 这里只存**声明**（相对路径 + 状态映射）。绝对 URL 在投影时生成，
 * 让插件完全不接触路由规则；素材字节由 `routes/plugin-ui.ts` 提供。
 */

import type { UiOverlayAnchor, UiOverlayKind, UiOverlaySpec } from './manifest.js';

/** 安装 id 的形状与 `installer.ts` 保持一致。 */
const INSTALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface UiOverlayRegistration {
  /** Directory name under `<dataDir>/plugins` — also the asset route key. */
  readonly installId: string;
  /** Registry plugin id (`definition.id`), for diagnostics and dedupe. */
  readonly pluginId: string;
  readonly pluginName: string;
  /** Absolute plugin root; asset reads are confined to this directory. */
  readonly installDir: string;
  readonly overlays: readonly UiOverlaySpec[];
}

/** One overlay as sent to the browser: absolute asset URLs, no paths. */
export interface UiOverlayProjection {
  readonly installId: string;
  readonly pluginId: string;
  readonly pluginName: string;
  readonly id: string;
  readonly label: string;
  readonly kind: UiOverlayKind;
  readonly anchor: UiOverlayAnchor;
  readonly size: { readonly width: number; readonly height: number };
  readonly interaction: { readonly draggable: boolean; readonly clickBubble: boolean };
  readonly states: Readonly<
    Record<string, { readonly url: string; readonly loop: boolean; readonly frames?: number }>
  >;
}

const registrations = new Map<string, UiOverlayRegistration>();

/** Encode one asset path segment for use in a URL. */
function encodeAssetPath(src: string): string {
  return src
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Asset route for a plugin-relative path. */
export function buildUiAssetUrl(installId: string, src: string): string {
  return `/plugins/${encodeURIComponent(installId)}/assets/${encodeAssetPath(src)}`;
}

/**
 * Register (or replace) the overlays of one installed plugin.
 *
 * `installId` must look like an install directory name: it becomes a URL
 * path segment, and a malformed value would either break routing or allow
 * a plugin to shadow another plugin's assets.
 */
export function registerUiOverlays(registration: UiOverlayRegistration): void {
  if (!INSTALL_ID_PATTERN.test(registration.installId)) {
    throw new Error(`invalid installId for UI overlays: ${registration.installId}`);
  }
  registrations.set(registration.installId, registration);
}

/** Remove one plugin's overlays (deactivate / uninstall / disable). */
export function unregisterUiOverlays(installId: string): void {
  registrations.delete(installId);
}

export function getUiOverlayRegistration(installId: string): UiOverlayRegistration | undefined {
  return registrations.get(installId);
}

/** Every active registration, in insertion order. */
export function listUiOverlayRegistrations(): readonly UiOverlayRegistration[] {
  return [...registrations.values()];
}

/** Project registrations into the browser-facing shape. */
export function buildUiOverlayProjection(): readonly UiOverlayProjection[] {
  const projected: UiOverlayProjection[] = [];
  for (const registration of registrations.values()) {
    for (const overlay of registration.overlays) {
      const states: Record<string, { url: string; loop: boolean; frames?: number }> = {};
      for (const [name, state] of Object.entries(overlay.states)) {
        if (state === undefined) continue;
        states[name] = {
          url: buildUiAssetUrl(registration.installId, state.src),
          loop: state.loop,
          ...(state.frames === undefined ? {} : { frames: state.frames }),
        };
      }
      projected.push({
        installId: registration.installId,
        pluginId: registration.pluginId,
        pluginName: registration.pluginName,
        id: overlay.id,
        label: overlay.label,
        kind: overlay.kind,
        anchor: overlay.anchor,
        size: overlay.size,
        interaction: overlay.interaction,
        states,
      });
    }
  }
  return projected;
}

/** Test-only: drop every registration. */
export function _resetUiOverlayRegistryForTest(): void {
  registrations.clear();
}
