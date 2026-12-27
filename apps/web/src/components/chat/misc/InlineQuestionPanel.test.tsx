// @vitest-environment jsdom
/**
 * InlineQuestionPanel 交互回归：
 * - 选择前「确认」按钮处于禁用态（必须先选才能提交）。
 * - 选中某个选项后「确认」启用，点击会触发 onSubmit('answered' 由父层决定)。
 * - 即使问题/选项很多，确认/跳过按钮也始终渲染在 DOM 中（移出滚动区，避免被挤到
 *   折叠区以下导致「选了之后看不到提交按钮」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InlineQuestionPanel } from './InlineQuestionPanel.js';
import type { PendingQuestionRequest } from '@openAwork/web-client';

function makeRequest(optionCount = 2, preview?: string): PendingQuestionRequest {
  return {
    requestId: 'q-1',
    sessionId: 'sess-1',
    toolName: 'AskUserQuestion',
    title: '需要你确认',
    status: 'pending',
    createdAt: '2026-05-31T00:00:00.000Z',
    questions: [
      {
        header: 'H',
        question: '选一个',
        multiple: false,
        options: Array.from({ length: optionCount }, (_, i) => ({
          label: `选项${i + 1}`,
          description: `描述${i + 1}`,
          ...(i === 0 && preview !== undefined ? { preview } : {}),
        })),
      },
    ],
  };
}

function makeMultiSelectRequest(): PendingQuestionRequest {
  return {
    requestId: 'q-multi',
    sessionId: 'sess-1',
    toolName: 'AskUserQuestion',
    title: '可多选问题',
    status: 'pending',
    createdAt: '2026-05-31T00:00:00.000Z',
    questions: [
      {
        header: 'MULTI',
        question: '可以选多个',
        multiple: true,
        options: [
          { label: 'A', description: 'a' },
          { label: 'B', description: 'b' },
        ],
      },
    ],
  };
}

function makeMultiQuestionRequest(): PendingQuestionRequest {
  return {
    requestId: 'q-many',
    sessionId: 'sess-1',
    toolName: 'AskUserQuestion',
    title: '多问题',
    status: 'pending',
    createdAt: '2026-05-31T00:00:00.000Z',
    questions: [
      {
        header: 'Q1',
        question: '第一题',
        multiple: false,
        options: [
          { label: 'A1', description: 'a1' },
          { label: 'B1', description: 'b1' },
        ],
      },
      {
        header: 'Q2',
        question: '第二题',
        multiple: false,
        options: [
          { label: 'A2', description: 'a2' },
          { label: 'B2', description: 'b2' },
        ],
      },
    ],
  };
}

afterEach(() => {
  cleanup();
});

describe('InlineQuestionPanel', () => {
  it('选择前「确认」按钮禁用', () => {
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const submit = screen.getByRole('button', { name: '确认' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it('选中选项会调用 onToggleOption', () => {
    const onToggleOption = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={onToggleOption}
        onCustomInputChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('选项1'));
    expect(onToggleOption).toHaveBeenCalledWith(0, '选项1', false);
  });

  it('已选中答案时「确认」启用且点击触发 onSubmit', () => {
    const onSubmit = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={onSubmit}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const submit = screen.getByRole('button', { name: '确认' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('选项很多时确认/跳过按钮仍渲染在 DOM（不被滚动区吞掉）', () => {
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        request={makeRequest(20)}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '确认' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '跳过' })).toBeTruthy();
  });

  it('提交中状态下按钮显示「提交中…」并禁用', () => {
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        pendingAction="answered"
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const submit = screen.getByRole('button', { name: '提交中…' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it('多选问题显示「可多选」标签', () => {
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeMultiSelectRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    expect(screen.getByText('可多选')).toBeTruthy();
  });

  it('单选问题不显示「可多选」标签', () => {
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    expect(screen.queryByText('可多选')).toBeNull();
  });

  it('单选问题选项用 radio（圆形）指示器', () => {
    const { container } = render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('[data-select-mode="single"]').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-select-mode="multiple"]')).toBeNull();
  });

  it('多选问题选项用 checkbox（方形）指示器', () => {
    const { container } = render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeMultiSelectRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('[data-select-mode="multiple"]').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-select-mode="single"]')).toBeNull();
  });

  it('已选中答案时按 Enter 触发 onSubmit', () => {
    const onSubmit = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={onSubmit}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('未选择时按 Enter 不触发 onSubmit', () => {
    const onSubmit = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={onSubmit}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('焦点在输入框时按 Enter 不触发整体提交', () => {
    const onSubmit = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={onSubmit}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    document.body.removeChild(input);
  });

  it('提交中状态按 Enter 不重复触发', () => {
    const onSubmit = vi.fn();
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        pendingAction="answered"
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={onSubmit}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('多问题：仅回答部分时「确认」仍禁用（必须全部回答）', () => {
    render(
      <InlineQuestionPanel
        answers={[['A1'], []]}
        customInputs={['', '']}
        request={makeMultiQuestionRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const submit = screen.getByRole('button', { name: '确认' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // 头部进度显示 1/2
    expect(screen.getByText('1/2')).toBeTruthy();
  });

  it('多问题：全部回答后「确认」启用', () => {
    render(
      <InlineQuestionPanel
        answers={[['A1'], ['B2']]}
        customInputs={['', '']}
        request={makeMultiQuestionRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    const submit = screen.getByRole('button', { name: '确认' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(screen.getByText('2/2')).toBeTruthy();
  });

  it('单选时显示已选项的纯文本预览', () => {
    render(
      <InlineQuestionPanel
        answers={[['选项1']]}
        customInputs={['']}
        request={makeRequest(2, 'const enabled = true;')}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );

    expect(screen.getByText('const enabled = true;')).toBeTruthy();
  });

  it('多选时不展示单选预览', () => {
    const request = makeMultiSelectRequest();
    const firstOption = request.questions[0]?.options[0];
    if (firstOption) {
      firstOption.preview = '仅支持单选的预览';
    }

    render(
      <InlineQuestionPanel
        answers={[['A']]}
        customInputs={['']}
        request={request}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('已选项预览')).toBeNull();
  });
});

function makeGrillRequest(): PendingQuestionRequest {
  return {
    requestId: 'q-grill',
    sessionId: 'sess-1',
    toolName: 'AskUserQuestion',
    title: '澄清',
    status: 'pending',
    createdAt: '2026-09-14T00:00:00.000Z',
    questions: [
      {
        header: '目标',
        question: '目标是什么？',
        nodeId: 'goal',
        round: 0,
        options: [
          { label: '改单文件', description: '范围清晰', recommended: true },
          { label: '跨模块', description: '涉及多模块' },
        ],
      },
    ],
  };
}

function makePlainRequest(): PendingQuestionRequest {
  return {
    requestId: 'q-plain',
    sessionId: 'sess-1',
    toolName: 'AskUserQuestion',
    title: '澄清',
    status: 'pending',
    createdAt: '2026-09-14T00:00:00.000Z',
    questions: [
      {
        header: '目标',
        question: '目标是什么？',
        options: [
          { label: '改单文件', description: '范围清晰' },
          { label: '跨模块', description: '涉及多模块' },
        ],
      },
    ],
  };
}

function renderPanel(request: PendingQuestionRequest) {
  return render(
    <InlineQuestionPanel
      answers={[[]]}
      customInputs={['']}
      request={request}
      onDismiss={vi.fn()}
      onSubmit={vi.fn()}
      onToggleOption={vi.fn()}
      onCustomInputChange={vi.fn()}
    />,
  );
}

describe('InlineQuestionPanel — 推荐答案徽标', () => {
  it('推荐选项渲染「推荐」徽标', () => {
    renderPanel(makeGrillRequest());
    expect(screen.getByText('推荐')).toBeTruthy();
  });

  it('无推荐选项时不渲染徽标', () => {
    renderPanel(makePlainRequest());
    expect(screen.queryByText('推荐')).toBeNull();
  });

  it('推荐选项的无障碍名前置「推荐：」，便于读屏识别', () => {
    renderPanel(makeGrillRequest());
    expect(screen.getByLabelText(/^推荐：改单文件/)).toBeTruthy();
  });

  it('非推荐选项的无障碍名不含「推荐」前缀', () => {
    renderPanel(makeGrillRequest());
    expect(screen.getByLabelText(/^跨模块/)).toBeTruthy();
  });
});

describe('InlineQuestionPanel — 轮次上下文', () => {
  it('round 存在时显示「第 N 轮」（0 基 → 第 1 轮）', () => {
    renderPanel(makeGrillRequest());
    expect(screen.getByText('第 1 轮')).toBeTruthy();
  });

  it('round 缺失时不显示轮次 chip', () => {
    renderPanel(makePlainRequest());
    expect(screen.queryByText(/第 \d+ 轮/)).toBeNull();
  });
});

/**
 * 计划审批（ExitPlanMode）会把方案正文拼成带 `\n\n` 的多行文本塞进
 * `question.question`。若面板不保留空白，所有换行会被折叠成空格，整份计划
 * 糊成一大段文字（浏览器默认 white-space: normal）。
 */
