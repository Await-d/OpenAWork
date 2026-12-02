/**
 * 停止相关进程内状态的契约测试。
 *
 * 两条被锁住的不变量：
 *   1. 标记按 `userId + sessionId` 隔离——拿别的用户 / 别的会话去查不得命中。
 *   2. `shouldClearStopOnRequest` 必须与 `resolveSessionRunPriority` 同口径：
 *      `team-inbound:user_input:` 在内部键注册表里，但它代表「用户正在团队会话里打字」。
 *      判成内部键会让停止抑制**永久生效**（直到进程重启），这是本模块最容易回退的一处。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearChildCancelledByStop,
  clearSessionStoppedByUser,
  isChildCancelledByStop,
  isSessionStoppedByUser,
  markChildCancelledByStop,
  markSessionStoppedByUser,
  resetSessionStopStateForTests,
  shouldClearStopOnRequest,
} from '../../session/session-stop-state.js';

const USER_ID = 'u-stop-state';
const OTHER_USER_ID = 'u-stop-state-other';
const SESSION_ID = 'sess-stop-state';

beforeEach(() => {
  resetSessionStopStateForTests();
});

describe('stoppedByUser', () => {
  it('marks and clears per user + session', () => {
    expect(isSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID })).toBe(false);

    markSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID });
    expect(isSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID })).toBe(true);
    // 别的用户 / 别的会话不得命中。
    expect(isSessionStoppedByUser({ sessionId: SESSION_ID, userId: OTHER_USER_ID })).toBe(false);
    expect(isSessionStoppedByUser({ sessionId: 'sess-other', userId: USER_ID })).toBe(false);

    clearSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID });
    expect(isSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID })).toBe(false);
  });

  it('is idempotent on repeated marks', () => {
    markSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID });
    markSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID });
    clearSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID });
    expect(isSessionStoppedByUser({ sessionId: SESSION_ID, userId: USER_ID })).toBe(false);
  });
});

describe('shouldClearStopOnRequest', () => {
  it('treats plain client request ids as user interaction', () => {
    expect(shouldClearStopOnRequest('3f1c2a9e-0b1d-4f3a-9c2e-8a7b6d5c4e3f')).toBe(true);
  });

  it('treats team user input as user interaction despite being a gateway key', () => {
    // `isGatewayInternalRequestKey` 对它是 true，但那代表「用户在团队会话里打字」。
    expect(shouldClearStopOnRequest('team-inbound:user_input:3f1c2a9e')).toBe(true);
  });

  it('does not treat gateway background keys as user interaction', () => {
    expect(shouldClearStopOnRequest('task-job:sess-child:1700000000000')).toBe(false);
    expect(shouldClearStopOnRequest('cron-job-1-3f1c2a9e')).toBe(false);
    expect(shouldClearStopOnRequest('permission:3f1c2a9e')).toBe(false);
  });
});

describe('cancelledChildren', () => {
  it('marks, reads and clears per user + session', () => {
    expect(isChildCancelledByStop({ childSessionId: SESSION_ID, userId: USER_ID })).toBe(false);

    markChildCancelledByStop({ childSessionId: SESSION_ID, userId: USER_ID });
    expect(isChildCancelledByStop({ childSessionId: SESSION_ID, userId: USER_ID })).toBe(true);
    expect(isChildCancelledByStop({ childSessionId: SESSION_ID, userId: OTHER_USER_ID })).toBe(
      false,
    );

    clearChildCancelledByStop({ childSessionId: SESSION_ID, userId: USER_ID });
    expect(isChildCancelledByStop({ childSessionId: SESSION_ID, userId: USER_ID })).toBe(false);
  });
});
