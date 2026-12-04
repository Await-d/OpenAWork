/**
 * 插件包 manifest（`package.json` 的 `openawork` 字段）。
 *
 * 为什么需要它：网关插件平台此前**完全不读 package.json**（`installer.ts`
 * 只有入口文件约定），因此插件无法声明「我还能往界面里加什么」。本模块把
 * `openawork.ui.overlays` 解析成归一化的描述符，供 `ui-registry` 投影给前端。
 *
 * 契约（与 `.agentdocs/workflow/261202-插件UI扩展能力实施方案.md` 一致）：
 *   - 插件只声明「素材 + 状态映射 + 布局约束」，**不执行任何前端 JS**。
 *   - 状态名只允许宿主定义的 5 个标准值；插件换不了宿主的语义。
 *   - 素材必须是包内相对路径，扩展名在白名单内（不含 `.html` / `.js` / `.svg`）。
 *
 * 三态返回值（调用方据此决定是否告警，**不得**因为 manifest 有问题就拒绝激活插件）：
 *   - `absent`：没有 package.json（单文件插件），静默跳过；
 *   - `invalid`：有 manifest 但不合法，记 warn 并跳过 UI 扩展；
 *   - `ok`：归一化后的描述符（可能带 warnings，如超量被截断）。
 */

import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { z } from 'zod';

/** 当前支持的 manifest 格式版本。未知版本一律按 `invalid` 处理。 */
export const OPENAWORK_MANIFEST_VERSION = 1;

/** 单个插件最多声明的 overlay 数（超出的被截断）。 */
export const UI_OVERLAY_MAX_PER_PLUGIN = 3;

/** 宿主定义的标准状态名——插件只能为这些状态提供素材。 */
export const UI_OVERLAY_STATES = ['idle', 'thinking', 'tool', 'waiting', 'error'] as const;
export type UiOverlayStateName = (typeof UI_OVERLAY_STATES)[number];

/** 渲染形态：透明视频 / 精灵图序列 / 静态图。 */
export const UI_OVERLAY_KINDS = ['video', 'sprite', 'image'] as const;
export type UiOverlayKind = (typeof UI_OVERLAY_KINDS)[number];

/** 初始锚点（用户拖拽后以本地保存的位置为准）。 */
export const UI_OVERLAY_ANCHORS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'] as const;
export type UiOverlayAnchor = (typeof UI_OVERLAY_ANCHORS)[number];

/**
 * 素材扩展名白名单。
 *
 * **刻意不含** `.html` / `.js` / `.svg`：前两者会被当作可执行内容，SVG 可内嵌
 * `<script>`。桌宠只需要位图与视频，收紧的代价为零。
 */
export const UI_OVERLAY_ASSET_EXTENSIONS = [
  '.webm',
  '.mp4',
  '.png',
  '.webp',
  '.jpg',
  '.jpeg',
  '.gif',
] as const;

/** 尺寸夹取范围（像素）。下限保证可点，上限防止全屏遮挡。 */
export const UI_OVERLAY_MIN_SIZE = 64;
export const UI_OVERLAY_MAX_SIZE = 320;

/** 归一化后描述符的序列化上限，防 manifest 塞 base64。 */
export const UI_MANIFEST_MAX_BYTES = 64 * 1024;

/** 一个状态对应的素材。`frames` 仅 `kind: 'sprite'` 时使用（横向切图帧数）。 */
export interface UiOverlayStateSpec {
  readonly src: string;
  readonly loop: boolean;
  readonly frames?: number;
}

/** 归一化后的 overlay 描述符。`src` 已是包内相对路径。 */
export interface UiOverlaySpec {
  readonly id: string;
  readonly label: string;
  readonly kind: UiOverlayKind;
  readonly anchor: UiOverlayAnchor;
  readonly size: { readonly width: number; readonly height: number };
  readonly states: Readonly<
    Partial<Record<UiOverlayStateName, UiOverlayStateSpec>> & { idle: UiOverlayStateSpec }
  >;
  readonly interaction: { readonly draggable: boolean; readonly clickBubble: boolean };
}

/** 解析成功后的 manifest 投影。 */
export interface PluginManifest {
  readonly name?: string;
  readonly version?: string;
  readonly uiOverlays: readonly UiOverlaySpec[];
}

export type PluginManifestResult =
  | { readonly status: 'absent' }
  | { readonly status: 'invalid'; readonly reason: string }
  | {
      readonly status: 'ok';
      readonly manifest: PluginManifest;
      readonly warnings: readonly string[];
    };

const stateSchema = z.object({
  src: z.string().min(1),
  loop: z.boolean().optional(),
  frames: z.number().int().min(1).max(240).optional(),
});

const overlaySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  label: z.string().min(1).max(64).optional(),
  kind: z.enum(UI_OVERLAY_KINDS).optional(),
  anchor: z.enum(UI_OVERLAY_ANCHORS).optional(),
  size: z
    .object({
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
    })
    .optional(),
  states: z.record(z.string(), stateSchema),
  interaction: z
    .object({
      draggable: z.boolean().optional(),
      clickBubble: z.boolean().optional(),
    })
    .optional(),
});

const manifestSchema = z.object({
  manifestVersion: z.number().int().optional(),
  ui: z
    .object({
      overlays: z.array(overlaySchema).optional(),
    })
    .optional(),
});

/** 把任意输入夹取到 `[UI_OVERLAY_MIN_SIZE, UI_OVERLAY_MAX_SIZE]`。 */
function clampSize(value: number | undefined): number {
  const base = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 160;
  return Math.min(UI_OVERLAY_MAX_SIZE, Math.max(UI_OVERLAY_MIN_SIZE, base));
}

