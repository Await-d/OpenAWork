import { describe, expect, it } from 'vitest';
import {
  resolveTeamConversationMainPanelStyle,
  TEAM_CONVERSATION_DUAL_MAIN_FLEX_BASIS,
  TEAM_CONVERSATION_DUAL_MAIN_MIN_WIDTH,
} from './team-conversation-view-helpers.js';

/**
 * dual 模式主对话区的宽度口径。
 *
 * 回归背景：历史实现是 `flex: 0 0 clamp(360px, 55%, 640px)`，其中 640px 上限会让
 * 「55%」在宽屏下退化成「640px」——1920 视口下容器约 1670px，主对话只剩 640px（38%），
 * 侧栏吃掉 62%，主次颠倒。这里把「按比例分配」钉成契约。
 */
describe('resolveTeamConversationMainPanelStyle', () => {
  it('dual 模式按 55% 比例分配，不再用 px 上限把比例压回固定宽度', () => {
    const style = resolveTeamConversationMainPanelStyle('dual');
    expect(style.flex).toBe(`1 1 ${TEAM_CONVERSATION_DUAL_MAIN_FLEX_BASIS}`);
    // 关键：不能出现 clamp / 固定像素上限 —— 它们会把 55% 压成窄带。
    expect(String(style.flex)).not.toMatch(/clamp|px/);
  });

  it('dual 模式保留最小可用宽度兜底', () => {
    const style = resolveTeamConversationMainPanelStyle('dual');
    expect(style.minWidth).toBe(TEAM_CONVERSATION_DUAL_MAIN_MIN_WIDTH);
  });

  it('single 模式铺满整行，且不残留 dual 的最小宽度', () => {
    const style = resolveTeamConversationMainPanelStyle('single');
    expect(style.flex).toBe('1 1 100%');
    expect(style.minWidth).toBe(0);
  });

  it('两态都必须 overflow: hidden（fragment 拍平后靠它兜住长消息）', () => {
    for (const mode of ['dual', 'single'] as const) {
      const style = resolveTeamConversationMainPanelStyle(mode);
      expect(style.overflow).toBe('hidden');
      expect(style.minHeight).toBe(0);
      expect(style.display).toBe('flex');
      expect(style.flexDirection).toBe('column');
    }
  });
});
