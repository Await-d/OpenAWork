import { beforeEach, describe, expect, it } from 'vitest';
import {
  computeTeamEventsReconnectDelay,
  dispatchTeamEvent,
  resolveTeamEventsLivenessAction,
  getTeamNotificationEventKey,
  hydrateClarificationStore,
  hydrateNotificationStore,
  hydrateTeamRuntimeStores,
  resolveTeamEventsCloseStrategy,
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
  useTeamNotificationStore,
} from './team-events.js';
import { clearRollbackTombstones, useRollbackTombstoneStore } from './rollback-tombstones.js';
import { useTeamToolCallStore, useTeamUsageStore } from './team-usage.js';

beforeEach(() => {
  useHandoffStore.getState().clear();
  useLayerStore.getState().clear();
  useClarificationStore.getState().clear();
  useTeamNotificationStore.getState().clear();
  useTeamUsageStore.getState().clear();
  useTeamToolCallStore.getState().clear();
  clearRollbackTombstones();
});

describe('computeTeamEventsReconnectDelay', () => {
  it('按指数退避增长并封顶', () => {
    expect(computeTeamEventsReconnectDelay(0)).toBe(2000);
    expect(computeTeamEventsReconnectDelay(1)).toBe(4000);
    expect(computeTeamEventsReconnectDelay(2)).toBe(8000);
    expect(computeTeamEventsReconnectDelay(10)).toBe(30000);
  });
});

describe('resolveTeamEventsLivenessAction (§0.150 半开探活)', () => {
  it('服务端活动在容忍窗口内时继续发送 ping', () => {
    expect(
      resolveTeamEventsLivenessAction({
        msSinceLastServerActivity: 10_000,
        livenessTimeoutMs: 40_000,
      }),
    ).toBe('ping');
  });

  it('刚好等于容忍窗口时仍发 ping（边界不误杀）', () => {
    expect(
      resolveTeamEventsLivenessAction({
        msSinceLastServerActivity: 40_000,
        livenessTimeoutMs: 40_000,
      }),
    ).toBe('ping');
  });

  it('服务端静默超过容忍窗口时判定为 reconnect（半开 → 拆除重连）', () => {
    expect(
      resolveTeamEventsLivenessAction({
        msSinceLastServerActivity: 40_001,
        livenessTimeoutMs: 40_000,
      }),
    ).toBe('reconnect');
  });

  it('使用默认容忍窗口（无显式参数）', () => {
    // 默认 40s：单次丢失 pong（15s 间隔）不会误判，长期静默才 reconnect。
    expect(resolveTeamEventsLivenessAction({ msSinceLastServerActivity: 16_000 })).toBe('ping');
    expect(resolveTeamEventsLivenessAction({ msSinceLastServerActivity: 60_000 })).toBe(
      'reconnect',
    );
  });
});

describe('resolveTeamEventsCloseStrategy', () => {
  it('认证失败时停止重连', () => {
    expect(
      resolveTeamEventsCloseStrategy({
        closeCode: 1008,
        lastErrorCode: 'UNAUTHORIZED',
        manualDisconnect: false,
        online: true,
      }),
    ).toEqual({
      lastError: 'team-events 认证失效，请重新登录后再连接。',
      shouldReconnect: false,
      state: 'stopped',
    });
  });

  it('离线时保持 offline 并等待恢复', () => {
    expect(
      resolveTeamEventsCloseStrategy({
        closeCode: 1006,
        lastErrorCode: null,
        manualDisconnect: false,
        online: false,
      }),
    ).toEqual({
      lastError: '当前网络离线，等待网络恢复。',
      shouldReconnect: true,
      state: 'offline',
    });
  });

  it('手动断开时直接 stopped', () => {
    expect(
      resolveTeamEventsCloseStrategy({
        closeCode: 1000,
        lastErrorCode: null,
        manualDisconnect: true,
        online: true,
      }),
    ).toEqual({
      lastError: null,
      shouldReconnect: false,
      state: 'stopped',
    });
  });
});

