import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDispatchEnabled } from '../../dispatch/dispatch-scheduler.js';

/**
 * 派工开关的默认值契约。
 *
 * 曾经的反向默认（未设置即关闭）会让页面变成一个只有「当前网关未启用派工」的
 * 空页——创建入口整块隐藏，用户既用不了也不知道该改什么。默认值必须是开启，
 * 想停用的人显式设置关闭值。
 */
describe('isDispatchEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('未设置时默认开启', () => {
    vi.stubEnv('OPENAWORK_ENABLE_DISPATCH', '');
    expect(isDispatchEnabled()).toBe(true);
  });

  it.each(['0', 'false', 'off', 'FALSE', ' Off '])('显式关闭值 %s 判定为关闭', (raw) => {
    vi.stubEnv('OPENAWORK_ENABLE_DISPATCH', raw);
    expect(isDispatchEnabled()).toBe(false);
  });

  it.each(['1', 'true', 'on', 'yes'])('显式开启值 %s 判定为开启', (raw) => {
    vi.stubEnv('OPENAWORK_ENABLE_DISPATCH', raw);
    expect(isDispatchEnabled()).toBe(true);
  });
});
