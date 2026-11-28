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
   * `run_code` 的 JS 跑在网关本机（`node:vm`），只有它发起的子调用会走 SSH
   * 解析。绑定远端会话时这种「代码在本地、副作用在远端」的错位最容易被误读成
   * 「一切都在远端」，而代码本身能通过 vm 逃逸碰到本机文件系统——因此与
   * `interactive_bash` / `run_bash_in_background` 同口径：未实现远程执行就明确
   * 拒绝，而不是静默跑在本地。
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