describe('hydrateTeamRuntimeStores', () => {
  it('会用 runtime snapshot 重建 handoff 与 layer 状态', () => {
    hydrateTeamRuntimeStores({
      handoffs: [
        {
          claimedAt: '2026-05-25T10:00:00.000Z',
          clientRequestId: 'round-1',
          completedAt: null,
          createdAt: '2026-05-25T10:00:00.000Z',
          failureReason: null,
          fromRoleLayer: 'pm2',
          fromSessionId: 'session-pm2',
          id: 'handoff-1',
          recoverableFailure: true,
          retryCount: 2,
          startedAt: '2026-05-25T10:00:05.000Z',
          state: 'running',
          toRoleLayer: 'executor',
          toSessionId: 'session-executor',
          updatedAt: '2026-05-25T10:01:00.000Z',
        },
      ],
      sessions: [
        {
          id: 'session-pm2',
          parentSessionId: 'session-pm1',
          roleLayer: 'pm2',
          stateStatus: 'running',
          title: 'PM2 Session',
        },
        {
          id: 'session-executor',
          parentSessionId: 'session-pm2',
          roleInstance: {
            rootSessionId: 'session-root',
            roleLayer: 'executor',
            personaKey: 'executor:frontend',
            displayName: '前端开发者',
          },
          roleLayer: 'executor',
          stateStatus: 'idle',
          title: 'Executor Session',
        },
      ],
    });

    const handoff = useHandoffStore.getState().handoffs.get('handoff-1');
    expect(handoff).toMatchObject({
      clientRequestId: 'round-1',
      createdAt: Date.parse('2026-05-25T10:00:00.000Z'),
      failureReason: null,
      fromSessionId: 'session-pm2',
      id: 'handoff-1',
      fromRoleLayer: 'pm2',
      recoverableFailure: true,
      retryCount: 2,
      sessionId: 'session-executor',
      state: 'running',
      toSessionId: 'session-executor',
      toRoleLayer: 'executor',
    });
    expect(handoff?.startedAt).toBe(Date.parse('2026-05-25T10:00:05.000Z'));

    expect(useLayerStore.getState().nodes.get('session-pm2')).toMatchObject({
      parentSessionId: 'session-pm1',
      roleLayer: 'pm2',
      sessionId: 'session-pm2',
      state: 'running',
      title: 'PM2 Session',
    });
    expect(useLayerStore.getState().nodes.get('session-executor')).toMatchObject({
      parentSessionId: 'session-pm2',
      rootSessionId: 'session-root',
      roleLayer: 'executor',
      personaKey: 'executor:frontend',
      displayName: '前端开发者',
      sessionId: 'session-executor',
      state: 'idle',
      title: 'Executor Session',
    });
  });

  it('executor:qa 会话与 QA / verify handoff 投影到测试层（不改原始协议）', () => {
    hydrateTeamRuntimeStores({
      handoffs: [
        {
          claimedAt: '2026-12-26T10:00:00.000Z',
          completedAt: '2026-12-26T10:05:00.000Z',
          failureReason: null,
          fromRoleLayer: 'pm2',
          fromSessionId: 'session-pm2',
          id: 'handoff-qa',
          payload: {
            assignedMember: {
              id: 'executor-qa',
              personaKey: 'executor:qa',
              specialty: 'qa',
            },
            taskProfile: { kind: 'verify', surface: 'backend' },
          },
          startedAt: '2026-12-26T10:00:05.000Z',
          state: 'completed',
          toRoleLayer: 'executor',
          toSessionId: 'session-qa',
          updatedAt: '2026-12-26T10:05:00.000Z',
        },
        {
          claimedAt: null,
          completedAt: null,
          failureReason: null,
          fromRoleLayer: 'pm2',
          fromSessionId: 'session-pm2',
          id: 'handoff-review',
          payload: { taskProfile: { kind: 'review', surface: 'cross-cutting' } },
          startedAt: null,
          state: 'pending',
          toRoleLayer: 'reviewer',
          toSessionId: null,
          updatedAt: '2026-12-26T10:06:00.000Z',
        },
      ],
      sessions: [
        {
          id: 'session-qa',
          parentSessionId: 'session-pm2',
          roleInstance: {
            rootSessionId: 'session-root',
            roleLayer: 'executor',
            personaKey: 'executor:qa',
            displayName: '测试验证工程师',
          },
          roleLayer: 'executor',
          stateStatus: 'idle',
          title: '测试验证工程师',
        },
      ],
    });

    expect(useHandoffStore.getState().handoffs.get('handoff-qa')?.toRoleLayer).toBe('tester');
    expect(useHandoffStore.getState().handoffs.get('handoff-review')?.toRoleLayer).toBe('reviewer');
    expect(useLayerStore.getState().nodes.get('session-qa')).toMatchObject({
      personaKey: 'executor:qa',
      roleLayer: 'tester',
    });
  });

  it('SQLite 无时区 UTC 时间戳按 UTC 解析（避免东八区错成 8 小时前）', () => {
    hydrateTeamRuntimeStores({
      handoffs: [
        {
          claimedAt: '2026-12-25 11:55:44',
          completedAt: null,
          failureReason: null,
          fromRoleLayer: 'pm2',
          fromSessionId: 'session-pm2',
          id: 'handoff-utc',
          retryCount: 0,
          startedAt: '2026-12-25 11:55:44',
          state: 'running',
          toRoleLayer: 'executor',
          toSessionId: 'session-executor',
          updatedAt: '2026-12-25 11:55:44',
        },
      ],
      sessions: [
        {
          id: 'session-executor',
          parentSessionId: 'session-pm2',
          roleLayer: 'executor',
          stateStatus: 'running',
          title: 'Executor',
          updatedAt: '2026-12-25 11:56:59',
        },
      ],
    });

    const expectedUpdatedAt = Date.UTC(2026, 11, 25, 11, 55, 44);
    expect(useHandoffStore.getState().handoffs.get('handoff-utc')?.updatedAt).toBe(
      expectedUpdatedAt,
    );
    expect(useHandoffStore.getState().handoffs.get('handoff-utc')?.startedAt).toBe(
      expectedUpdatedAt,
    );
    expect(useLayerStore.getState().nodes.get('session-executor')?.updatedAt).toBe(
      Date.UTC(2026, 11, 25, 11, 56, 59),
    );
  });
});

