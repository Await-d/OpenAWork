import { isPrimaryAdminUser } from '../infra/auth.js';
import type { PersistedSshConnection } from './ssh-store.js';

export class SshCredentialPolicyError extends Error {
  override readonly name = 'SshCredentialPolicyError';
}

/** 网关操作系统凭证仅授予部署管理员；普通用户使用自己的密码或粘贴私钥。 */
export function requireSshCredentialAccess(connection: PersistedSshConnection): void {
  const usesHostCredentials =
    connection.authType === 'agent' ||
    ((connection.authType === 'key' || connection.authType === 'key-password') &&
      !connection.privateKey &&
      Boolean(connection.privateKeyPath));
  if (!usesHostCredentials) return;
  // 按 user id 判定而不是 `email === ADMIN_EMAIL`：账号可被自助修改，按邮箱判定
  // 会让改过账号的管理员突然失去「使用网关主机凭据」的能力。
  if (!isPrimaryAdminUser(connection.userId)) {
    throw new SshCredentialPolicyError(
      '网关私钥文件与 ssh-agent 仅供部署管理员使用，请使用自己的粘贴私钥或密码。',
    );
  }
}