/**
 * 归一化素材路径；不合法返回 `null`。
 *
 * 拒绝：空串、绝对路径、任何一段为 `..`、NUL 字节、白名单外扩展名。
 * 反斜杠统一成正斜杠（Windows 上写的 manifest 也能用）。
 */
export function normalizeAssetPath(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/g, '/');
  if (normalized.length === 0) return null;
  if (normalized.startsWith('/')) return null;
  if (normalized.includes('\0')) return null;
  if (normalized.split('/').some((segment) => segment === '..')) return null;
  const extension = extname(normalized).toLowerCase();
  if (!(UI_OVERLAY_ASSET_EXTENSIONS as readonly string[]).includes(extension)) return null;
  return normalized;
}

function isStandardState(name: string): name is UiOverlayStateName {
  return (UI_OVERLAY_STATES as readonly string[]).includes(name);
}

interface NormalizedOverlayResult {
  readonly spec?: UiOverlaySpec;
  readonly warnings: readonly string[];
  readonly error?: string;
}

/** 归一化单个 overlay：过滤非法状态、夹取尺寸、校验素材路径。 */
function normalizeOverlay(raw: z.infer<typeof overlaySchema>): NormalizedOverlayResult {
  const warnings: string[] = [];
  const states: Partial<Record<UiOverlayStateName, UiOverlayStateSpec>> = {};

  for (const [name, state] of Object.entries(raw.states)) {
    if (!isStandardState(name)) {
      warnings.push(`overlay "${raw.id}"：忽略未知状态 "${name}"`);
      continue;
    }
    const src = normalizeAssetPath(state.src);
    if (src === null) {
      warnings.push(`overlay "${raw.id}"：状态 "${name}" 的素材路径不合法，已忽略`);
      continue;
    }
    states[name] = {
      src,
      loop: state.loop ?? true,
      ...(state.frames === undefined ? {} : { frames: state.frames }),
    };
  }

  const idle = states.idle;
  if (idle === undefined) {
    return { warnings, error: `overlay "${raw.id}" 缺少可用的 idle 状态` };
  }

  return {
    warnings,
    spec: {
      id: raw.id,
      label: raw.label ?? raw.id,
      kind: raw.kind ?? 'image',
      anchor: raw.anchor ?? 'bottom-right',
      size: {
        width: clampSize(raw.size?.width),
        height: clampSize(raw.size?.height),
      },
      states: { ...states, idle },
      interaction: {
        draggable: raw.interaction?.draggable ?? true,
        clickBubble: raw.interaction?.clickBubble ?? false,
      },
    },
  };
}

/**
 * 读取并归一化 `<dir>/package.json` 的 `openawork` 字段。
 *
 * **不抛错**：任何异常都折叠成 `invalid`，调用方只需决定是否 warn。
 */
export async function readPluginManifest(dir: string): Promise<PluginManifestResult> {
  let raw: string;
  try {
    raw = await readFile(join(dir, 'package.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' };
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'invalid', reason: `读取 package.json 失败：${message}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid', reason: 'package.json 不是合法 JSON' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'invalid', reason: 'package.json 顶层必须是对象' };
  }

  const root = parsed as Record<string, unknown>;
  // 包身份先提取：两个分支（有无 openawork）都要用，早退分支漏带就是
  // 「插件能装但没有名字」的静默缺陷。
  const name = typeof root['name'] === 'string' ? root['name'] : undefined;
  const packageVersion = typeof root['version'] === 'string' ? root['version'] : undefined;
  const identity = {
    ...(name === undefined ? {} : { name }),
    ...(packageVersion === undefined ? {} : { version: packageVersion }),
  };

  const openawork = root['openawork'];
  // 没写 openawork 字段是合法状态：插件只提供 Host 逻辑，没有 UI 扩展。
  if (openawork === undefined) {
    return { status: 'ok', manifest: { ...identity, uiOverlays: [] }, warnings: [] };
  }

  const result = manifestSchema.safeParse(openawork);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path.join('.') ?? 'openawork';
    return { status: 'invalid', reason: `openawork.${path}：${first?.message ?? '格式不合法'}` };
  }

  const version = result.data.manifestVersion;
  if (version !== undefined && version !== OPENAWORK_MANIFEST_VERSION) {
    return {
      status: 'invalid',
      reason: `不支持的 manifestVersion ${version}（当前支持 ${OPENAWORK_MANIFEST_VERSION}）`,
    };
  }

  const warnings: string[] = [];
  const rawOverlays = result.data.ui?.overlays ?? [];
  if (rawOverlays.length > UI_OVERLAY_MAX_PER_PLUGIN) {
    warnings.push(
      `overlays 超过上限 ${UI_OVERLAY_MAX_PER_PLUGIN} 个，多余部分已忽略（声明了 ${rawOverlays.length} 个）`,
    );
  }

  const uiOverlays: UiOverlaySpec[] = [];
  for (const rawOverlay of rawOverlays.slice(0, UI_OVERLAY_MAX_PER_PLUGIN)) {
    const normalized = normalizeOverlay(rawOverlay);
    warnings.push(...normalized.warnings);
    if (normalized.spec === undefined) {
      warnings.push(normalized.error ?? `overlay "${rawOverlay.id}" 无法归一化，已忽略`);
      continue;
    }
    uiOverlays.push(normalized.spec);
  }

  const manifest: PluginManifest = {
    ...identity,
    uiOverlays,
  };

  if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > UI_MANIFEST_MAX_BYTES) {
    return { status: 'invalid', reason: `描述符超过 ${UI_MANIFEST_MAX_BYTES} 字节上限` };
  }

  return { status: 'ok', manifest, warnings };
}
