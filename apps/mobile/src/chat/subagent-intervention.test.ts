import { describe, expect, it, vi } from 'vitest';
import {
  normalizeSubagentInterventionMessage,
  runSubagentIntervention,
  SUBAGENT_REDIRECT_PREFIX,
  type SubagentInterventionDeps,
} from './subagent-intervention';

function makeDeps(overrides?: {
  cancelTask?: ReturnType<typeof vi.fn>;
  getTasks?: ReturnType<typeof vi.fn>;
  enqueue?: ReturnType<typeof vi.fn>;
  setDeliveryMode?: ReturnType<typeof vi.fn>;
  remove?: ReturnType<typeof vi.fn>;
}): SubagentInterventionDeps {
  const composerQueueClient = {
    enqueue: overrides?.enqueue ?? vi.fn().mockResolvedValue({ created: true, item: {} }),
    setDeliveryMode: overrides?.setDeliveryMode ?? vi.fn().mockResolvedValue({ id: 'item-1' }),
    remove: overrides?.remove ?? vi.fn().mockResolvedValue(true),
  } as unknown as SubagentInterventionDeps['composerQueueClient'];
  const sessionsClient = {
    cancelTask:
      overrides?.cancelTask ?? vi.fn().mockResolvedValue({ cancelled: true, stopped: true }),
    getTasks: overrides?.getTasks ?? vi.fn().mockResolvedValue([]),
  } as unknown as SubagentInterventionDeps['sessionsClient'];
  return {
    token: 'token-1',
    composerQueueClient,
    sessionsClient,
    itemIdFactory: () => 'item-1',
  };
}

const baseInput = {
  subagentId: 'task-1',
  taskId: 'task-1',
  parentSessionId: 'parent-1',
  childSessionId: 'child-1',
  message: ' 继续补齐测试 ',
  action: 'inject' as const,
};

describe('normalizeSubagentInterventionMessage', () => {
  it('inject 去除首尾空白', () => {
    expect(normalizeSubagentInterventionMessage('inject', '  补充边界条件  ')).toBe('补充边界条件');
  });

  it('redirect 附加明确的目标调整前缀', () => {
    expect(normalizeSubagentInterventionMessage('redirect', '改查登录失败分支')).toBe(
      `${SUBAGENT_REDIRECT_PREFIX}改查登录失败分支`,
    );
  });

  it('interrupt 不要求内容', () => {
    expect(normalizeSubagentInterventionMessage('interrupt', '   ')).toBe('');
  });

  it('空内容对 inject/redirect 抛错', () => {
    expect(() => normalizeSubagentInterventionMessage('inject', '   ')).toThrow('干预内容不能为空');
    expect(() => normalizeSubagentInterventionMessage('redirect', '')).toThrow('干预内容不能为空');
  });
});

