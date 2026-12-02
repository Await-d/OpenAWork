// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type {
  ChatMessage,
  ChatMessagePart,
  ChatToolPart,
} from '../../../components/conversation-runtime/messages/message-model.js';
import {
  collectUnsettledRequestIds,
  collectUnsettledToolCallIds,
  isUnsettledToolPart,
  probeToolSettlement,
  reconcileToolSettlement,
  resolveBaseRequestId,
  TOOL_SETTLEMENT_RECONCILE_DELAYS_MS,
} from './tool-settlement-reconciliation.js';

function toolPart(overrides: {
  toolCallId: string;
  pendingPermissionRequestId?: string;
  status?: ChatToolPart['status'];
  toolName?: string;
}): ChatToolPart {
  return {
    id: overrides.toolCallId,
    type: 'tool',
    toolCallId: overrides.toolCallId,
    toolName: overrides.toolName ?? 'bash',
    input: {},
    ...(overrides.status ? { status: overrides.status } : {}),
    ...(overrides.pendingPermissionRequestId
      ? { pendingPermissionRequestId: overrides.pendingPermissionRequestId }
      : {}),
  };
}

function assistantMessage(input: {
  id: string;
  parts: ChatMessagePart[];
  requestId?: string;
}): ChatMessage {
  return {
    id: input.id,
    role: 'assistant',
    content: '',
    parts: input.parts,
    ...(input.requestId ? { clientRequestId: input.requestId } : {}),
  };
}

describe('isUnsettledToolPart', () => {
  it('running 算未结算', () => {
    expect(isUnsettledToolPart(toolPart({ toolCallId: 'a', status: 'running' }))).toBe(true);
  });

  it('completed / failed 是终态', () => {
    expect(isUnsettledToolPart(toolPart({ toolCallId: 'a', status: 'completed' }))).toBe(false);
    expect(isUnsettledToolPart(toolPart({ toolCallId: 'a', status: 'failed' }))).toBe(false);
  });

  it('缺 status 不判为未结算（无法证明是残留）', () => {
    expect(isUnsettledToolPart(toolPart({ toolCallId: 'a' }))).toBe(false);
  });

  it('paused 带 pendingPermissionRequestId 是合法等待，不重试', () => {
    expect(
      isUnsettledToolPart(
        toolPart({ pendingPermissionRequestId: 'req-1', status: 'paused', toolCallId: 'a' }),
      ),
    ).toBe(false);
  });

  it('paused 不带 pendingPermissionRequestId 是残留，要重试', () => {
    expect(isUnsettledToolPart(toolPart({ status: 'paused', toolCallId: 'a' }))).toBe(true);
  });

  it('提问工具永不参与结算对账（它在等用户回答，重试不会让它变终态）', () => {
    // 不排除的话，每次提问暂停都会白跑满整条退避链（4 次全量 `/recovery`）。
    expect(
      isUnsettledToolPart(toolPart({ status: 'running', toolCallId: 'q1', toolName: 'question' })),
    ).toBe(false);
    expect(
      isUnsettledToolPart(
        toolPart({ status: 'running', toolCallId: 'q2', toolName: 'AskUserQuestion' }),
      ),
    ).toBe(false);
    // 大小写 / 空白由 `isQuestionToolName` 归一，调用方不必自己 lowercase。
    expect(
      isUnsettledToolPart(
        toolPart({ status: 'running', toolCallId: 'q3', toolName: ' QUESTION ' }),
      ),
    ).toBe(false);
  });

  it('普通工具名含 question 字样不误伤', () => {
    expect(
      isUnsettledToolPart(
        toolPart({ status: 'running', toolCallId: 'a', toolName: 'grep_questions' }),
      ),
    ).toBe(true);
  });
});

