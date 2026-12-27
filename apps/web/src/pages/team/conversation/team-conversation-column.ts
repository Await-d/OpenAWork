/**
 * Team 对话区与 composer 的统一内容列宽度上限。
 *
 * 取值与 `.chat-composer__inner { max-width: 860px }` 保持一致：
 * 空态卡片、引导条、工作流画布、classic 运营卡、欢迎页都收在同一条居中轴上，
 * 避免宽屏下出现 1280 / 1080 / 860 三种宽度混排、卡片比输入框宽出一大截。
 *
 * 改 composer 的列宽时请同步这里（反之亦然）。
 */
export const TEAM_CONVERSATION_COLUMN_MAX_WIDTH = 860;
