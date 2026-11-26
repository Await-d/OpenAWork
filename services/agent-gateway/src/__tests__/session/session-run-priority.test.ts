/**
 * 并发优先级判定的规则锁死。
 *
 * 这里断言的是「用户真的在等」与「网关自己在跑」的分界：团队会话的
 * `team-inbound:user_input:` 既是网关生成的内部键，又是用户正在打字的回合——判成
 * background 会让用户在主对话里点击发送后看到「排队中 · 等待执行槽位」。两条判定
 * （内部键 / 并发优先级）必须各自成立且**允许分叉**，本文件就是那个分叉的显式记录。
 */

import { describe, expect, it } from 'vitest';
import { isGatewayInternalRequestKey } from '../../handoff/store/gateway-internal-request-key.js';
import { resolveSessionRunPriority } from '../../session/session-run-priority.js';

const SAMPLE_UUID = '0f7d3a52-9c1e-4b7a-8d2f-3b6c5e4a1d90';

describe('resolveSessionRunPriority', () => {
  it('浏览器直发的回合键（随机 UUID）→ interactive', () => {
    expect(resolveSessionRunPriority(SAMPLE_UUID)).toBe('interactive');
  });

  it('团队会话里用户真的在打字（team-inbound:user_input:）→ interactive', () => {
    const key = `team-inbound:user_input:${SAMPLE_UUID}`;
    // 前提：它确实是「网关内部键」——两条判定刻意分叉，不能靠改注册表来「修」。
    expect(isGatewayInternalRequestKey(key)).toBe(true);
    expect(resolveSessionRunPriority(key)).toBe('interactive');
  });

  it.each([
    `team-inbound:clarification_answer:${SAMPLE_UUID}`,
    `team-inbound:progress_report:${SAMPLE_UUID}`,
    `team-inbound:escalation_request:${SAMPLE_UUID}`,
    `team-inbound:cancel_signal:${SAMPLE_UUID}`,
    `task-job:${SAMPLE_UUID}:1730000000000`,
    `task:${SAMPLE_UUID}:child:${SAMPLE_UUID}`,
    `handoff:${SAMPLE_UUID}:completed`,
    `reception:${SAMPLE_UUID}`,
    `reception-client:${'a'.repeat(48)}`,
    `cron-job-1-${SAMPLE_UUID}`,
    `permission:${SAMPLE_UUID}`,
  ])('后台来源 %s → background', (key) => {
    expect(isGatewayInternalRequestKey(key)).toBe(true);
    expect(resolveSessionRunPriority(key)).toBe('background');
  });
});
