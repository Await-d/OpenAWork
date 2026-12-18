import { SSHTerminalError } from '@openAwork/agent-core';
import { resolveSshSessionTarget } from '../ssh/ssh-session-target.js';
import { getSessionWorkingDirectory } from '../workspace/workspace-safety.js';
import { detectRemoteShell, remoteDirectoryCommand } from './ssh-terminal-directory.js';
import { peekSshService } from '../ssh/ssh-service.js';
import { attachSshTerminalProcess } from './ssh-terminal-process.js';
import {
  spawnPersistentTerminal,
  type SpawnPersistentTerminalInput,
  type SpawnPersistentTerminalResult,
} from './persistent-terminals.js';

export async function spawnSessionTerminal(
  input: SpawnPersistentTerminalInput,
): Promise<SpawnPersistentTerminalResult> {
  const target = resolveSshSessionTarget(input.sessionId, input.userId);
  if (!target) {
    // 本地会话未显式传 cwd 时，终端必须落在会话工作目录（包含导入的 worktree），
    // 不能落到网关进程的 cwd——那会把命令跑在主仓库 / 服务目录里。
    const sessionCwd = getSessionWorkingDirectory(input.sessionId);
    return spawnPersistentTerminal({
      ...input,
      cwd: input.cwd || sessionCwd || process.cwd(),
    });
  }
  const { connectionId } = target;
  const service = peekSshService();
  if (!service || !service.getConnection(input.userId, connectionId)) {
    throw new SSHTerminalError('SSH 连接不存在或不属于当前用户。');
  }
  const manager = service.getManager();
  if (manager.getStatus(connectionId) !== 'connected') {
    throw new SSHTerminalError('SSH 连接已断开，请重新连接后创建终端。');
  }
  if (!manager.openTerminal) throw new SSHTerminalError('SSH 连接不支持交互终端。');
  if (input.shellProfileId) {
    throw new SSHTerminalError('SSH 终端使用远程默认 Shell，请勿选择本地 Shell 配置。');
  }
  const cwd = input.cwd || target.workingDirectory || '.';
  const shell = await detectRemoteShell(manager, connectionId);
  const directory = remoteDirectoryCommand(shell, cwd);
  const checked = await manager.execCommand(connectionId, directory.command, { timeoutMs: 10_000 });
  if (checked.timedOut || checked.exitCode !== 0) {
    throw new SSHTerminalError(
      `SSH 工作目录不可访问：${cwd}。${checked.timedOut ? '目录检查超时' : checked.stderr.trim()}`,
    );
  }
  const channel = await manager.openTerminal(connectionId, { cols: 80, rows: 24 });
  try {
    return spawnPersistentTerminal({
      ...input,
      cwd: directory.cwd,
      processFactory: (options) => {
        const terminal = attachSshTerminalProcess(channel, options);
        terminal.write(directory.command);
        return terminal;
      },
    });
  } catch (error) {
    channel.destroy();
    throw error;
  }
}
