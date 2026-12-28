import type { CardStatus, CardStatusTone } from './team-multi-layer-card-wall-types.js';

/**
 * 卡片宽度（px）。作为并排/折行的 flex-basis：右侧面板通常只占 45% 宽，
 * 以它为基准宽，窄面板里卡片仍保持「窄而高」的窗口比例；宽面板由
 * `CARD_MAX_WIDTH` 封顶，剩余横向空间通过卡片等分吸收。
 *
 * 280px 让常见的 3 实例层级（如规划层）在 ~900px 面板里也能一行并排三张，
 * 不再折成「2 + 1」多占一整个卡片高度。
 */
export const CARD_WIDTH = 280;
/**
 * 卡片可伸展到的上限。
 *
 * 为什么不是一个硬宽度：面板宽度差异极大（分屏 45% 可能只有 480px，宽屏能到 900px+）。
 * 写死一个值，窄面板会挤、宽面板会留一大片空白；只写 `flex: 1` 又会让单张卡在一整行里
 * 被拉成一条宽横幅，失去「窗口」的形状。所以用「基准宽度 + 等分剩余 + 上限」：
 * 一行放得下几张就放几张，剩下的横向空间由卡片吸收，最多到 384px。
 */
export const CARD_MAX_WIDTH = 384;

/**
 * 折叠态：消息区高度 = **一行**。
 * 28px = 上下内边距 8px + 正文 1 行（13px × 1.5 ≈ 19.5px）。
 * 折叠态只负责回答「谁刚说了什么」，一行足够；正文、角色标签、时间这些细节
 * 一律留到展开态，卡片因此变得极扁，一屏能放下更多窗口。
 */
export const COLLAPSED_BODY_HEIGHT = 28;
/** 展开态：消息区高度与上限 —— 固定高度是为了让展开卡高度一致，读起来像一列 chat 窗。 */
export const EXPANDED_BODY_HEIGHT = 360;
export const EXPANDED_BODY_MAX_HEIGHT = 440;
/** 展开态最多渲染的消息条数（更早的折叠为一行提示）。 */
export const EXPANDED_MESSAGE_LIMIT = 40;

/** 层级深度序 —— 决定泳道从上到下的排列，也是「上下关系」的视觉依据。 */
export const LAYER_DEPTH: Record<string, number> = {
  reception: 0,
  pm1: 1,
  pm2: 2,
  executor: 3,
  tester: 4,
  reviewer: 5,
};

export const STATUS_TONES: Record<CardStatus, CardStatusTone> = {
  streaming: { color: 'var(--accent)', label: '正在生成', pulse: true, glyph: '●' },
  running: { color: 'var(--success)', label: '运行中', pulse: true, glyph: '●' },
  active: { color: 'var(--success)', label: '当前角色', pulse: false, glyph: '●' },
  error: { color: 'var(--danger)', label: '出现错误', pulse: false, glyph: '●' },
  idle: { color: 'var(--fg-muted)', label: '已就绪', pulse: false, glyph: '●' },
  empty: { color: 'var(--fg-muted)', label: '暂无消息', pulse: false, glyph: '●' },
  // ─── 终态：实例已结束 / 已关闭 ───
  completed: { color: 'var(--success)', label: '已完成', pulse: false, glyph: '✓' },
  failed: { color: 'var(--danger)', label: '已失败', pulse: false, glyph: '✕' },
  cancelled: { color: 'var(--fg-muted)', label: '已取消', pulse: false, glyph: '⊘' },
};
