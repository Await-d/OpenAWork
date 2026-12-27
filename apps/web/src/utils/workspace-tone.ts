/**
 * 工作区色调（色点 / 色条）映射。
 *
 * 标签上的工作区色点需要「同一工作区恒定同色、不同工作区尽量错开」。这里用工作区
 * 分组键（`getWorkspaceGroupKey` 的输出）做稳定哈希，映射到 8 个主题色
 * （`--chart-1..8`，深浅主题自动跟随 token）。
 *
 * 颜色只是**辅助编码**：工作区超过 8 个时必然复用，且色点本身不承载语义——
 * 名称文本、`aria-label` 与 tooltip 才是可读信息的来源。
 */

export const WORKSPACE_TONE_COUNT = 8;

export type WorkspaceTone = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/**
 * 由工作区键算出稳定色调（1–8）。
 *
 * `null` / 空串（未绑定工作区）没有色调，返回 `null`，由调用方渲染空心占位。
 */
export function resolveWorkspaceTone(
  workspaceKey: string | null | undefined,
): WorkspaceTone | null {
  const key = workspaceKey?.trim();
  if (!key) {
    return null;
  }

  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (Math.imul(hash, 31) + key.charCodeAt(index)) | 0;
  }

  return ((Math.abs(hash) % WORKSPACE_TONE_COUNT) + 1) as WorkspaceTone;
}
