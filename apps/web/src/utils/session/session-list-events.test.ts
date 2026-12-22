// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionPendingPermissionState } from '../permission/pending-permission-state.js';
import {
  getSessionPendingInteractionSnapshot,
  publishSessionPendingPermission,
  publishSessionPendingPermissions,
  subscribeSessionPendingPermission,
} from './session-list-events.js';

function makePermission(requestId: string): SessionPendingPermissionState {
  return {
    requestId,
    targetSessionId: 'session-1',
    toolName: 'bash',
    scope: 'bash pwd',
    reason: '读取目录',
    riskLevel: 'low',
    previewAction: 'bash pwd',
  };
}

const unsubscribers: Array<() => void> = [];

afterEach(() => {
  for (const unsubscribe of unsubscribers.splice(0)) {
    unsubscribe();
  }
  publishSessionPendingPermissions('session-1', []);
});

describe('session-list-events — 多条待审批权限', () => {
  it('publishSessionPendingPermissions 同时更新完整列表与首条兼容字段', () => {
    const permissions = [makePermission('perm-1'), makePermission('perm-2')];
    publishSessionPendingPermissions('session-1', permissions);

    const snapshot = getSessionPendingInteractionSnapshot();
    expect(snapshot.pendingPermissionsBySession.get('session-1')).toEqual(permissions);
    expect(snapshot.pendingPermissionBySession.get('session-1')).toEqual(permissions[0]);
  });

  it('订阅回调第三参会收到同一会话的完整待审批列表', async () => {
    const received: Array<{
      sessionId: string;
      permission: SessionPendingPermissionState | null;
      permissions: SessionPendingPermissionState[];
    }> = [];
    unsubscribers.push(
      subscribeSessionPendingPermission((sessionId, permission, permissions) => {
        received.push({ sessionId, permission, permissions });
      }),
    );

    const permissions = [makePermission('perm-1'), makePermission('perm-2')];
    publishSessionPendingPermissions('session-1', permissions);
    await Promise.resolve();

    expect(received).toHaveLength(1);
    expect(received[0]?.permission?.requestId).toBe('perm-1');
    expect(received[0]?.permissions.map((item) => item.requestId)).toEqual(['perm-1', 'perm-2']);
  });

  it('空列表发布清空完整列表与首条兼容字段', async () => {
    publishSessionPendingPermissions('session-1', [makePermission('perm-1')]);
    await Promise.resolve();

    publishSessionPendingPermissions('session-1', []);

    const snapshot = getSessionPendingInteractionSnapshot();
    expect(snapshot.pendingPermissionsBySession.has('session-1')).toBe(false);
    expect(snapshot.pendingPermissionBySession.has('session-1')).toBe(false);
  });

  it('单条发布仍写入完整列表', () => {
    publishSessionPendingPermission('session-1', makePermission('perm-1'));

    const snapshot = getSessionPendingInteractionSnapshot();
    expect(snapshot.pendingPermissionsBySession.get('session-1')).toEqual([
      makePermission('perm-1'),
    ]);
  });
});
