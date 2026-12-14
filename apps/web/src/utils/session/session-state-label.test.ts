/**
 * 会话状态文案的唯一来源。
 *
 * 这些断言锁的是**词表本身**——它曾被四处分头维护，`paused` 出现「暂停」「已暂停」
 * 「等待处理」三种写法，于是同一个状态在首页、管理页、顶栏读起来像三件不同的事。
 * 改文案就是改产品语义，必须有人明确改这里 + 移动端手抄那份。
 */

import { describe, expect, it } from 'vitest';

import {
  formatSessionBusyLabel,
  formatSessionStateLabel,
  formatSessionStatusDotLabel,
  isSessionBusyState,
  resolveSessionStatusDot,
} from './session-state-label.js';

describe('formatSessionStateLabel', () => {
  it('三个主状态用固定词表', () => {
    expect(formatSessionStateLabel('running')).toBe('运行中');
    // 语义是「等审批 / 等回答」，不是「用户主动暂停了」。
    expect(formatSessionStateLabel('paused')).toBe('等待处理');
    expect(formatSessionStateLabel('idle')).toBe('空闲');
  });

  it('失败态单独一档', () => {
    expect(formatSessionStateLabel('error')).toBe('失败');
  });

  it('空值等价于空闲，不渲染 "null" / "undefined"', () => {
    expect(formatSessionStateLabel(null)).toBe('空闲');
    expect(formatSessionStateLabel(undefined)).toBe('空闲');
    expect(formatSessionStateLabel('')).toBe('空闲');
  });

  it('未识别的状态值原样透出（排障时能看出多了个新状态）', () => {
    expect(formatSessionStateLabel('compacting')).toBe('compacting');
  });
});

describe('formatSessionBusyLabel', () => {
  it('paused 与状态名同词（等待处理）', () => {
    expect(formatSessionBusyLabel('paused')).toBe('等待处理');
  });

  it('running 用「进行中」而不是「运行中」：这是动作态语境', () => {
    // 侧栏行的时间槽位回答「它还在动吗」，不是「它是什么状态」。
    // 与首页 meta 的「· 进行中」保持同一措辞。
    expect(formatSessionBusyLabel('running')).toBe('进行中');
  });

  it('其它值一律退回「进行中」（只有忙碌的行才会消费它）', () => {
    expect(formatSessionBusyLabel('idle')).toBe('进行中');
    expect(formatSessionBusyLabel(null)).toBe('进行中');
  });
});

describe('isSessionBusyState', () => {
  it('running 与 paused 都算忙', () => {
    expect(isSessionBusyState('running')).toBe(true);
    expect(isSessionBusyState('paused')).toBe(true);
  });

  it('idle / error / 空值都不算忙', () => {
    expect(isSessionBusyState('idle')).toBe(false);
    expect(isSessionBusyState('error')).toBe(false);
    expect(isSessionBusyState(null)).toBe(false);
    expect(isSessionBusyState(undefined)).toBe(false);
  });
});

/**
 * 状态点是「侧栏会话行」与「顶栏标签」共用的唯一判定
 * （`SessionRowIcon` / `TitlebarTab`），所以这里锁的是**两侧共同的行为**，
 * 不是某一个组件的实现细节。
 */
describe('resolveSessionStatusDot', () => {
  it('running / paused 优先于上一轮失败', () => {
    // 上一轮失败过、但用户已经重试并在跑：显示「运行中」而不是红点。
    expect(resolveSessionStatusDot('running', 'error')).toBe('running');
    expect(resolveSessionStatusDot('paused', 'error')).toBe('paused');
  });

  it('没在跑时，上一轮失败亮红点', () => {
    // 失败后 state_status 已回落到 idle —— 只看状态列会让「刚炸过」和「一直空闲」同形。
    expect(resolveSessionStatusDot('idle', 'error')).toBe('error');
  });

  it('未知状态值按「没在跑」处理，不吞掉失败标识', () => {
    expect(resolveSessionStatusDot('stopping', 'error')).toBe('error');
    expect(resolveSessionStatusDot(undefined, 'error')).toBe('error');
    expect(resolveSessionStatusDot(null, 'error')).toBe('error');
  });

  it('其余组合都不亮状态点', () => {
    expect(resolveSessionStatusDot('idle', null)).toBeNull();
    expect(resolveSessionStatusDot('idle', 'completed')).toBeNull();
    expect(resolveSessionStatusDot('idle', 'cancelled')).toBeNull();
    expect(resolveSessionStatusDot(undefined, undefined)).toBeNull();
  });
});

describe('formatSessionStatusDotLabel', () => {
  it('三档文案 + 空闲文案', () => {
    expect(formatSessionStatusDotLabel('running')).toBe('运行中');
    expect(formatSessionStatusDotLabel('paused')).toBe('等待处理');
    // 与 `formatSessionStateLabel('error')` 的「失败」有意不同：状态点没有上下文，
    // 必须说清是「上一轮」。
    expect(formatSessionStatusDotLabel('error')).toBe('上次运行失败');
    expect(formatSessionStatusDotLabel(null)).toBe('空闲');
  });
});
