import { createSessionsClient, type SessionsClient } from '@openAwork/web-client';
import { loadDefaultWorkspacePath } from './onboarding-storage';

type CreateSessionOptions = Parameters<SessionsClient['create']>[1];

/**
 * 创建会话并自动绑定首次 Host 配置保存的默认工作区。
 * 默认工作区缺失或绑定失败不阻塞会话创建（保留网关默认工作区）。
 */
export async function createSessionWithDefaultWorkspace(
  gatewayUrl: string,
  accessToken: string,
  opts?: CreateSessionOptions,
): Promise<Awaited<ReturnType<SessionsClient['create']>>> {
  const client = createSessionsClient(gatewayUrl);
  const session = await client.create(accessToken, opts);
  if (!session.id) return session;
  try {
    const workspacePath = await loadDefaultWorkspacePath();
    if (workspacePath.length > 0) {
      await client.warpWorkspace(accessToken, session.id, {
        workingDirectory: workspacePath,
      });
    }
  } catch {
    // 默认工作区可能已被移除；会话仍可在网关默认工作区下继续使用。
  }
  return session;
}
