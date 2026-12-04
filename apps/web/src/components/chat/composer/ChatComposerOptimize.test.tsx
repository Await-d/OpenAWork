// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromptOptimizerResult } from '@openAwork/web-client';
import { ChatComposerOptimize } from './ChatComposerOptimize.js';

afterEach(() => {
  cleanup();
});

/**
 * 提示词优化弹层的小屏可达性回归。
 *
 * 这一组钉的都是「只有真机矮视口才看得出来、删掉不会有任何报错」的结构契约：
 *
 * ① **落地按钮必须在滚动容器之外**。面板是 `flex column + overflow: hidden`，
 *    所有固定子项都是 `flexShrink: 0`（不可收缩）。一旦固定 chrome 的总高超过
 *    `max-height`，`overflow: hidden` 会从**尾部**裁掉——尾部正是操作按钮。
 * ② **原文对照与优化理由是内容相关的**（原文展开 146px、理由两行 40px），
 *    不能算进固定 chrome：横屏 390px 高时面板上限只有 62dvh ≈ 242px，
 *    两者叠加会把 footer 挤出面板。
 * ③ **高度上限必须留在 CSS**：内联样式重复声明同一属性只保留最后一条，
 *    做不出 `vh → dvh` 的降级。
 */

function buildResult(overrides: Partial<PromptOptimizerResult> = {}): PromptOptimizerResult {
  return {
    requestId: 'req-1',
    originalPrompt: '帮我写一个总结',
    rationale: '原文缺少约束条件，补充角色与输出格式。',
    recommended: 'clarity',
    candidates: [
      {
        id: 'clarity',
        text: '## Role\n你是总结助手。',
        improvements: ['补充角色'],
        score: 86,
      },
      {
        id: 'structured',
        text: '## Role\n你是结构化总结助手。',
        improvements: ['结构化'],
      },
    ],
    completedAt: 1,
    ...overrides,
  };
}

function renderPopover(
  options: {
    result?: Partial<PromptOptimizerResult>;
    evaluateHasResult?: boolean;
    evaluatePanel?: React.ReactNode;
  } = {},
) {
  const onSelectCandidate = vi.fn();
  const onClose = vi.fn();
  const onEvaluateCandidate = vi.fn();
  const { container } = render(
    <ChatComposerOptimize
      optimizeError={null}
      optimizeResult={buildResult(options.result)}
      optimizePopoverRef={{ current: null }}
      onClearError={() => undefined}
      onClose={onClose}
      onSelectCandidate={onSelectCandidate}
      onEvaluateCandidate={onEvaluateCandidate}
      evaluateHasResult={options.evaluateHasResult ?? false}
      {...(options.evaluatePanel ? { evaluatePanel: options.evaluatePanel } : {})}
    />,
  );
  return { container, onSelectCandidate, onClose, onEvaluateCandidate };
}

describe('ChatComposerOptimize · 小屏可达性', () => {
  it('「使用此候选」在滚动容器之外，正文再长也始终可见', () => {
    const { container } = renderPopover();
    const useButton = screen.getByRole('button', { name: '使用此候选' });
    const scrollBody = container.querySelector('[data-optimize-candidate-body]');

    expect(scrollBody).not.toBeNull();
    // 在滚动区内 = 需要滚到底才能点到；小屏上正文常常比可视区高好几倍。
    expect(scrollBody?.contains(useButton)).toBe(false);
  });

  it('原文对照条与优化理由在滚动区内，不占用固定 chrome', () => {
    const { container } = renderPopover();
    const scrollBody = container.querySelector('[data-optimize-candidate-body]');
    const originalBar = container.querySelector('[data-optimize-original]');

    expect(originalBar).not.toBeNull();
    expect(scrollBody?.contains(originalBar)).toBe(true);
  });

  it('面板的直接子项里不含原文对照条（固定 chrome 只留 header / tabs / 正文 / footer）', () => {
    const { container } = renderPopover();
    const popover = container.querySelector('.composer-optimize-popover');
    const originalBar = container.querySelector('[data-optimize-original]');

    expect(popover).not.toBeNull();
    expect(originalBar?.parentElement).not.toBe(popover);
  });

  it('底栏允许换行，320px 宽下不会把操作按钮挤出可视区', () => {
    renderPopover();
    const useButton = screen.getByRole('button', { name: '使用此候选' });
    // 按钮的直接父级是右侧按钮组；它必须允许换行。
    const buttonGroup = useButton.parentElement;
    expect(buttonGroup?.style.flexWrap).toBe('wrap');
  });

  it('高度上限不写内联，交给 CSS 做 vh → dvh 兜底', () => {
    const { container } = renderPopover();
    const popover = container.querySelector('.composer-optimize-popover') as HTMLElement;

    // 内联写了 maxHeight 就等于把 CSS 的两行兜底废掉（内联优先级更高）。
    expect(popover.style.maxHeight).toBe('');
  });
});

describe('ChatComposerOptimize · 评估模式', () => {
  it('评估结果接管正文区，「应用修复」随正文滚动而不是被裁掉', () => {
    const { container } = renderPopover({
      evaluateHasResult: true,
      evaluatePanel: <button type="button">应用修复到输入框</button>,
    });
    const applyButton = screen.getByRole('button', { name: '应用修复到输入框' });
    const evaluateBody = container.querySelector('[data-optimize-evaluate-body]');

    expect(evaluateBody).not.toBeNull();
    // 在滚动区内（可滚到）；不是被 overflow:hidden 裁在面板外。
    expect(evaluateBody?.contains(applyButton)).toBe(true);
  });

  it('评估结果接管后不再渲染候选正文，避免两者互相挤爆', () => {
    const { container } = renderPopover({
      evaluateHasResult: true,
      evaluatePanel: <div>评估面板</div>,
    });

    expect(container.querySelector('[data-optimize-candidate-body]')).toBeNull();
  });
});

describe('ChatComposerOptimize · 交互', () => {
  it('点「使用此候选」回传当前候选', () => {
    const { onSelectCandidate } = renderPopover();
    fireEvent.click(screen.getByRole('button', { name: '使用此候选' }));

    expect(onSelectCandidate).toHaveBeenCalledTimes(1);
    expect(onSelectCandidate.mock.calls[0]?.[0]).toMatchObject({ id: 'clarity' });
  });

  it('切换候选后正文跟随变化', () => {
    renderPopover();
    expect(screen.getByText('你是总结助手。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /候选 2/ }));

    expect(screen.getByText('你是结构化总结助手。')).toBeTruthy();
  });

  it('关闭按钮回传 onClose', () => {
    const { onClose } = renderPopover();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