describe('probeToolSettlement', () => {
  it('请求 id 为空时不认为找到了本请求消息', () => {
    const probe = probeToolSettlement(
      [assistantMessage({ id: 'm1', parts: [toolPart({ status: 'running', toolCallId: 'a' })] })],
      null,
    );
    expect(probe).toEqual({ hasRequestMessages: false, unsettled: [] });
  });

  it('认 base 与中间轮派生 id，不认其他请求', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'running', toolCallId: 'a' })],
        requestId: 'req-1',
      }),
      assistantMessage({
        id: 'm2',
        parts: [toolPart({ status: 'running', toolCallId: 'b' })],
        requestId: 'req-1:assistant:2',
      }),
      assistantMessage({
        id: 'm3',
        parts: [toolPart({ status: 'running', toolCallId: 'c' })],
        requestId: 'req-2',
      }),
    ];
    expect(collectUnsettledToolCallIds(messages, 'req-1')).toEqual(['a', 'b']);
  });

  it('没有 clientRequestId 的消息不算本请求（含旧格式消息）', () => {
    const probe = probeToolSettlement(
      [{ id: 'm1', role: 'assistant', content: '{"text":"x"}' }],
      'req-1',
    );
    expect(probe.hasRequestMessages).toBe(false);
    expect(probe.unsettled).toEqual([]);
  });

  it('有本请求消息但工具全终态：hasRequestMessages=true 且未结算为空', () => {
    const probe = probeToolSettlement(
      [
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-1',
        }),
      ],
      'req-1',
    );
    expect(probe).toEqual({ hasRequestMessages: true, unsettled: [] });
  });

  it('用户消息不参与结算判定', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'hi', clientRequestId: 'req-1' },
    ];
    expect(probeToolSettlement(messages, 'req-1').hasRequestMessages).toBe(false);
  });

  it('同一 toolCallId 不会重复计入', () => {
    const duplicate = toolPart({ status: 'running', toolCallId: 'a' });
    const messages = [
      assistantMessage({ id: 'm1', parts: [duplicate], requestId: 'req-1' }),
      assistantMessage({ id: 'm2', parts: [duplicate], requestId: 'req-1' }),
    ];
    expect(collectUnsettledToolCallIds(messages, 'req-1')).toEqual(['a']);
  });
});

describe('resolveBaseRequestId', () => {
  it('中间轮派生 id 还原成 base，base 原样返回', () => {
    expect(resolveBaseRequestId('req-1:assistant:3')).toBe('req-1');
    expect(resolveBaseRequestId('req-1')).toBe('req-1');
    // 端口 / 冒号出现在前面时不能被误切（只看 `:assistant:` 这一段）。
    expect(resolveBaseRequestId('a:b:assistant:2')).toBe('a:b');
  });
});

describe('collectUnsettledRequestIds', () => {
  it('从本地消息反推「仍有残留」的请求 base id', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'running', toolCallId: 'a' })],
        // 中间轮 → 必须归一成 base，否则对账匹配不到同一请求的 base 那一轮。
        requestId: 'req-1:assistant:2',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual(['req-1']);
  });

  it('工具全终态时返回空（不触发任何请求）', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
        requestId: 'req-1',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual([]);
  });

  it('撞审批未批准的 paused 不算残留（历史尾巴不会把每个回合都拖下水）', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [
          toolPart({
            pendingPermissionRequestId: 'perm-1',
            status: 'paused',
            toolCallId: 'a',
          }),
        ],
        requestId: 'req-old',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual([]);
  });

  it('提问工具挂 running 不算残留', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'running', toolCallId: 'q', toolName: 'question' })],
        requestId: 'req-1',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual([]);
  });

  it('没有 clientRequestId 的消息跳过（没有身份无法对账）', () => {
    const messages = [
      assistantMessage({ id: 'm1', parts: [toolPart({ status: 'running', toolCallId: 'a' })] }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual([]);
  });

  it('多个请求按出现顺序给出，并受 limit 约束', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'running', toolCallId: 'a' })],
        requestId: 'req-1',
      }),
      assistantMessage({
        id: 'm2',
        parts: [toolPart({ status: 'running', toolCallId: 'b' })],
        requestId: 'req-2',
      }),
      assistantMessage({
        id: 'm3',
        parts: [toolPart({ status: 'running', toolCallId: 'c' })],
        requestId: 'req-3',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual(['req-1', 'req-2']);
    expect(collectUnsettledRequestIds(messages, { limit: 1 })).toEqual(['req-1']);
    expect(collectUnsettledRequestIds(messages, { limit: 0 })).toEqual([]);
  });

  it('同一请求的多轮只出现一次', () => {
    const messages = [
      assistantMessage({
        id: 'm1',
        parts: [toolPart({ status: 'running', toolCallId: 'a' })],
        requestId: 'req-1',
      }),
      assistantMessage({
        id: 'm2',
        parts: [toolPart({ status: 'running', toolCallId: 'b' })],
        requestId: 'req-1:assistant:2',
      }),
    ];
    expect(collectUnsettledRequestIds(messages)).toEqual(['req-1']);
  });
});