describe('InlineQuestionPanel — 多行问题文本', () => {
  it('保留换行与空行，不折叠成单段', () => {
    const request = makePlainRequest();
    request.questions = [
      {
        ...request.questions[0]!,
        question: '是否批准当前计划并立即开始实现？\n\n目标：构建游戏\n- 步骤一\n- 步骤二',
      },
    ];
    renderPanel(request);
    const text = document.querySelector('.iqp-question-text') as HTMLElement;
    expect(text.textContent).toContain('？\n\n目标：构建游戏\n- 步骤一\n- 步骤二');
    expect(getComputedStyle(text).whiteSpace).toBe('pre-wrap');
  });
});

/**
 * 输入法（IME）组合态回归。
 *
 * 中文 / 日文 / 韩文输入法在候选词上按 Enter 是「确认选词」，不是「确认答案」。
 * 自定义回答的 textarea 原本会对任何 Enter 直接 `preventDefault()` 并收起输入框，
 * 后果有两个：候选词确认被吞掉（输入法候选窗口失效）、半成品答案被当成最终答案。
 *
 * `fireEvent` 的返回值是 `dispatchEvent` 的结果：被 `preventDefault()` 拦下时返回
 * false。所以「组合态返回 true」本身就是「没有偷走这次按键」的证据。
 */
