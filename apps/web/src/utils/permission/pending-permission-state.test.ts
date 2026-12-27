import { describe, expect, it } from 'vitest';
import type { PendingPermissionRequest } from '@openAwork/web-client';
import {
  toSessionPendingPermissionState,
  toSessionPendingPermissionStates,
} from './pending-permission-state.js';

function makeRequest(overrides: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest {
  return {
    requestId: 'perm-1',
    sessionId: 'session-1',
    toolName: 'bash',
    scope: 'bash pwd',
    reason: '读取目录',
    riskLevel: 'low',
    previewAction: 'bash pwd',
    status: 'pending',
    createdAt: '2026-07-16T07:30:45.000Z',
    ...overrides,
  };
}

describe('pending-permission-state', () => {
  it('toSessionPendingPermissionStates 保留同一会话的全部 pending 请求并过滤非 pending', () => {
    const states = toSessionPendingPermissionStates([
      makeRequest({ requestId: 'perm-1' }),
      makeRequest({ requestId: 'perm-2', scope: 'bash ls', previewAction: 'bash ls' }),
      makeRequest({ requestId: 'perm-done', status: 'approved', decision: 'once' }),
    ]);

    expect(states.map((state) => state.requestId)).toEqual(['perm-1', 'perm-2']);
    expect(states[0]?.targetSessionId).toBe('session-1');
  });

  it('toSessionPendingPermissionStates 透传 codePreview / always / alwaysGroups', () => {
    const alwaysGroups = [
      {
        statement: 'git status',
        partial: 'git status',
        base: 'git *',
      },
    ];
    const states = toSessionPendingPermissionStates([
      makeRequest({
        requestId: 'perm-ptc',
        toolName: 'run_code',
        scope: 'run_code:abc',
        codePreview: 'console.log(1)',
        always: ['run_code:*'],
        alwaysGroups,
      }),
    ]);

    expect(states).toHaveLength(1);
    expect(states[0]?.codePreview).toBe('console.log(1)');
    expect(states[0]?.always).toEqual(['run_code:*']);
    expect(states[0]?.alwaysGroups).toEqual(alwaysGroups);
  });

  it('toSessionPendingPermissionStates 保留 deciding（父代理裁决中）并透传 status', () => {
    const states = toSessionPendingPermissionStates([
      makeRequest({ requestId: 'perm-deciding', status: 'deciding' }),
    ]);

    expect(states).toHaveLength(1);
    expect(states[0]?.requestId).toBe('perm-deciding');
    expect(states[0]?.status).toBe('deciding');
  });

  it('toSessionPendingPermissionState 仍只取第一条 pending（兼容旧消费者）', () => {
    const state = toSessionPendingPermissionState([
      makeRequest({ requestId: 'perm-done', status: 'rejected', decision: 'reject' }),
      makeRequest({ requestId: 'perm-2', scope: 'bash ls', previewAction: 'bash ls' }),
      makeRequest({ requestId: 'perm-3', scope: 'bash pwd', previewAction: 'bash pwd' }),
    ]);

    expect(state?.requestId).toBe('perm-2');
  });
});
