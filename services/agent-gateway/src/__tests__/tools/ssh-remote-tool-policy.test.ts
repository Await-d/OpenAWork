import { describe, expect, it } from 'vitest';
import {
  SSH_REMOTE_BLOCKED_TOOLS,
  SSH_REMOTE_EXECUTABLE_TOOLS,
  classifySshRemoteToolPolicy,
} from '../../tools/ssh-remote-execution.js';

/**
 * SSH 会话下的工具策略分类。
 *
 * 这组断言只钉**归属**，不测执行：分类错了，工具会在绑定远端的会话里静默
 * 操作网关本机（或反过来拒绝一个本该远端跑的工具），而两条路径都不会抛错，
 * 单测之外很难被发现。
 */
describe('SSH 远程工具策略', () => {
  it('已实现远程执行的工具归入 remote', () => {
    for (const tool of ['bash', 'read', 'write', 'edit', 'multi_edit', 'list', 'glob', 'grep']) {
      expect(classifySshRemoteToolPolicy(tool)).toBe('remote');
    }
  });

  /**
   * `run_bash_in_background` 的远端实现不在 `dispatchRemoteTool` 里，而在 handler
   * 层分流（`handlers/bash.ts` 读 `ctx.sshResolution` → `ssh-background-bash.ts`）。
   * 它仍必须归入 `remote`：归到 `unmanaged` 会让「绑定但连接不可用」时静默落到
   * 本地 spawn，正是这套策略要防的事故。
   */
  it('run_bash_in_background 归入 remote（连接不可用时与其它远程工具同口径拒绝）', () => {
    expect(SSH_REMOTE_EXECUTABLE_TOOLS.has('run_bash_in_background')).toBe(true);
    expect(classifySshRemoteToolPolicy('run_bash_in_background')).toBe('remote');
    expect(SSH_REMOTE_BLOCKED_TOOLS.has('run_bash_in_background')).toBe(false);
  });

  /**
   * `bash_output` / `bash_kill` 操作的是 `session_terminals` 注册表，与命令跑在
   * 哪台机器无关。归 `unmanaged` 才能在 SSH 连接断开时仍读到已结束终端的输出 ——
   * 归 `remote` 会被「连接不可用」直接拒掉，归 `blocked` 则永远用不了。
   */
  it('bash_output / bash_kill 不参与 SSH 管辖（registry 抽象与执行位置无关）', () => {
    for (const tool of ['bash_output', 'bash_kill']) {
      expect(classifySshRemoteToolPolicy(tool)).toBe('unmanaged');
      expect(SSH_REMOTE_BLOCKED_TOOLS.has(tool)).toBe(false);
      expect(SSH_REMOTE_EXECUTABLE_TOOLS.has(tool)).toBe(false);
    }
  });

  /**
   * `run_code` 的 JS 跑在网关本机（`node:vm`），只有它发起的子调用会走 SSH
   * 解析。绑定远端会话时这种「代码在本地、副作用在远端」的错位最容易被误读成
   * 「一切都在远端」，而代码本身能通过 vm 逃逸碰到本机文件系统——因此与
   * `interactive_bash` 同口径：未实现远程执行就明确拒绝，而不是静默跑在本地。
   */
  it('run_code 在 SSH 会话下被明确阻断，不静默跑在网关本机', () => {
    expect(SSH_REMOTE_BLOCKED_TOOLS.has('run_code')).toBe(true);
    expect(classifySshRemoteToolPolicy('run_code')).toBe('blocked');
    // 不能同时落在 remote 集合里（否则分类取决于判定顺序，属于隐式耦合）。
    expect(SSH_REMOTE_EXECUTABLE_TOOLS.has('run_code')).toBe(false);
  });

  it('未登记的本地专属工具保持 unmanaged', () => {
    expect(classifySshRemoteToolPolicy('computer_use')).toBe('unmanaged');
    expect(classifySshRemoteToolPolicy('todo_write')).toBe('unmanaged');
  });
});
