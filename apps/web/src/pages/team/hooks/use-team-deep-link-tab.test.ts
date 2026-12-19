import { describe, expect, it } from 'vitest';
import { parseMiddleTabKey } from '../runtime/tabs/team-page-v2-tabs.js';
import { resolveTeamDeepLinkTab } from './use-team-deep-link-tab.js';

describe('resolveTeamDeepLinkTab', () => {
  it('会话对齐后解析合法 tab 并标记清理参数', () => {
    expect(
      resolveTeamDeepLinkTab({
        requestedTab: 'artifacts',
        requestedSessionId: 'team-1',
        selectedTeamId: 'team-1',
      }),
    ).toEqual({ tab: 'artifacts', clearParam: true });
  });

  it('URL 仍指向其他会话时等待，不覆盖当前会话的 tab', () => {
    expect(
      resolveTeamDeepLinkTab({
        requestedTab: 'review',
        requestedSessionId: 'team-2',
        selectedTeamId: 'team-1',
      }),
    ).toEqual({ tab: null, clearParam: false });
  });

  it('尚未选中会话或没有 tab 参数时不处理', () => {
    expect(
      resolveTeamDeepLinkTab({
        requestedTab: 'review',
        requestedSessionId: null,
        selectedTeamId: '',
      }),
    ).toEqual({ tab: null, clearParam: false });
    expect(
      resolveTeamDeepLinkTab({
        requestedTab: '   ',
        requestedSessionId: 'team-1',
        selectedTeamId: 'team-1',
      }),
    ).toEqual({ tab: null, clearParam: false });
  });

  it('会话对齐后清理非法 tab 值', () => {
    expect(
      resolveTeamDeepLinkTab({
        requestedTab: 'not-a-tab',
        requestedSessionId: 'team-1',
        selectedTeamId: 'team-1',
      }),
    ).toEqual({ tab: null, clearParam: true });
  });
});

describe('parseMiddleTabKey', () => {
  it('只接受当前团队页存在的 leaf key', () => {
    expect(parseMiddleTabKey(' conversation ')).toBe('conversation');
    expect(parseMiddleTabKey('artifacts')).toBe('artifacts');
    expect(parseMiddleTabKey('review')).toBe('review');
    expect(parseMiddleTabKey('unknown')).toBeNull();
    expect(parseMiddleTabKey(null)).toBeNull();
  });
});