describe('dispatchTeamEvent · 角色实例展示', () => {
  it('handoff.started 会把 assignedMember 写入 layer 节点', () => {
    dispatchTeamEvent({
      type: 'handoff.started',
      taskId: 'handoff-role-instance',
      sessionId: 'session-executor',
      timestamp: 100,
      payload: {
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
        fromSessionId: 'session-pm2',
        toSessionId: 'session-executor',
        state: 'running',
        assignedMember: {
          id: 'executor-frontend',
          displayName: '前端开发者',
          personaKey: 'executor:frontend',
          specialty: 'frontend',
        },
      },
    });

    expect(useLayerStore.getState().nodes.get('session-executor')).toMatchObject({
      displayName: '前端开发者',
      parentSessionId: 'session-pm2',
      personaKey: 'executor:frontend',
      roleLayer: 'executor',
      sessionId: 'session-executor',
      state: 'running',
    });
  });
});

describe('useClarificationStore.push · 结构化选项', () => {
  it('会从载荷读取合法 options 并带到澄清项', () => {
    useClarificationStore.getState().push({
      type: 'artifact.needs-clarification',
      sessionId: 'pm1-session',
      timestamp: 100,
      payload: {
        fromSessionId: 'pm1-session',
        clarifications: [
          {
            id: 'q-options',
            question: '是否确认？',
            context: '',
            options: [
              { label: '确认', description: '共识达成', recommended: true },
              { label: '需修改' },
            ],
          },
        ],
      },
    });

    const item = useClarificationStore.getState().items.find((entry) => entry.id === 'q-options');
    expect(item?.options).toEqual([
      { label: '确认', description: '共识达成', recommended: true },
      { label: '需修改' },
    ]);
  });
  it('非法选项元素逐个跳过，全非法时该题不带 options', () => {
    useClarificationStore.getState().push({
      type: 'artifact.needs-clarification',
      sessionId: 'pm1-session',
      timestamp: 100,
      payload: {
        fromSessionId: 'pm1-session',
        clarifications: [
          {
            id: 'q-mixed',
            question: '混合非法',
            context: '',
            options: [{ label: '有效选项' }, { label: 42 }, { label: '   ' }, null],
          },
          {
            id: 'q-all-invalid',
            question: '全部非法',
            context: '',
            options: ['text', { recommended: true }],
          },
        ],
      },
    });

    const items = useClarificationStore.getState().items;
    expect(items.find((entry) => entry.id === 'q-mixed')?.options).toEqual([{ label: '有效选项' }]);
    expect(items.find((entry) => entry.id === 'q-all-invalid')?.options).toBeUndefined();
  });
});

