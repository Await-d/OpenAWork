import { describe, expect, it } from 'vitest';
import {
  CONTENT_MAX_WIDTH_FLOOR_PX,
  resolveClassicConversationLayoutState,
  resolveContentMaxWidth,
  resolveFixedContentMaxWidth,
  resolveFusionConversationLayoutState,
  resolveResponsiveContentMaxWidth,
  SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT,
} from './conversation-layout-state.js';

describe('resolveClassicConversationLayoutState', () => {
  it('Classic 下内容始终居中,按容器占比自适应', () => {
    expect(resolveClassicConversationLayoutState()).toEqual({
      centerContent: true,
      contentMaxWidth: 'centered',
    });
  });
});

describe('resolveFusionConversationLayoutState', () => {
  it('在 Fusion 停靠侧栏打开时切到流式宽度并取消居中', () => {
    expect(
      resolveFusionConversationLayoutState({
        showDockedReviewPanel: true,
      }),
    ).toEqual({
      centerContent: false,
      contentMaxWidth: 'fluid',
    });
  });

  it('在 Fusion 未停靠侧栏时保持居中,按容器占比自适应', () => {
    expect(
      resolveFusionConversationLayoutState({
        showDockedReviewPanel: false,
      }),
    ).toEqual({
      centerContent: true,
      contentMaxWidth: 'centered',
    });
  });
});

describe('resolveResponsiveContentMaxWidth', () => {
  it('默认按容器 72% 自适应并保底 420px,不设上限', () => {
    expect(resolveResponsiveContentMaxWidth()).toBe('max(72%, 420px)');
  });

  it('split 布局用 96% 占比,尽量吃满容器给左右分列留出行宽', () => {
    expect(resolveResponsiveContentMaxWidth(SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT)).toBe(
      'max(96%, 420px)',
    );
  });
});

describe('resolveFixedContentMaxWidth', () => {
  it('把用户设定值当作上限,并用 420px 兜底、100% 封顶', () => {
    expect(resolveFixedContentMaxWidth(520)).toBe('min(100%, max(420px, 520px))');
  });

  it('低于 420px 的设定值原样进入表达式,由 CSS max() 求值收敛到 420px', () => {
    // 本函数**不做** clamp:420 是 CSS 里的求值下限。把值原样保留,渲染层就永远
    // 只有一处真相(CSS),不会出现「JS 算成 420、存储还是 120」的双口径。
    // 存储侧的 [420, 1600] 归一由 `display-preferences` 的 sanitizer 负责。
    expect(resolveFixedContentMaxWidth(120)).toBe('min(100%, max(420px, 120px))');
  });

  it('超宽设定值保留原值,由 min(100%) 在窄容器里负责不溢出', () => {
    expect(resolveFixedContentMaxWidth(1600)).toBe('min(100%, max(420px, 1600px))');
  });

  it('小数四舍五入,避免亚像素值进入 max-width', () => {
    expect(resolveFixedContentMaxWidth(899.6)).toBe('min(100%, max(420px, 900px))');
  });

  it('NaN / Infinity 回落到下限:否则整条 max-width 声明会被浏览器丢弃', () => {
    expect(resolveFixedContentMaxWidth(Number.NaN)).toBe(
      `min(100%, max(${CONTENT_MAX_WIDTH_FLOOR_PX}px, ${CONTENT_MAX_WIDTH_FLOOR_PX}px))`,
    );
    expect(resolveFixedContentMaxWidth(Number.POSITIVE_INFINITY)).toBe(
      `min(100%, max(${CONTENT_MAX_WIDTH_FLOOR_PX}px, ${CONTENT_MAX_WIDTH_FLOOR_PX}px))`,
    );
  });
});

describe('resolveContentMaxWidth', () => {
  it('auto 模式与 resolveResponsiveContentMaxWidth 逐字一致(存量用户观感不变)', () => {
    expect(resolveContentMaxWidth({ mode: 'auto', px: 900 })).toBe('max(72%, 420px)');
    expect(
      resolveContentMaxWidth({ mode: 'auto', px: 900 }, SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT),
    ).toBe('max(96%, 420px)');
  });

  it('fixed 模式忽略容器占比,直接用 px 作为上限', () => {
    expect(
      resolveContentMaxWidth({ mode: 'fixed', px: 520 }, SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT),
    ).toBe('min(100%, max(420px, 520px))');
  });

  it('auto 模式下 px 只是记忆值,不参与计算', () => {
    expect(resolveContentMaxWidth({ mode: 'auto', px: 1600 })).toBe('max(72%, 420px)');
  });
});