describe('InlineQuestionPanel — 输入法组合态的 Enter', () => {
  function renderWithOpenCustomInput(): HTMLTextAreaElement {
    render(
      <InlineQuestionPanel
        answers={[[]]}
        customInputs={['半成品答案']}
        request={makeRequest()}
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
        onToggleOption={vi.fn()}
        onCustomInputChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByLabelText('自定义回答'));
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea.iqp-custom-input');
    expect(textarea).not.toBeNull();
    return textarea as HTMLTextAreaElement;
  }

  it('isComposing 为真时 Enter 只确认候选词，不收起输入框也不 preventDefault', () => {
    const textarea = renderWithOpenCustomInput();
    expect(fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })).toBe(true);
    expect(document.querySelector('textarea.iqp-custom-input')).not.toBeNull();
  });

  it('keyCode 为 229 时 Enter 同样不收起输入框（Chromium 的候选词确认）', () => {
    const textarea = renderWithOpenCustomInput();
    expect(fireEvent.keyDown(textarea, { key: 'Process', keyCode: 229 })).toBe(true);
    expect(document.querySelector('textarea.iqp-custom-input')).not.toBeNull();
  });

  it('普通 Enter 仍按原语义确认自定义答案（收起输入框）', () => {
    const textarea = renderWithOpenCustomInput();
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(false);
    expect(document.querySelector('textarea.iqp-custom-input')).toBeNull();
  });
});