describe('useClarificationStore · 规范身份与轮次收敛', () => {
  function pushClarifications(
    entries: Array<{ id: string; question: string }>,
    round?: number,
  ): void {
    useClarificationStore.getState().push({
      type: 'artifact.needs-clarification',
      sessionId: 'pm1-session',
      timestamp: round ?? 0,
      payload: {
        fromSessionId: 'pm1-session',
        ...(round !== undefined ? { round } : {}),
        clarifications: entries,
      },
    });
  }

  it('按 id 去重的同时保存剥离轮次后缀的 nodeId', () => {
    pushClarifications([{ id: '__grill_confirm__@r3', question: '确认？' }], 3);
    pushClarifications([{ id: '__grill_confirm__@r3', question: '确认？' }], 3);

    const items = useClarificationStore.getState().items;
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('__grill_confirm__@r3');
    expect(items[0]?.nodeId).toBe('__grill_confirm__');
  });

  it('同一 nodeId 的旧轮次被新一轮取代后不再计入 pendingCount', () => {
    pushClarifications([{ id: '__grill_confirm__@r0', question: '确认？' }], 0);
    pushClarifications([{ id: '__grill_confirm__@r1', question: '确认？' }], 1);

    expect(useClarificationStore.getState().items).toHaveLength(2);
    expect(useClarificationStore.getState().pendingCount).toBe(1);
  });

  it('不同 nodeId 各自计为待回答', () => {
    pushClarifications(
      [
        { id: 'goal', question: '目标？' },
        { id: '__grill_confirm__@r0', question: '确认？' },
      ],
      0,
    );

    expect(useClarificationStore.getState().pendingCount).toBe(2);
  });

  it('runtime 恢复缺少 nodeId 时按传输 id 补齐', () => {
    useClarificationStore.getState().replaceFromRuntime([
      {
        id: '__grill_confirm__@r2',
        sessionId: 'pm1-session',
        fromSessionId: 'pm1-session',
        question: '确认？',
        context: '',
        createdAt: 1,
        status: 'pending',
      },
    ]);

    const item = useClarificationStore.getState().items[0];
    expect(item?.nodeId).toBe('__grill_confirm__');
  });
});

describe('hydrateClarificationStore', () => {
  it('会把 options 透传给 runtime 恢复的澄清项', () => {
    hydrateClarificationStore([
      {
        context: '',
        createdAt: 10,
        fromSessionId: 'pm1-session',
        id: 'q-options',
        options: [
          { label: '确认', description: '共识达成', recommended: true },
          { label: '需修改' },
        ],
        question: '是否确认？',
        sessionId: 'pm1-session',
        status: 'pending',
      },
    ]);

    const item = useClarificationStore.getState().items.find((entry) => entry.id === 'q-options');
    expect(item?.options).toEqual([
      { label: '确认', description: '共识达成', recommended: true },
      { label: '需修改' },
    ]);
  });

  it('会用 runtime snapshot 覆盖待处理项，并保留本地已答/已忽略状态', () => {
    useClarificationStore.getState().markAnswered('local-answered', '已有答案');
    useClarificationStore.setState({
      items: [
        {
          id: 'local-answered',
          nodeId: 'local-answered',
          sessionId: 'pm1-session',
          fromSessionId: 'pm1-session',
          question: '已有问题',
          context: '已有上下文',
          createdAt: 1,
          status: 'answered',
          answer: '已有答案',
          answeredAt: 2,
        },
      ],
      pendingCount: 0,
    });

    hydrateClarificationStore([
      {
        context: '登录模块',
        createdAt: 10,
        fromSessionId: 'pm1-session',
        id: 'q-1',
        question: '认证方式？',
        sessionId: 'pm1-session',
        status: 'pending',
      },
      {
        context: '已有上下文',
        createdAt: 1,
        fromSessionId: 'pm1-session',
        id: 'local-answered',
        question: '已有问题',
        sessionId: 'pm1-session',
        status: 'pending',
      },
    ]);

    const items = useClarificationStore.getState().items;
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'q-1',
          status: 'pending',
        }),
        expect.objectContaining({
          id: 'local-answered',
          status: 'answered',
          answer: '已有答案',
        }),
      ]),
    );
    expect(items.find((item) => item.id === 'q-1')?.nodeId).toBe('q-1');
    expect(useClarificationStore.getState().pendingCount).toBe(1);
  });
});

describe('hydrateNotificationStore', () => {
  it('会合并 runtime 恢复通知并按唯一键去重', () => {
    useTeamNotificationStore.getState().push({
      layer: 'pm2',
      payload: { summary: '已存在通知' },
      sessionId: 'session-1',
      taskId: 'task-1',
      timestamp: 100,
      type: 'escalation_request',
    });

    hydrateNotificationStore([
      {
        layer: 'pm2',
        payload: { summary: '已存在通知' },
        sessionId: 'session-1',
        taskId: 'task-1',
        timestamp: 100,
        type: 'escalation_request',
      },
      {
        layer: 'executor',
        payload: { summary: '执行进度 3/5' },
        sessionId: 'session-2',
        taskId: 'task-2',
        timestamp: 200,
        type: 'progress_report',
      },
    ]);

    const state = useTeamNotificationStore.getState();
    expect(state.events).toHaveLength(2);
    expect(state.unreadCount).toBe(2);
    expect(state.events[1]).toMatchObject({
      type: 'progress_report',
      payload: { summary: '执行进度 3/5' },
    });
  });
});

