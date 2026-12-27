// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readTeamComposerDraft,
  resetTeamComposerDraftsForTest,
  writeTeamComposerDraft,
} from './team-composer-drafts.js';
import { useTeamComposerDraft } from './use-team-composer-draft.js';

beforeEach(() => {
  resetTeamComposerDraftsForTest();
});

afterEach(() => {
  cleanup();
});

function renderDraftHook(sessionId: string | null) {
  return renderHook(({ id }: { id: string | null }) => useTeamComposerDraft(id), {
    initialProps: { id: sessionId },
  });
}

describe('useTeamComposerDraft — 页面内导航往返不丢草稿', () => {
  it('首次挂载即读回该会话已缓存的草稿', () => {
    writeTeamComposerDraft('s-a', '上次没发出去的半句话');

    const { result } = renderDraftHook('s-a');

    expect(result.current.input).toBe('上次没发出去的半句话');
  });

  it('输入即时落盘，重挂（对话视图按 key 重新挂载）后草稿仍在', () => {
    const first = renderDraftHook('s-a');

    act(() => {
      first.result.current.setInput('把登录页的按钮改成主色');
    });
    expect(readTeamComposerDraft('s-a')).toBe('把登录页的按钮改成主色');

    // 模拟「点『回到接待』→ 再点回该成员」：整树卸载后重新挂载。
    first.unmount();
    const second = renderDraftHook('s-a');

    expect(second.result.current.input).toBe('把登录页的按钮改成主色');
  });

  it('提交后清空输入不会复活旧草稿', () => {
    const first = renderDraftHook('s-a');
    act(() => {
      first.result.current.setInput('发送成功后应被回收');
    });

    act(() => {
      first.result.current.setInput('');
    });
    first.unmount();

    const second = renderDraftHook('s-a');
    expect(second.result.current.input).toBe('');
    expect(readTeamComposerDraft('s-a')).toBe('');
  });
});

describe('useTeamComposerDraft — 切会话换桶', () => {
  it('切到另一个会话时显示的是那个会话自己的草稿，不是上一个会话的', () => {
    const { result, rerender } = renderDraftHook('s-a');

    act(() => {
      result.current.setInput('A 的草稿');
    });

    rerender({ id: 's-b' });
    expect(result.current.input).toBe('');

    act(() => {
      result.current.setInput('B 的草稿');
    });
    expect(readTeamComposerDraft('s-a')).toBe('A 的草稿');
    expect(readTeamComposerDraft('s-b')).toBe('B 的草稿');

    rerender({ id: 's-a' });
    expect(result.current.input).toBe('A 的草稿');
  });

  it('切走再切回，两个会话的草稿各自独立保留', () => {
    writeTeamComposerDraft('s-b', 'B 早就存好的草稿');
    const { result, rerender } = renderDraftHook('s-a');

    act(() => {
      result.current.setInput('A 的内容');
    });
    rerender({ id: 's-b' });
    expect(result.current.input).toBe('B 早就存好的草稿');

    rerender({ id: 's-a' });
    expect(result.current.input).toBe('A 的内容');
  });

  it('会话 id 为空时不缓存草稿，也不会把内容带到下一个会话', () => {
    const { result, rerender } = renderDraftHook(null);

    act(() => {
      result.current.setInput('无会话时的输入');
    });
    expect(readTeamComposerDraft(null)).toBe('');

    rerender({ id: 's-a' });
    expect(result.current.input).toBe('');
  });
});

describe('useTeamComposerDraft — 同会话双实例实时同步（TB-004）', () => {
  it('同一会话挂载两个实例时，一端输入实时同步到另一端', () => {
    const first = renderDraftHook('s-dual');
    const second = renderDraftHook('s-dual');

    act(() => {
      first.result.current.setInput('抽屉里写了一半的草稿');
    });
    expect(second.result.current.input).toBe('抽屉里写了一半的草稿');

    act(() => {
      second.result.current.setInput('主对话区继续补全');
    });
    expect(first.result.current.input).toBe('主对话区继续补全');
  });

  it('一端清空草稿后另一端同步清空，且不会覆盖另一端正在编辑的其它会话', () => {
    const first = renderDraftHook('s-dual');
    const other = renderDraftHook('s-other');

    act(() => {
      first.result.current.setInput('待发送');
      other.result.current.setInput('别的会话草稿');
    });
    act(() => {
      first.result.current.setInput('');
    });
    expect(first.result.current.input).toBe('');
    expect(other.result.current.input).toBe('别的会话草稿');
  });
});
