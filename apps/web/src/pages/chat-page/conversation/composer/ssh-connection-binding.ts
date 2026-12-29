import { createSshClient, type SSHConnectionEntry } from '@openAwork/web-client';
import { useUIStateStore } from '../../../../stores/ui/uiState.js';
import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
} from '../../../../utils/session/session-list-events.js';
import { getSshConnectionMentionLabel } from './ssh-mention-items.js';

export interface BindSshReferenceInput {
  gatewayUrl: string;
  token: string;
  /** 当前会话 id；草稿态（无会话）传 null。 */
  sessionId: string | null;
  connection: SSHConnectionEntry;
}

export interface BindSshReferenceResult {
  /** `draft`：已记入草稿选择，新建会话时随 metadata 绑定；`bound`：已绑定到已有会话。 */
  kind: 'draft' | 'bound';
  label: string;
  connected: boolean;
}

/**
 * 把 `@ssh:` 选中的连接真正接到当前会话上：
 *
 * - 已有会话：调用 `/ssh/connections/:id/bind` 并显式清空旧 workingDirectory
 *   （`workingDirectory: null`），让工具执行回退到远端 `$HOME`，避免把本机路径
 *   误当远端目录；同时更新本地工作区视图（activeSessionWorkspace）让文件读取
 *   身份切到远端。
 * - 草稿态：记录 selectedSshConnectionId 并清空本地工作区路径，新建会话时由
 *   `run-ensure-session` 把 sshConnectionId 写入 metadata 完成绑定。
 */
export async function bindSshReferenceToSession(
  input: BindSshReferenceInput,
): Promise<BindSshReferenceResult> {
  const label = getSshConnectionMentionLabel(input.connection);
  const connected = input.connection.status === 'connected';

  if (!input.sessionId) {
    const state = useUIStateStore.getState();
    state.setSelectedSshConnectionId(input.connection.id);
    state.setSelectedWorkspacePath(null);
    state.setFileTreeRootPath(null);
    return { kind: 'draft', label, connected };
  }

  const previousWorkspace = useUIStateStore.getState().activeSessionWorkspace;
  // 已绑定同一连接时保留既有远端目录；换连接才清空旧 workingDirectory（可能是
  // 本机路径或上一台主机的目录，不能当远端基准目录继续用）。
  const boundToSameConnection =
    previousWorkspace?.sessionId === input.sessionId &&
    previousWorkspace.sshConnectionId === input.connection.id;
  await createSshClient(input.gatewayUrl).bind(
    input.token,
    input.connection.id,
    input.sessionId,
    boundToSameConnection ? undefined : { workingDirectory: null },
  );
  const state = useUIStateStore.getState();
  state.setActiveSessionWorkspace(
    input.sessionId,
    boundToSameConnection ? (previousWorkspace?.path ?? null) : null,
    input.connection.id,
  );
  state.setSelectedSshConnectionId(input.connection.id);
  // 会话 metadata 已在网关侧更新，通知当前会话/列表重新拉取，让 team 等视图
  // 同步到新的 SSH 身份（聊天页同时也会用 activeSessionWorkspace 立即更新）。
  requestCurrentSessionRefresh(input.sessionId);
  requestSessionListRefresh();
  return { kind: 'bound', label, connected };
}