describe('useTeamNotificationStore read lifecycle', () => {
  it('markEventRead / markEventUnread 会和 unreadCount 保持一致', () => {
    const first = {
      layer: 'pm2',
      payload: { summary: '阻塞通知' },
      sessionId: 'session-1',
      taskId: 'task-1',
      timestamp: 100,
      type: 'escalation_request',
    } as const;
    const second = {
      layer: 'executor',
      payload: { summary: '执行进度 3/5' },
      sessionId: 'session-2',
      taskId: 'task-2',
      timestamp: 200,
      type: 'progress_report',
    } as const;

    useTeamNotificationStore.getState().push(first);
    useTeamNotificationStore.getState().push(second);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(2);

    const firstKey = getTeamNotificationEventKey(first);
    useTeamNotificationStore.getState().markEventRead(firstKey);
    expect(useTeamNotificationStore.getState().readEventKeys.has(firstKey)).toBe(true);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(1);

    useTeamNotificationStore.getState().markEventUnread(firstKey);
    expect(useTeamNotificationStore.getState().readEventKeys.has(firstKey)).toBe(false);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(2);
  });

  it('事件滚出 100 条窗口后，readEventKeys 不会无界增长且 unreadCount 一致', () => {
    const store = useTeamNotificationStore.getState();
    // 推 60 条并全部标记已读：events 与 readEventKeys 都是 60。
    for (let i = 0; i < 60; i += 1) {
      const event = {
        payload: { summary: `批次A-${i}` },
        sessionId: `sa-${i}`,
        taskId: `ta-${i}`,
        timestamp: 1_000 + i,
        type: 'progress_report',
      } as const;
      store.push(event);
      useTeamNotificationStore.getState().markEventRead(getTeamNotificationEventKey(event));
    }
    expect(useTeamNotificationStore.getState().events).toHaveLength(60);
    expect(useTeamNotificationStore.getState().readEventKeys.size).toBe(60);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(0);

    // 再推 100 条新事件（不标记已读）：events 封顶 100，最早的 60 条全部被挤出。
    for (let i = 0; i < 100; i += 1) {
      useTeamNotificationStore.getState().push({
        payload: { summary: `批次B-${i}` },
        sessionId: `sb-${i}`,
        taskId: `tb-${i}`,
        timestamp: 2_000 + i,
        type: 'progress_report',
      });
    }

    const finalState = useTeamNotificationStore.getState();
    // events 封顶 100。
    expect(finalState.events).toHaveLength(100);
    // 被挤出的已读事件其 key 已从 readEventKeys 清除（不再无界增长）：
    // 存活的 100 条全是未读的批次B，故 readEventKeys 应为空。
    expect(finalState.readEventKeys.size).toBe(0);
    // unreadCount 与存活缓冲一致：100 条都未读。
    expect(finalState.unreadCount).toBe(100);
    // readEventKeys 中的每个 key 都必须对应一条仍存活的事件。
    const survivingKeys = new Set(finalState.events.map(getTeamNotificationEventKey));
    for (const key of finalState.readEventKeys) {
      expect(survivingKeys.has(key)).toBe(true);
    }
  });
});

