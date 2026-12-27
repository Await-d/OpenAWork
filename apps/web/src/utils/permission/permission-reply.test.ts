// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reply: vi.fn(async (): Promise<void> => {}),
}));

vi.mock('@openAwork/web-client', () => ({
  createPermissionsClient: () => ({
    reply: mocks.reply,
  }),
}));

import {
  isPermissionReplyAlreadyHandled,
  replyPermissionRequest,
  resolvePermissionReplyError,
} from './permission-reply.js';
import {
  isPermissionRequestLocallyResolved,
  markPermissionRequestResolved,
  resetLocallyResolvedPermissionRequestsForTesting,
} from './permission-resolved-registry.js';
import { subscribeSessionStreamResumeAttach } from '../session/session-stream-resume-events.js';

describe('resolvePermissionReplyError', () => {
  it('中文 409「权限请求已处理」应关闭弹层', () => {
    const error = Object.assign(new Error('权限请求已处理，无法重复提交。'), {
      status: 409,
      data: { error: '权限请求已处理，无法重复提交。' },
    });

    expect(isPermissionReplyAlreadyHandled(error)).toBe(true);
    expect(resolvePermissionReplyError(error)).toEqual({
      dismissPrompt: true,
      inlineMessage: '该权限请求已被处理，正在重新同步。',
      toastMessage: '权限请求已被处理，已重新同步状态。',
    });
  });

  it('404 应关闭弹层', () => {
    const error = Object.assign(new Error('目标权限请求不存在。'), {
      status: 404,
      data: { error: '目标权限请求不存在。' },
    });

    expect(resolvePermissionReplyError(error).dismissPrompt).toBe(true);
  });

  it('其它错误保留弹层并展示文案', () => {
    const error = Object.assign(new Error('网络异常，回复权限请求失败。'), {
      status: 500,
    });

    expect(resolvePermissionReplyError(error)).toEqual({
      dismissPrompt: false,
      inlineMessage: '网络异常，回复权限请求失败。',
    });
  });
});

describe('replyPermissionRequest', () => {
  beforeEach(() => {
    mocks.reply.mockClear();
    resetLocallyResolvedPermissionRequestsForTesting();
  });

  it('允许权限后会请求当前会话重新 attach 后台续跑流', async () => {
    const observed: string[] = [];
    const unsubscribe = subscribeSessionStreamResumeAttach((sessionId) => {
      observed.push(sessionId);
    });

    try {
      await replyPermissionRequest({
        decision: 'once',
        gatewayUrl: 'https://gateway.test',
        requestId: 'perm-1',
        sessionId: 'session-1',
        token: 'token-1',
      });
    } finally {
      unsubscribe();
    }

    expect(mocks.reply).toHaveBeenCalledWith('token-1', 'session-1', {
      requestId: 'perm-1',
      decision: 'once',
    });
    expect(observed).toEqual(['session-1']);
  });

  it('拒绝权限后不会触发后台续跑 attach', async () => {
    const observed: string[] = [];
    const unsubscribe = subscribeSessionStreamResumeAttach((sessionId) => {
      observed.push(sessionId);
    });

    try {
      await replyPermissionRequest({
        decision: 'reject',
        feedback: '不要执行',
        gatewayUrl: 'https://gateway.test',
        requestId: 'perm-2',
        sessionId: 'session-2',
        token: 'token-1',
      });
    } finally {
      unsubscribe();
    }

    expect(mocks.reply).toHaveBeenCalledWith('token-1', 'session-2', {
      requestId: 'perm-2',
      decision: 'reject',
      feedback: '不要执行',
    });
    expect(observed).toEqual([]);
  });

  it('本地已处理的权限请求不再次提交', async () => {
    markPermissionRequestResolved('perm-already-resolved');

    await expect(
      replyPermissionRequest({
        decision: 'once',
        gatewayUrl: 'https://gateway.test',
        requestId: 'perm-already-resolved',
        sessionId: 'session-1',
        token: 'token-1',
      }),
    ).resolves.toBeUndefined();

    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('同一权限请求并发回复时只提交一次', async () => {
    let resolveReply: (() => void) | undefined;
    mocks.reply.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveReply = resolve;
        }),
    );

    const input = {
      decision: 'once' as const,
      gatewayUrl: 'https://gateway.test',
      requestId: 'perm-in-flight',
      sessionId: 'session-1',
      token: 'token-1',
    };
    const firstReply = replyPermissionRequest(input);
    const secondReply = replyPermissionRequest({ ...input, decision: 'reject' });

    expect(mocks.reply).toHaveBeenCalledTimes(1);
    resolveReply?.();
    await expect(Promise.all([firstReply, secondReply])).resolves.toEqual([undefined, undefined]);
  });

  it('审批成功后登记为已处理，旧快照不会把它重新弹回', async () => {
    await replyPermissionRequest({
      decision: 'once',
      gatewayUrl: 'https://gateway.test',
      requestId: 'perm-resolved-ok',
      sessionId: 'session-1',
      token: 'token-1',
    });

    expect(isPermissionRequestLocallyResolved('perm-resolved-ok')).toBe(true);
  });

  it('409 幂等冲突同样登记为已处理，但错误继续上抛给调用方收口', async () => {
    mocks.reply.mockRejectedValueOnce(
      Object.assign(new Error('权限请求已处理，无法重复提交。'), { status: 409 }),
    );

    await expect(
      replyPermissionRequest({
        decision: 'once',
        gatewayUrl: 'https://gateway.test',
        requestId: 'perm-resolved-409',
        sessionId: 'session-1',
        token: 'token-1',
      }),
    ).rejects.toThrow('权限请求已处理，无法重复提交。');

    expect(isPermissionRequestLocallyResolved('perm-resolved-409')).toBe(true);
  });

  it('500 等真实失败不登记为已处理，保留待审批卡片供重试', async () => {
    mocks.reply.mockRejectedValueOnce(Object.assign(new Error('server error'), { status: 500 }));

    await expect(
      replyPermissionRequest({
        decision: 'once',
        gatewayUrl: 'https://gateway.test',
        requestId: 'perm-not-resolved',
        sessionId: 'session-1',
        token: 'token-1',
      }),
    ).rejects.toThrow('server error');

    expect(isPermissionRequestLocallyResolved('perm-not-resolved')).toBe(false);
  });
});
