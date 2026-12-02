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
  isSessionBusyState,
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