describe('useHandoffStore · 请求载荷摘要', () => {
  it('事件携带的 clientRequestId 与 createdAt 会写入 handoff entry，供本轮统计识别', () => {
    const store = useHandoffStore.getState();
    store.applyEvent({
      type: 'handoff.created',
      taskId: 'h-round-meta',
      sessionId: 'sess-round',
      timestamp: 1_800_000_000_000,
      payload: {
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
        state: 'pending',
        clientRequestId: 'team-inbound:user_input:round-a',
        createdAt: '2026-12-27 06:00:00',
      },
    });
    expect(useHandoffStore.getState().handoffs.get('h-round-meta')).toMatchObject({
      clientRequestId: 'team-inbound:user_input:round-a',
      createdAt: Date.UTC(2026, 11, 27, 6, 0, 0),
    });
  });

  it('接待→规划 handoff 使用可读阶段摘要并固定', () => {
    const store = useHandoffStore.getState();
    store.applyEvent({
      type: 'handoff.created',
      taskId: 'h-summary-1',
      sessionId: 'sess-1',
      timestamp: 1,
      payload: {
        fromRoleLayer: 'reception',
        toRoleLayer: 'pm1',
        state: 'pending',
        sourceIntent: '原始意图',
        rewrittenIntent: '改写后的意图',
      },
    });
    expect(useHandoffStore.getState().handoffs.get('h-summary-1')?.summary).toBe(
      '分析需求并制定执行计划',
    );

    // 后续事件不带 summary 字段时不覆盖已固定的 summary
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId: 'h-summary-1',
      sessionId: 'sess-1',
      timestamp: 2,
      payload: { state: 'running' },
    });
    expect(useHandoffStore.getState().handoffs.get('h-summary-1')?.summary).toBe(
      '分析需求并制定执行计划',
    );
  });

  it('payload 无可用文案时仍给出可读阶段摘要', () => {
    useHandoffStore.getState().applyEvent({
      type: 'handoff.created',
      taskId: 'h-summary-2',
      sessionId: 'sess-2',
      timestamp: 1,
      payload: { fromRoleLayer: 'pm1', toRoleLayer: 'pm2', state: 'pending' },
    });
    expect(useHandoffStore.getState().handoffs.get('h-summary-2')?.summary).toBe(
      '整理任务清单并安排执行',
    );
  });

  it('执行任务的摘要会去掉文件索引清单', () => {
    useHandoffStore.getState().applyEvent({
      type: 'handoff.created',
      taskId: 'h-summary-path',
      sessionId: 'sess-path',
      timestamp: 1,
      payload: {
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
        state: 'pending',
        goal: '[crates/blog-server/src/db/post_repo.rs, docs/a.md] 实现文章保存事务化与失败整体回滚 - 写入失败后恢复',
      },
    });
    expect(useHandoffStore.getState().handoffs.get('h-summary-path')?.summary).toBe(
      '实现文章保存事务化与失败整体回滚',
    );
  });

  it('会保留事件里的真实 fromSessionId / toSessionId', () => {
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId: 'h-session-ids',
      sessionId: 'pm2-session',
      timestamp: 10,
      payload: {
        fromRoleLayer: 'pm1',
        toRoleLayer: 'pm2',
        fromSessionId: 'pm1-session',
        toSessionId: 'pm2-session',
        state: 'running',
      },
    });

    expect(useHandoffStore.getState().handoffs.get('h-session-ids')).toMatchObject({
      fromSessionId: 'pm1-session',
      sessionId: 'pm2-session',
      toSessionId: 'pm2-session',
    });
  });

  it('会保留 handoff.failed 事件里的失败原因、重试轮次与可恢复标记', () => {
    useHandoffStore.getState().applyEvent({
      type: 'handoff.failed',
      taskId: 'h-failure-meta',
      sessionId: 'sess-failed',
      timestamp: 20,
      payload: {
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
        state: 'failed',
        reason: 'runner-fail',
        retryCount: 3,
        recoverableFailure: true,
      },
    });

    expect(useHandoffStore.getState().handoffs.get('h-failure-meta')).toMatchObject({
      failureReason: 'runner-fail',
      recoverableFailure: true,
      retryCount: 3,
      state: 'failed',
    });
  });
});

