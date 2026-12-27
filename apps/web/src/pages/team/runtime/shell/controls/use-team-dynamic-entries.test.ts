import { describe, expect, it } from 'vitest';
import type { HandoffEvent } from '../../../../../stores/team/team-events.js';
import { buildTeamDynamicScopeNodes } from './use-team-dynamic-entries.js';
import { buildTeamDynamicEntries, filterTeamDynamicEventsForScope } from './team-dynamic-events.js';

describe('buildTeamDynamicScopeNodes', () => {
  it('会合并 session 快照与 layer tree，并优先保留 layer tree 的父链', () => {
    const result = buildTeamDynamicScopeNodes({
      sessions: [
        { id: 'root', parentSessionId: null },
        { id: 'child-from-snapshot', parentSessionId: 'root' },
      ],
      layerNodes: [
        { sessionId: 'child-from-snapshot', parentSessionId: 'pm1-live-parent' },
        { sessionId: 'child-only-in-layer', parentSessionId: 'root' },
      ],
    });

    expect(result).toEqual(
      expect.arrayContaining([
        { id: 'root', parentSessionId: null },
        { id: 'child-from-snapshot', parentSessionId: 'pm1-live-parent' },
        { id: 'child-only-in-layer', parentSessionId: 'root' },
      ]),
    );
  });
});

describe('filterTeamDynamicEventsForScope', () => {
  const event = (overrides: Partial<HandoffEvent>): HandoffEvent => ({
    type: 'session.inbound.submitted',
    sessionId: 'root',
    timestamp: 1_000,
    payload: {},
    ...overrides,
  });

  it('普通用户输入不再重复进入团队动态，澄清类 inbound 仍保留', () => {
    const filtered = filterTeamDynamicEventsForScope(
      [
        event({ payload: { textPreview: '继续', messageType: 'user_input' } }),
        event({
          payload: {
            reason: 'needs_clarification',
            summary: '需要你补充部署目标',
            questions: [{ id: 'q1', question: '部署到哪个环境？' }],
          },
        }),
      ],
      new Set(['root']),
      'root',
    );

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.payload['reason']).toBe('needs_clarification');
  });
});

describe('buildTeamDynamicEntries', () => {
  it('默认保留最近 4 组动态并倒序，可显式放大 limit 供画布时间线使用', () => {
    const events: HandoffEvent[] = Array.from({ length: 6 }, (_, index) => ({
      type: 'handoff.completed',
      layer: 'pm1',
      sessionId: 'root',
      timestamp: 1_000 + index,
      payload: { summary: `事件 ${index}` },
    }));

    const defaultEntries = buildTeamDynamicEntries(events);
    expect(defaultEntries).toHaveLength(4);
    expect(defaultEntries[0]?.summary).toBe('事件 5');
    expect(defaultEntries[3]?.summary).toBe('事件 2');

    const expandedEntries = buildTeamDynamicEntries(events, 10);
    expect(expandedEntries).toHaveLength(6);
    expect(expandedEntries[0]?.summary).toBe('事件 5');
    expect(expandedEntries[0]?.layer).toBe('pm1');
  });
});
