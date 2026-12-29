import { describe, expect, it } from 'vitest';
import type { HandoffEntry, LayerNode } from '../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../runtime/data/role-layer-identity.js';
import {
  buildTeamHandoffEventGroups,
  DEFAULT_HANDOFF_EVENT_LIMIT,
} from './team-handoff-event-groups.js';

function handoff(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    id: 'h-1',
    state: 'running',
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    updatedAt: 1_000,
    ...overrides,
  };
}

const layerNodes = new Map<string, LayerNode>();

describe('buildTeamHandoffEventGroups', () => {
  it('把 handoff 映射为交接事件群组（层级名 / 摘要 / createdAt 取 startedAt）', () => {
    const groups = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({
          id: 'h-1',
          fromSessionId: 'root',
          toSessionId: 'c1',
          state: 'running',
          summary: '诊断结论已交接',
          startedAt: 2_000,
          updatedAt: 3_000,
        }),
      ],
      layerNodes,
      sessionId: 'root',
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      kind: 'handoff-event',
      key: 'handoff-event:h-1',
      createdAt: 2_000,
      event: {
        id: 'h-1',
        fromLabel: '接待层',
        toLabel: '规划层',
        state: 'running',
        summary: '诊断结论已交接',
        failureReason: null,
      },
    });
  });

  it('交接事件摘要去掉文件路径清单并只显示可读任务标题', () => {
    const [group] = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({
          id: 'h-clean',
          fromRoleLayer: 'pm2',
          toRoleLayer: 'executor',
          fromSessionId: 'root',
          toSessionId: 'c1',
          summary:
            '[crates/blog-server/src/db/post_repo.rs, docs/verification/a.md] 实现文章保存事务化与失败整体回滚 - 写入失败后恢复',
        }),
      ],
      layerNodes,
      sessionId: 'root',
    });
    expect(group?.event.summary).toBe('实现文章保存事务化与失败整体回滚');
    expect(group?.event.toLayerColor).toBe(getRoleLayerIdentity('executor').color);
  });

  it('交接事件附带处理耗时区间与领取成员（按目标会话反查 displayName）', () => {
    const nodes = new Map<string, LayerNode>([
      [
        'c1',
        {
          sessionId: 'c1',
          roleLayer: 'executor',
          parentSessionId: 'root',
          state: 'completed',
          displayName: '测试验证工程师',
        },
      ],
    ]);
    const [group] = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({
          id: 'h-timed',
          fromSessionId: 'root',
          toSessionId: 'c1',
          state: 'completed',
          createdAt: 1_000,
          startedAt: 2_000,
          endedAt: 122_000,
          updatedAt: 122_000,
        }),
      ],
      layerNodes: nodes,
      sessionId: 'root',
    });

    expect(group?.event).toMatchObject({
      startedAt: 2_000,
      endedAt: 122_000,
      claimedByLabel: '测试验证工程师',
    });
  });

  it('无 startedAt 时回退 createdAt；无 displayName 时 claimedByLabel 为空', () => {
    const [group] = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({
          id: 'h-no-display',
          fromSessionId: 'root',
          toSessionId: 'c-missing',
          state: 'running',
          createdAt: 1_000,
          updatedAt: 5_000,
        }),
      ],
      layerNodes,
      sessionId: 'root',
    });

    expect(group?.event).toMatchObject({
      startedAt: 1_000,
      endedAt: null,
      claimedByLabel: null,
    });
  });

  it('失败 handoff 的人性化失败原因；无 startedAt 时 createdAt 回落 updatedAt', () => {
    const [group] = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({
          id: 'h-failed',
          fromSessionId: 'root',
          toSessionId: 'c1',
          state: 'failed',
          failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
          updatedAt: 5_000,
        }),
      ],
      layerNodes,
      sessionId: 'root',
    });

    expect(group?.createdAt).toBe(5_000);
    expect(group?.event.state).toBe('failed');
    expect(group?.event.failureReason).toBe('生成超时');
  });

  it('只保留当前会话子树内的 handoff（层级节点未 hydrate 时靠端点闭包扩展）', () => {
    const groups = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({ id: 'h-1', fromSessionId: 'root', toSessionId: 'c1' }),
        handoff({ id: 'h-2', fromSessionId: 'c1', toSessionId: 'c2' }),
        handoff({ id: 'h-3', fromSessionId: 'x', toSessionId: 'y' }),
      ],
      layerNodes,
      sessionId: 'root',
    });

    expect(groups.map((group) => group.event.id)).toEqual(['h-1', 'h-2']);
  });

  it('按 createdAt 升序排序并只保留最近 limit 条', () => {
    const groups = buildTeamHandoffEventGroups({
      handoffs: [
        handoff({ id: 'h-300', fromSessionId: 'root', startedAt: 300 }),
        handoff({ id: 'h-100', fromSessionId: 'root', startedAt: 100 }),
        handoff({ id: 'h-200', fromSessionId: 'root', startedAt: 200 }),
      ],
      layerNodes,
      sessionId: 'root',
      limit: 2,
    });

    expect(groups.map((group) => group.event.id)).toEqual(['h-200', 'h-300']);
  });

  it('默认最多保留最近 40 条', () => {
    const handoffs = Array.from({ length: DEFAULT_HANDOFF_EVENT_LIMIT + 5 }, (_, index) =>
      handoff({
        id: `h-${index}`,
        fromSessionId: 'root',
        startedAt: index + 1,
        updatedAt: index + 1,
      }),
    );

    const groups = buildTeamHandoffEventGroups({
      handoffs,
      layerNodes,
      sessionId: 'root',
    });

    expect(groups).toHaveLength(DEFAULT_HANDOFF_EVENT_LIMIT);
    expect(groups[0]?.event.id).toBe('h-5');
    expect(groups.at(-1)?.event.id).toBe(`h-${DEFAULT_HANDOFF_EVENT_LIMIT + 4}`);
  });
});