describe('useHandoffStore · 事件单调性守卫 (#9)', () => {
  it('较旧 timestamp 的乱序事件不会让状态从 completed 回退', () => {
    const taskId = 'h-mono-1';
    // 正常推进到终态 completed（timestamp=300）
    useHandoffStore.getState().applyEvent({
      type: 'handoff.created',
      taskId,
      sessionId: 'sess-mono',
      timestamp: 100,
      payload: { fromRoleLayer: 'pm2', toRoleLayer: 'executor', state: 'pending' },
    });
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId,
      sessionId: 'sess-mono',
      timestamp: 200,
      payload: { state: 'running' },
    });
    useHandoffStore.getState().applyEvent({
      type: 'handoff.completed',
      taskId,
      sessionId: 'sess-mono',
      timestamp: 300,
      payload: { state: 'completed' },
    });
    expect(useHandoffStore.getState().handoffs.get(taskId)?.state).toBe('completed');
    expect(useHandoffStore.getState().handoffs.get(taskId)?.endedAt).toBe(300);

    // 断连补发：一条**较旧**的 running 事件（timestamp=200）迟到。必须被丢弃，
    // 不能把状态回退成 running、也不能清掉 endedAt。
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId,
      sessionId: 'sess-mono',
      timestamp: 200,
      payload: { state: 'running' },
    });
    expect(useHandoffStore.getState().handoffs.get(taskId)?.state).toBe('completed');
    expect(useHandoffStore.getState().handoffs.get(taskId)?.endedAt).toBe(300);
    expect(useHandoffStore.getState().handoffs.get(taskId)?.updatedAt).toBe(300);
  });

  it('合法的 retry（running→pending，timestamp 更新）仍被接受', () => {
    const taskId = 'h-mono-2';
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId,
      sessionId: 'sess-retry',
      timestamp: 100,
      payload: { fromRoleLayer: 'pm2', toRoleLayer: 'executor', state: 'running' },
    });
    expect(useHandoffStore.getState().handoffs.get(taskId)?.state).toBe('running');

    // recovery 把 running 退回 pending（retry）：带**更新**的 timestamp，应被接受。
    useHandoffStore.getState().applyEvent({
      type: 'handoff.requeued',
      taskId,
      sessionId: 'sess-retry',
      timestamp: 500,
      payload: { state: 'pending' },
    });
    expect(useHandoffStore.getState().handoffs.get(taskId)?.state).toBe('pending');
    expect(useHandoffStore.getState().handoffs.get(taskId)?.updatedAt).toBe(500);
  });

  it('相同 timestamp 的事件仍被接受（>= 边界）', () => {
    const taskId = 'h-mono-3';
    useHandoffStore.getState().applyEvent({
      type: 'handoff.started',
      taskId,
      sessionId: 'sess-eq',
      timestamp: 100,
      payload: { fromRoleLayer: 'pm2', toRoleLayer: 'executor', state: 'running' },
    });
    useHandoffStore.getState().applyEvent({
      type: 'handoff.completed',
      taskId,
      sessionId: 'sess-eq',
      timestamp: 100,
      payload: { state: 'completed' },
    });
    expect(useHandoffStore.getState().handoffs.get(taskId)?.state).toBe('completed');
  });
});

