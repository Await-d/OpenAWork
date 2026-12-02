// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BatchTerminalCard } from './tool-call-card-batch-terminal.js';

afterEach(cleanup);

/**
 * 实时进度通道 `BatchSubToolStatus` 的图标映射。
 *
 * `pending`（子调用撞审批、在等用户点批准）必须与 `error` 分开渲染：网关给这类
 * 结果的 `isError` 是**控制流信号**（让本回合结算、会话转 paused），不是执行
 * 失败。词表缺 `pending` 时实时行会先闪一个红叉、再在 `tool_result` 到达后跳成
 * 「待审批」—— 用户看到的是「刚才明明失败，怎么又变成等待了」。
 */
describe('BatchTerminalCard · 子调用状态图标', () => {
  it('pending 渲染为 ⏸ 而不是 ✗', () => {
    const { container } = render(
      <BatchTerminalCard
        view={{
          subTools: [
            {
              index: 0,
              tool: 'bash',
              status: 'pending',
              output: 'bash 等待用户批准后才会执行。',
              isError: true,
            },
          ],
          completedCount: 1,
          totalCount: 1,
        }}
      />,
    );

    expect(container.textContent).toContain('⏸');
    expect(container.textContent).not.toContain('✗');
  });

  it('error 仍渲染为 ✗（pending 分支不得把真失败也吞掉）', () => {
    const { container } = render(
      <BatchTerminalCard
        view={{
          subTools: [
            {
              index: 0,
              tool: 'bash',
              status: 'error',
              output: 'command not found',
              isError: true,
            },
          ],
          completedCount: 1,
          totalCount: 1,
        }}
      />,
    );

    expect(container.textContent).toContain('✗');
    expect(container.textContent).not.toContain('⏸');
  });
});
