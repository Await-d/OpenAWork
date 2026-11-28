/**
 * 降级终端「以交互终端重建」入口的判定契约。
 *
 * 核心风险有两条：
 *  - 判太宽 → 对**救不回来**的终端给出按钮（agent 一次性命令 / SSH），点了报错；
 *  - 判太窄 → 用户只能「关掉重开」，丢掉当前标签与它的输出历史。
 *
 * 另外 `interactive` 缺省（旧后端不回报能力）时必须**不提示**：那会把「这个版本的
 * 网关没说」误报成「这台机器的终端坏了」。
 */
import { describe, expect, it } from 'vitest';
import {
  DEGRADED_TERMINAL_HINT,
  DEGRADED_TERMINAL_LABEL,
  canRebuildAsInteractive,
  rebuildActionLabel,
  rebuildActionTitle,
} from './terminal-degraded-repair.js';

const base = {
  status: 'exited',
  kind: 'foreground',
  interactive: false,
  persistent: true,
  transport: 'local',
} as const;

describe('canRebuildAsInteractive', () => {
  it('已结束的本地持久前台终端：可重建', () => {
    expect(canRebuildAsInteractive(base)).toBe(true);
  });

  it('stale（跨网关重启留下的行）同样可重建', () => {
    expect(canRebuildAsInteractive({ ...base, status: 'stale' })).toBe(true);
  });

  it('能力未知（interactive 缺省）不提示，避免误报', () => {
    expect(canRebuildAsInteractive({ ...base, interactive: undefined })).toBe(false);
  });

  it('已经是真 PTY（interactive: true）不需要重建', () => {
    expect(canRebuildAsInteractive({ ...base, interactive: true })).toBe(false);
  });

  it('仍在运行：不可重启（会 409 terminal_running）', () => {
    expect(canRebuildAsInteractive({ ...base, status: 'running' })).toBe(false);
  });

  it('非前台 / 非持久（agent 一次性命令）：没有可继续的 shell', () => {
    expect(canRebuildAsInteractive({ ...base, kind: 'background' })).toBe(false);
    expect(canRebuildAsInteractive({ ...base, persistent: false })).toBe(false);
    expect(canRebuildAsInteractive({ ...base, persistent: undefined })).toBe(false);
  });

  it('SSH 通道：channel 已随连接消失，重启不能变成起本地 shell', () => {
    expect(canRebuildAsInteractive({ ...base, transport: 'ssh' })).toBe(false);
  });
});

describe('文案', () => {
  it('提示正文说清降级范围（含具体失效的键位）', () => {
    for (const hint of ['Ctrl+C', 'Ctrl+Z', 'Tab', 'TUI']) {
      expect(DEGRADED_TERMINAL_HINT).toContain(hint);
    }
    expect(DEGRADED_TERMINAL_LABEL).toContain('降级终端');
  });

  it('按钮文案与 title 都不为空且互不相同', () => {
    expect(rebuildActionLabel().length).toBeGreaterThan(0);
    expect(rebuildActionTitle().length).toBeGreaterThan(0);
    expect(rebuildActionLabel()).not.toBe(rebuildActionTitle());
  });
});
