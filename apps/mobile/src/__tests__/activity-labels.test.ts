import { describe, expect, it } from 'vitest';

import { resolveActivityLabel } from '../chat/activity-labels';

/**
 * 工具展示名。
 *
 * 判据只有两条：登记的必须译对（否则同一功能在列表和卡片里叫两个名字），
 * 未登记的必须原样返回（吞掉原名会让排障时对不上日志）。
 */
describe('活动展示名', () => {
  it('run_code 统一叫 PTC 模式，与 Web 卡片口径一致', () => {
    expect(resolveActivityLabel('run_code')).toBe('PTC 模式');
  });

  it('未登记的工具原样返回，不改写', () => {
    expect(resolveActivityLabel('read')).toBe('read');
    expect(resolveActivityLabel('bash')).toBe('bash');
    expect(resolveActivityLabel('mcp__github__create_issue')).toBe('mcp__github__create_issue');
  });

  it('空串不抛错（脏数据不该让面板整块崩掉）', () => {
    expect(resolveActivityLabel('')).toBe('');
  });
});
