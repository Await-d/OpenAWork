import { describe, expect, it } from 'vitest';
import { readSessionHostBadge } from './session-host';

describe('readSessionHostBadge', () => {
  it('有 sshConnectionId 显示 SSH，本地会话显示本机', () => {
    expect(readSessionHostBadge(JSON.stringify({ sshConnectionId: 'conn-1' }))).toBe('SSH');
    expect(readSessionHostBadge(JSON.stringify({ workingDirectory: '/local' }))).toBe('本机');
  });

  it('缺失 / 脏数据回退本机', () => {
    expect(readSessionHostBadge(undefined)).toBe('本机');
    expect(readSessionHostBadge('not-json')).toBe('本机');
    expect(readSessionHostBadge(JSON.stringify({ sshConnectionId: '   ' }))).toBe('本机');
  });
});
