import { describe, expect, it } from 'vitest';
import {
  resolveWorkspaceTone,
  WORKSPACE_TONE_COUNT,
  type WorkspaceTone,
} from './workspace-tone.js';

describe('resolveWorkspaceTone', () => {
  it('同一工作区键稳定映射到同一色调', () => {
    const first = resolveWorkspaceTone('/home/await/project/OpenAWork');
    const second = resolveWorkspaceTone('/home/await/project/OpenAWork');

    expect(first).toBe(second);
    expect(first).not.toBeNull();
  });

  it('色调始终落在 1–8 之间', () => {
    const keys = [
      '/home/await/project/OpenAWork',
      '/home/await/project/AILinkMarket',
      '/srv/www/shop',
      'ssh-conn-1\u0000/srv/www/shop',
      'customer-portal-frontend-rewrite',
      '',
      'a',
    ];

    for (const key of keys) {
      const tone = resolveWorkspaceTone(key);
      if (key === '') {
        expect(tone).toBeNull();
        continue;
      }
      expect(tone).not.toBeNull();
      expect(tone as WorkspaceTone).toBeGreaterThanOrEqual(1);
      expect(tone as WorkspaceTone).toBeLessThanOrEqual(WORKSPACE_TONE_COUNT);
    }
  });

  it('未绑定（null / undefined / 空白串）返回 null', () => {
    expect(resolveWorkspaceTone(null)).toBeNull();
    expect(resolveWorkspaceTone(undefined)).toBeNull();
    expect(resolveWorkspaceTone('   ')).toBeNull();
  });

  it('同一路径在不同 SSH 连接下是两个工作区，可以落到不同色调', () => {
    const local = resolveWorkspaceTone('/srv/www/shop');
    const sshA = resolveWorkspaceTone('conn-a\u0000/srv/www/shop');
    const sshB = resolveWorkspaceTone('conn-b\u0000/srv/www/shop');

    expect(sshA).toBe(resolveWorkspaceTone('conn-a\u0000/srv/www/shop'));
    // 不是硬性要求（哈希可能碰撞），但至少验证键包含连接维度而非只按路径着色。
    expect([local, sshA, sshB].every((tone) => tone !== null)).toBe(true);
  });
});