describe('dispatchTeamEvent · 度量遥测事件不污染通知 / handoff store', () => {
  it('team_usage 事件只进 usage store，不进 notification / handoff store', () => {
    dispatchTeamEvent({
      // 后端复用 session.substate.changed 作为遥测信封类型
      type: 'session.substate.changed',
      sessionId: 'sess-telemetry',
      timestamp: 10,
      payload: {
        __teamEventKind: 'team_usage',
        sessionId: 'sess-telemetry',
        layer: 'pm1',
        provider: 'anthropic',
        inputTokens: 120,
        outputTokens: 30,
        costUsd: 0.05,
      },
    });

    // 不进"待回复"通知列表（否则会被大量阶段更新刷屏 + 触发 reload 风暴）
    expect(useTeamNotificationStore.getState().events).toHaveLength(0);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(0);
    // 不进 handoff store
    expect(useHandoffStore.getState().handoffs.size).toBe(0);
    // 进 usage store
    expect(useTeamUsageStore.getState().byLayer.get('pm1')?.inputTokens).toBe(120);
    expect(useTeamUsageStore.getState().total.count).toBe(1);
  });

  it('team_tool_call / team_timing 同样不进通知列表', () => {
    useLayerStore.getState().addNode({
      sessionId: 'sess-t2',
      roleLayer: 'pm2',
      parentSessionId: null,
      state: 'running',
    });
    dispatchTeamEvent({
      type: 'session.substate.changed',
      sessionId: 'sess-t2',
      timestamp: 11,
      payload: {
        __teamEventKind: 'team_tool_call',
        sessionId: 'sess-t2',
        agentId: 'critic',
        toolName: 'read',
        durationMs: 40,
        success: false,
        errorMessage: 'denied',
      },
    });
    dispatchTeamEvent({
      type: 'session.substate.changed',
      sessionId: 'sess-t2',
      timestamp: 12,
      payload: { __teamEventKind: 'team_timing', sessionId: 'sess-t2', totalMs: 1500 },
    });
    expect(useTeamNotificationStore.getState().events).toHaveLength(0);
    expect(useTeamToolCallStore.getState().bySession.get('sess-t2')).toEqual({
      invocations: 1,
      failures: 1,
    });
    expect(useTeamToolCallStore.getState().byLayer.get('pm2')).toEqual({
      invocations: 1,
      failures: 1,
    });
    expect(useTeamToolCallStore.getState().byAgent.get('critic')?.get('read')).toBe(1);
    expect(useTeamToolCallStore.getState().bySessionTool.get('sess-t2')?.get('read')).toMatchObject(
      {
        invocations: 1,
        failures: 1,
        totalDurationMs: 40,
      },
    );
  });

  it('session 工具明细不会串入其他 session 的全局累计', () => {
    useLayerStore.getState().addNode({
      sessionId: 'sess-a',
      roleLayer: 'pm1',
      parentSessionId: null,
      state: 'running',
    });
    useLayerStore.getState().addNode({
      sessionId: 'sess-b',
      roleLayer: 'pm2',
      parentSessionId: null,
      state: 'running',
    });

    dispatchTeamEvent({
      type: 'session.substate.changed',
      sessionId: 'sess-a',
      timestamp: 1,
      payload: {
        __teamEventKind: 'team_tool_call',
        sessionId: 'sess-a',
        agentId: 'agent-a',
        toolName: 'read',
        durationMs: 15,
        success: true,
      },
    });
    dispatchTeamEvent({
      type: 'session.substate.changed',
      sessionId: 'sess-b',
      timestamp: 2,
      payload: {
        __teamEventKind: 'team_tool_call',
        sessionId: 'sess-b',
        agentId: 'agent-b',
        toolName: 'read',
        durationMs: 25,
        success: true,
      },
    });

    expect(useTeamToolCallStore.getState().byTool.get('read')?.invocations).toBe(2);
    expect(useTeamToolCallStore.getState().bySessionTool.get('sess-a')?.get('read')).toMatchObject({
      invocations: 1,
      totalDurationMs: 15,
    });
    expect(useTeamToolCallStore.getState().bySessionTool.get('sess-b')?.get('read')).toMatchObject({
      invocations: 1,
      totalDurationMs: 25,
    });
  });

  it('真正的 session.substate.changed（无 __teamEventKind）仍进通知列表', () => {
    dispatchTeamEvent({
      type: 'session.substate.changed',
      sessionId: 'sess-real',
      timestamp: 13,
      payload: { substate: 'drafting_spec' },
    });
    expect(useTeamNotificationStore.getState().events).toHaveLength(1);
    expect(useTeamNotificationStore.getState().events[0]?.type).toBe('session.substate.changed');
  });
});

describe('dispatchTeamEvent · session.messages.rolled_back', () => {
  const rollbackEvent = {
    type: 'session.messages.rolled_back',
    sessionId: 'root',
    timestamp: 5_000,
    payload: {
      sessionId: 'root',
      cutoffMessageId: 'msg-cutoff',
      cutoffTimeMs: 1_000,
      tombstoneAtMs: 2_000,
      removedMessageIds: ['msg-cutoff'],
      invalidatedClientRequestIds: ['req-1'],
      affectedSessionIds: ['root', 'child'],
    },
  };

  it('回执写入作废窗口，事件进入通知缓冲区但不产生未读', () => {
    dispatchTeamEvent(rollbackEvent);

    const windows = useRollbackTombstoneStore.getState().windows;
    expect(windows).toHaveLength(1);
    expect(windows[0]?.key).toBe('msg-cutoff');
    expect(windows[0]?.affectedSessionIds).toEqual(new Set(['root', 'child']));

    expect(useTeamNotificationStore.getState().events).toHaveLength(1);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(0);
  });

  it('重复投递同一回执保持幂等', () => {
    dispatchTeamEvent(rollbackEvent);
    dispatchTeamEvent(rollbackEvent);

    expect(useRollbackTombstoneStore.getState().windows).toHaveLength(1);
  });

  it('applied === false 的空操作回执不写入作废窗口', () => {
    dispatchTeamEvent({
      ...rollbackEvent,
      payload: {
        ...rollbackEvent.payload,
        applied: false,
        removedMessageIds: [],
        invalidatedClientRequestIds: [],
      },
    });

    expect(useRollbackTombstoneStore.getState().windows).toHaveLength(0);
  });

  it('payload 形状不完整时忽略回执且不抛错', () => {
    expect(() =>
      dispatchTeamEvent({
        type: 'session.messages.rolled_back',
        sessionId: 'root',
        timestamp: 5_000,
        payload: { sessionId: 'root' },
      }),
    ).not.toThrow();
    expect(useRollbackTombstoneStore.getState().windows).toHaveLength(0);
  });
});