describe('reconcileToolSettlement', () => {
  const instantSleep = async () => undefined;

  it('没有请求 id 时不发快照请求', async () => {
    const loadSnapshot = vi.fn();
    const result = await reconcileToolSettlement({
      clientRequestId: null,
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result).toEqual({ attempts: 0, settled: true, remaining: [] });
    expect(loadSnapshot).not.toHaveBeenCalled();
  });

  it('首拍就已全部结算时立即收工（正常路径不多发请求）', async () => {
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-1',
        }),
      ]);
    });
    const result = await reconcileToolSettlement({
      clientRequestId: 'req-1',
      delaysMs: [1, 1, 1, 1],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result).toEqual({ attempts: 1, settled: true, remaining: [] });
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
  });

  it('快照早于落库（本请求消息都没出现）不得判成已结算，要继续重试', async () => {
    let call = 0;
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      call += 1;
      // 第一拍：服务端只有别的会话内容（本请求尚未落库）
      if (call === 1) {
        onSnapshot([
          assistantMessage({
            id: 'other',
            parts: [toolPart({ status: 'running', toolCallId: 'zzz' })],
            requestId: 'req-other',
          }),
        ]);
        return;
      }
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-1',
        }),
      ]);
    });
    const result = await reconcileToolSettlement({
      clientRequestId: 'req-1',
      delaysMs: [1, 1, 1],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result).toEqual({ attempts: 2, settled: true, remaining: [] });
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('残留 running 会一直重试到退避用尽，并报出剩余的 toolCallId', async () => {
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'running', toolCallId: 'bash-a' })],
          requestId: 'req-1',
        }),
      ]);
    });
    const result = await reconcileToolSettlement({
      clientRequestId: 'req-1',
      delaysMs: [1, 1],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result.settled).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.remaining).toEqual(['bash-a']);
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('单档加载失败不终结整链', async () => {
    let call = 0;
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      call += 1;
      if (call === 1) throw new Error('network');
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-1',
        }),
      ]);
    });
    const result = await reconcileToolSettlement({
      clientRequestId: 'req-1',
      delaysMs: [1, 1, 1],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result).toEqual({ attempts: 2, settled: true, remaining: [] });
  });

  it('归属已换（切走会话 / 新流已起）时立刻停手', async () => {
    const loadSnapshot = vi.fn();
    const result = await reconcileToolSettlement({
      clientRequestId: 'req-1',
      delaysMs: [1, 1],
      isStillCurrent: () => false,
      loadSnapshot,
      sleep: instantSleep,
    });
    expect(result.settled).toBe(false);
    expect(result.attempts).toBe(0);
    expect(loadSnapshot).not.toHaveBeenCalled();
  });

  it('首档保持 800ms：压缩它会趁服务端写 idle 之前把 running 写回本地', () => {
    // 网关的收尾顺序是 `emitChunk(done)` → `setPersistedSessionStateStatus('idle')`，
    // 而快照回写对 `sessionStateStatus` 没有 streaming 守卫。首档改成 0～250ms 会把
    // 一条正在收敛的会话重新点亮成「进行中」。这条断言是那个取舍的守卫。
    expect(TOOL_SETTLEMENT_RECONCILE_DELAYS_MS[0]).toBe(800);
  });

  it('同一 requestId 的并发调用只跑一条链（watchdog 与收尾链不双倍请求）', async () => {
    const gate: { release: () => void } = { release: () => undefined };
    const wait = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-single-flight',
        }),
      ]);
    });
    const first = reconcileToolSettlement({
      clientRequestId: 'req-single-flight',
      delaysMs: [1],
      isStillCurrent: () => true,
      loadSnapshot,
      // 卡住第一条，确保第二条进来时名额已被占住。
      sleep: () => wait,
    });
    const second = await reconcileToolSettlement({
      clientRequestId: 'req-single-flight',
      delaysMs: [1],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep: async () => undefined,
    });
    // 让位语义：本次未参与，也没有发任何请求。
    expect(second).toEqual({ attempts: 0, settled: false, remaining: [] });
    expect(loadSnapshot).not.toHaveBeenCalled();

    gate.release();
    await expect(first).resolves.toEqual({ attempts: 1, settled: true, remaining: [] });
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
  });

  it('第一条链结束后名额交还，同一 requestId 可再次对账', async () => {
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: ChatMessage[]) => void) => {
      onSnapshot([
        assistantMessage({
          id: 'm1',
          parts: [toolPart({ status: 'completed', toolCallId: 'a' })],
          requestId: 'req-reentrant',
        }),
      ]);
    });
    const run = () =>
      reconcileToolSettlement({
        clientRequestId: 'req-reentrant',
        delaysMs: [1],
        isStillCurrent: () => true,
        loadSnapshot,
        sleep: async () => undefined,
      });
    await expect(run()).resolves.toEqual({ attempts: 1, settled: true, remaining: [] });
    // 名额未交还的话这里会拿到 `{ attempts: 0 }` —— 该请求将永久无法再对账。
    await expect(run()).resolves.toEqual({ attempts: 1, settled: true, remaining: [] });
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });
});
