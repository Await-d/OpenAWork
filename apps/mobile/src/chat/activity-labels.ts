/**
 * 工具名在移动端的展示名。
 *
 * 存在理由只有一个：**同一件事在各处叫法必须一致**。
 * `run_code` 在 Web 卡片的标题、折叠行摘要里都叫「运行代码」（产品口径），
 * 而移动端的活动面板此前直接摊 `run_code` —— 用户在列表里看到一个词、
 * 点开后又看到另一个词，会以为是两个功能。
 *
 * 只映射「内部名直接摊出来对用户毫无意义」的那几个，其余原样返回：
 * 给每个工具都起中文名会让 `read` / `write` 这类本来就好懂的反而变模糊。
 */

/**
 * `run_code` 的显示名。
 *
 * 与 Web 端 `RUN_CODE_DISPLAY_NAME`（`apps/web/src/components/chat/tool-call/shared/
 * tool-call-presentation.tsx`）**同值**：两端不复用 shared-ui，改名时两处一起改，
 * 否则同一个能力在 Web 卡片与手机活动面板里又叫回了两个名字。
 */
export const RUN_CODE_DISPLAY_NAME = '运行代码';

const ACTIVITY_LABELS: Record<string, string> = {
  run_code: RUN_CODE_DISPLAY_NAME,
};

/** 取展示名；未登记的工具原样返回（不吞掉原始名字，便于排障对账）。 */
export function resolveActivityLabel(name: string): string {
  return ACTIVITY_LABELS[name] ?? name;
}
