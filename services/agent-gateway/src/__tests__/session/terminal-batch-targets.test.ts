/**
 * 终端批量操作的**目标集判定**契约（`session/terminal-batch-targets.ts`）。
 *
 * 这三档 mode 决定「点一下批量按钮到底会动到哪些终端」，它们各自的取舍都是需求，
 * 而不是随手写的过滤条件：
 *
 *  - `close`：面板可见集合（活终端 + `foreground` 的保留终态），**不**碰不展示的历史行。
 *  - `kill-active`：只取活跃行 —— 与单个 🗑 同语义（强杀、不删记录）。
 *  - `purge-closed`：取**全部**非活跃行（含 `killed` / `aborted` / agent 一次性命令），
 *    因为管理面板展示的就是这些；只清保留集合会让用户点了「清理」发现行还在。
 *
 * 这些判据不依赖 HTTP / DB，所以直接测纯函数 —— 一旦有人把某档的集合写窄或写宽，
 * 这里必须立刻红。
 */

import { describe, expect, it } from 'vitest';
import {
  isBatchTargetForMode,
  isPanelVisibleTerminal,
  PANEL_ACTIVE_STATUSES,
  PANEL_RETAINED_CLOSED_STATUSES,
} from '../../session/terminal-batch-targets.js';

/** 造一个「面板上看得见的活终端」。 */
const runningForeground = { kind: 'foreground', status: 'running' };
/** 造一个「已结束但被保留在面板上」的持久终端。 */
const exitedForeground = { kind: 'foreground', status: 'exited' };
/** 造一个「用户显式关掉」的持久终端（不在保留集合里）。 */
const killedForeground = { kind: 'foreground', status: 'killed' };
/** 造一个 agent 的一次性命令（`kind !== 'foreground'`）。 */
const backgroundCommand = { kind: 'background', status: 'running' };
const backgroundExited = { kind: 'background', status: 'exited' };

describe('面板可见集合（close 模式的目标集）', () => {
  it('活跃状态一律可见（含 idle —— 进程在、只是没输出）', () => {
    for (const status of ['running', 'idle', 'tmux-spawned']) {
      expect(PANEL_ACTIVE_STATUSES.has(status)).toBe(true);
      expect(isPanelVisibleTerminal({ kind: 'foreground', status })).toBe(true);
      // agent 的终端只要还活着，也在面板上（tab 条要能看到它）。
      expect(isPanelVisibleTerminal({ kind: 'background', status })).toBe(true);
    }
  });

  it('前台终端的「非用户主动终结」保留在面板上，供原地重启', () => {
    for (const status of ['exited', 'timeout', 'spawn_error', 'stale']) {
      expect(PANEL_RETAINED_CLOSED_STATUSES.has(status)).toBe(true);
      expect(isPanelVisibleTerminal({ kind: 'foreground', status })).toBe(true);
    }
  });

  it('用户显式终止（killed / aborted / tmux-killed）不算可见 —— 否则关闭永远收敛不了', () => {
    for (const status of ['killed', 'aborted', 'tmux-killed']) {
      expect(isPanelVisibleTerminal({ kind: 'foreground', status })).toBe(false);
    }
  });

  it('agent 一次性命令的终态不进面板（没有可继续的 shell）', () => {
    expect(isPanelVisibleTerminal(backgroundExited)).toBe(false);
  });
});

describe('mode 目标集', () => {
  it('close：等价于面板可见集合', () => {
    for (const target of [
      runningForeground,
      exitedForeground,
      killedForeground,
      backgroundCommand,
      backgroundExited,
    ]) {
      expect(isBatchTargetForMode(target, 'close')).toBe(isPanelVisibleTerminal(target));
    }
    // 具体锚点：killed 与 agent 终态不在目标里（这正是「关闭」不该顺手删历史行的体现）。
    expect(isBatchTargetForMode(killedForeground, 'close')).toBe(false);
    expect(isBatchTargetForMode(backgroundExited, 'close')).toBe(false);
  });

  it('kill-active：只要活跃行，终态一个都不碰', () => {
    expect(isBatchTargetForMode(runningForeground, 'kill-active')).toBe(true);
    // agent 的后台命令也是活跃进程，批量终止应当停掉它。
    expect(isBatchTargetForMode(backgroundCommand, 'kill-active')).toBe(true);
    expect(isBatchTargetForMode(exitedForeground, 'kill-active')).toBe(false);
    expect(isBatchTargetForMode(killedForeground, 'kill-active')).toBe(false);
    expect(isBatchTargetForMode(backgroundExited, 'kill-active')).toBe(false);
  });

  it('purge-closed：只要非活跃行，且比保留集合更宽（含 killed / agent 终态）', () => {
    expect(isBatchTargetForMode(exitedForeground, 'purge-closed')).toBe(true);
    // 这两条是关键：管理面板展示 killed 行，所以「清理已结束」必须能清掉它 ——
    // 若写成 `isPanelVisibleTerminal` 的反面之外的「保留集合」，用户点了清理会发现行还在。
    expect(isBatchTargetForMode(killedForeground, 'purge-closed')).toBe(true);
    expect(isBatchTargetForMode(backgroundExited, 'purge-closed')).toBe(true);
    expect(isBatchTargetForMode(runningForeground, 'purge-closed')).toBe(false);
    expect(isBatchTargetForMode(backgroundCommand, 'purge-closed')).toBe(false);
  });

  it('kill-active 与 purge-closed 恰好互补（同一行不会同时进两档，也不会两档都不进）', () => {
    for (const target of [
      runningForeground,
      exitedForeground,
      killedForeground,
      backgroundCommand,
      backgroundExited,
    ]) {
      const killed = isBatchTargetForMode(target, 'kill-active');
      const purged = isBatchTargetForMode(target, 'purge-closed');
      expect(killed).not.toBe(purged);
    }
  });
});
