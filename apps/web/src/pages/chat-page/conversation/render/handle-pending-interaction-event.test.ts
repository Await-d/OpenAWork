import { describe, expect, it, vi } from 'vitest';
import { handlePendingInteractionEvent } from './handle-pending-interaction-event.js';
import { markPermissionRequestResolved } from '../../../../utils/permission/permission-resolved-registry.js';

describe('handlePendingInteractionEvent', () => {
  it('permission_asked 且未自动接受时会标记 pausedForPermission', () => {
    const onPermissionAsked = vi.fn();
    const requestSessionListRefresh = vi.fn();

    const result = handlePendingInteractionEvent({
      event: {
        type: 'permission_asked',
        requestId: 'r1',
        toolName: 'bash',
        scope: '*',
        reason: 'need permission',
        riskLevel: 'medium',
      },
      gatewayUrl: 'https://gw.test',
      isAutoAcceptEnabled: () => false,
      onPermissionAsked,
      onPermissionAskedAutoReplyFallback: vi.fn(),
      onPermissionReplied: vi.fn(),
      onQuestionAsked: vi.fn(),
      onQuestionReplied: vi.fn(),
      pausedForPermission: false,
      pausedForQuestion: false,
      requestSessionListRefresh,
      replyPermissionRequest: vi.fn(),
      sessionId: 's1',
      token: 'tok',
    });

    expect(onPermissionAsked).toHaveBeenCalled();
    expect(requestSessionListRefresh).toHaveBeenCalled();
    expect(result.pausedForPermission).toBe(true);
  });

  it('question_replied 会调用 onQuestionReplied 并保留 paused 标记', () => {
    const onQuestionReplied = vi.fn();
    const refreshCurrentSession = vi.fn();

    const result = handlePendingInteractionEvent({
      event: { type: 'question_replied', requestId: 'q1', status: 'answered' },
      gatewayUrl: 'https://gw.test',
      isAutoAcceptEnabled: () => false,
      onPermissionAsked: vi.fn(),
      onPermissionAskedAutoReplyFallback: vi.fn(),
      onPermissionReplied: vi.fn(),
      onQuestionAsked: vi.fn(),
      onQuestionReplied,
      pausedForPermission: false,
      pausedForQuestion: true,
      refreshCurrentSession,
      requestSessionListRefresh: vi.fn(),
      replyPermissionRequest: vi.fn(),
      sessionId: 's1',
      token: 'tok',
    });

    expect(onQuestionReplied).toHaveBeenCalled();
    expect(refreshCurrentSession).toHaveBeenCalled();
    expect(result.pausedForQuestion).toBe(true);
  });

  it('permission_replied 后重放的旧 permission_asked 不会重新弹回卡片', () => {
    const onPermissionAsked = vi.fn();
    const requestSessionListRefresh = vi.fn();
    const baseOptions = {
      gatewayUrl: 'https://gw.test',
      isAutoAcceptEnabled: () => true,
      onPermissionAsked,
      onPermissionAskedAutoReplyFallback: vi.fn(),
      onPermissionReplied: vi.fn(),
      onQuestionAsked: vi.fn(),
      onQuestionReplied: vi.fn(),
      pausedForPermission: true,
      pausedForQuestion: false,
      requestSessionListRefresh,
      replyPermissionRequest: vi.fn(async () => undefined),
      sessionId: 's1',
      token: 'tok',
    };

    handlePendingInteractionEvent({
      ...baseOptions,
      event: { type: 'permission_replied', requestId: 'perm-replayed', decision: 'session' },
    });
    const result = handlePendingInteractionEvent({
      ...baseOptions,
      event: {
        type: 'permission_asked',
        requestId: 'perm-replayed',
        toolName: 'bash',
        scope: 'pwd',
        reason: 'need permission',
        riskLevel: 'medium',
      },
    });

    expect(onPermissionAsked).not.toHaveBeenCalled();
    expect(baseOptions.replyPermissionRequest).not.toHaveBeenCalled();
    expect(requestSessionListRefresh).not.toHaveBeenCalled();
    expect(result.pausedForPermission).toBe(true);
  });

  it('自动接受回复遇 409 时按已处理收口，不回退展示审批卡片', async () => {
    const onPermissionAskedAutoReplyFallback = vi.fn();
    const replyPermissionRequest = vi.fn(async () => {
      throw Object.assign(new Error('权限请求已处理，无法重复提交。'), { status: 409 });
    });

    handlePendingInteractionEvent({
      event: {
        type: 'permission_asked',
        requestId: 'perm-auto-409',
        toolName: 'bash',
        scope: 'pwd',
        reason: 'need permission',
        riskLevel: 'medium',
      },
      gatewayUrl: 'https://gw.test',
      isAutoAcceptEnabled: () => true,
      onPermissionAsked: vi.fn(),
      onPermissionAskedAutoReplyFallback,
      onPermissionReplied: vi.fn(),
      onQuestionAsked: vi.fn(),
      onQuestionReplied: vi.fn(),
      pausedForPermission: false,
      pausedForQuestion: false,
      requestSessionListRefresh: vi.fn(),
      replyPermissionRequest,
      sessionId: 's1',
      token: 'tok',
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(replyPermissionRequest).toHaveBeenCalledTimes(1);
    expect(onPermissionAskedAutoReplyFallback).not.toHaveBeenCalled();
  });
});