describe('runSubagentIntervention', () => {
  it('inject 先入队再切换 steering，不改动任务状态', async () => {
    const deps = makeDeps();
    const result = await runSubagentIntervention(deps, baseInput);

    expect(result).toEqual({
      action: 'inject',
      mode: 'steering',
      message: '继续补齐测试',
      childSessionId: 'child-1',
      itemId: 'item-1',
    });
    expect(deps.composerQueueClient.enqueue).toHaveBeenCalledWith('token-1', 'child-1', {
      attachmentItems: [],
      itemId: 'item-1',
      requiresAttachmentRebind: false,
      text: '继续补齐测试',
    });
    expect(deps.composerQueueClient.setDeliveryMode).toHaveBeenCalledWith(
      'token-1',
      'child-1',
      'item-1',
      'steering',
    );
    expect(deps.composerQueueClient.remove).not.toHaveBeenCalled();
    expect(deps.sessionsClient.cancelTask).not.toHaveBeenCalled();
    expect(deps.sessionsClient.getTasks).not.toHaveBeenCalled();
  });

  it('redirect 使用带前缀的文本', async () => {
    const deps = makeDeps();
    const result = await runSubagentIntervention(deps, {
      ...baseInput,
      action: 'redirect',
      message: '  改查登录失败分支  ',
    });

    expect(result.message).toBe(`${SUBAGENT_REDIRECT_PREFIX}改查登录失败分支`);
    expect(deps.composerQueueClient.enqueue).toHaveBeenCalledWith(
      'token-1',
      'child-1',
      expect.objectContaining({ text: `${SUBAGENT_REDIRECT_PREFIX}改查登录失败分支` }),
    );
  });

  it('缺少 childSessionId 时通过 getTasks 回查任务', async () => {
    const getTasks = vi.fn().mockResolvedValue([{ id: 'task-1', sessionId: ' child-from-task ' }]);
    const deps = makeDeps({ getTasks });
    const result = await runSubagentIntervention(deps, { ...baseInput, childSessionId: undefined });

    expect(getTasks).toHaveBeenCalledWith('token-1', 'parent-1');
    expect(result.childSessionId).toBe('child-from-task');
    expect(deps.composerQueueClient.enqueue).toHaveBeenCalledWith(
      'token-1',
      'child-from-task',
      expect.any(Object),
    );
  });

  it('回查不到子会话时不入队', async () => {
    const deps = makeDeps({ getTasks: vi.fn().mockResolvedValue([{ id: 'other-task' }]) });
    await expect(
      runSubagentIntervention(deps, { ...baseInput, childSessionId: undefined }),
    ).rejects.toThrow('缺少子代理会话信息');
    expect(deps.composerQueueClient.enqueue).not.toHaveBeenCalled();
  });

  it('空干预内容在调用任何网络接口前失败', async () => {
    const deps = makeDeps();
    await expect(runSubagentIntervention(deps, { ...baseInput, message: '   ' })).rejects.toThrow(
      '干预内容不能为空',
    );
    expect(deps.sessionsClient.getTasks).not.toHaveBeenCalled();
    expect(deps.composerQueueClient.enqueue).not.toHaveBeenCalled();
  });

  it('interrupt 直接取消父会话下的任务，不触碰队列', async () => {
    const cancelTask = vi.fn().mockResolvedValue({ cancelled: true, stopped: true });
    const deps = makeDeps({ cancelTask });
    const result = await runSubagentIntervention(deps, {
      ...baseInput,
      action: 'interrupt',
      message: '   ',
    });

    expect(cancelTask).toHaveBeenCalledWith('token-1', 'parent-1', 'task-1');
    expect(result).toEqual({
      action: 'interrupt',
      mode: 'cancelled',
      cancelled: true,
      stopped: true,
    });
    expect(deps.composerQueueClient.enqueue).not.toHaveBeenCalled();
    expect(deps.composerQueueClient.setDeliveryMode).not.toHaveBeenCalled();
  });

  it('interrupt 接口返回未取消也未停止时抛错', async () => {
    const deps = makeDeps({
      cancelTask: vi.fn().mockResolvedValue({ cancelled: false, stopped: false }),
    });
    await expect(
      runSubagentIntervention(deps, { ...baseInput, action: 'interrupt', message: '' }),
    ).rejects.toThrow('子代理任务已结束或当前无法中断');
  });

  it('setDeliveryMode 返回 null 时清理已入队条目并抛错', async () => {
    const remove = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({ setDeliveryMode: vi.fn().mockResolvedValue(null), remove });
    await expect(runSubagentIntervention(deps, baseInput)).rejects.toThrow('已失效');
    expect(remove).toHaveBeenCalledWith('token-1', 'child-1', 'item-1');
  });

  it('setDeliveryMode 抛错时清理已入队条目并保留原始错误', async () => {
    const remove = vi.fn().mockResolvedValue(true);
    const setDeliveryMode = vi.fn().mockRejectedValue(new Error('网关繁忙'));
    const deps = makeDeps({ setDeliveryMode, remove });
    await expect(runSubagentIntervention(deps, baseInput)).rejects.toThrow('网关繁忙');
    expect(remove).toHaveBeenCalledWith('token-1', 'child-1', 'item-1');
  });

  it('清理失败不掩盖原始错误', async () => {
    const remove = vi.fn().mockRejectedValue(new Error('清理失败'));
    const setDeliveryMode = vi.fn().mockRejectedValue(new Error('网关繁忙'));
    const deps = makeDeps({ setDeliveryMode, remove });
    await expect(runSubagentIntervention(deps, baseInput)).rejects.toThrow('网关繁忙');
  });

  it('入队失败时不调用清理', async () => {
    const enqueue = vi.fn().mockRejectedValue(new Error('入队失败'));
    const deps = makeDeps({ enqueue });
    await expect(runSubagentIntervention(deps, baseInput)).rejects.toThrow('入队失败');
    expect(deps.composerQueueClient.setDeliveryMode).not.toHaveBeenCalled();
    expect(deps.composerQueueClient.remove).not.toHaveBeenCalled();
  });
});
