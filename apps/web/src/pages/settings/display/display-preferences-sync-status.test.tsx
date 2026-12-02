// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@openAwork/web-client', () => ({
  acquireRefresh: vi.fn(),
  createSettingsClient: vi.fn(),
}));

import { DisplayPreferencesSyncStatusRow } from './display-preferences-sync-status.js';
import { useDisplayPreferencesSyncStore } from '../../../stores/settings/display-preferences-sync.js';

const LAST_SYNCED_AT = '2026-11-29T12:32:44.000Z';

/** 与组件同一口径（UTC 解析 → 本地展示），但由断言侧独立计算，避免时区耦合。 */
const EXPECTED_SYNCED_AT = new Date(LAST_SYNCED_AT).toLocaleString('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

type SyncState = ReturnType<typeof useDisplayPreferencesSyncStore.getState>;

/** zustand v5 的 setState 要求完整 state（或 updater）；这里用合并式写入保持用例简短。 */
function setState(patch: Partial<SyncState>): void {
  useDisplayPreferencesSyncStore.setState((prev) => ({ ...prev, ...patch }));
}

beforeEach(() => {
  setState({ status: 'local', errorMessage: null, lastSyncedAt: null });
});

afterEach(() => {
  cleanup();
});

describe('DisplayPreferencesSyncStatusRow', () => {
  it('local 说明「同步通道未启用」，不能说成产品不支持同步', () => {
    render(<DisplayPreferencesSyncStatusRow />);

    // 旧文案「显示偏好仅保存在本地」会被读成「这个产品不做同步」——它真正的语义只是
    // 「本次同步通道没启用」，正是用户怀疑「只有客户端记录」的来源。
    expect(screen.getByRole('status').textContent).toContain('同步通道未启用');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('pending 表示改动还没落地，不能显示成「已同步」', () => {
    setState({ status: 'pending', lastSyncedAt: LAST_SYNCED_AT });
    render(<DisplayPreferencesSyncStatusRow />);

    const text = screen.getByRole('status').textContent ?? '';
    expect(text).toContain('正在保存到账号');
    expect(text).not.toContain('已同步');
  });

  it('loading 显示读取中', () => {
    setState({ status: 'loading' });
    render(<DisplayPreferencesSyncStatusRow />);

    expect(screen.getByRole('status').textContent).toContain('正在读取云端偏好');
  });

  it('synced 直接显示最近同步时间（不只挂在 tooltip 里）', () => {
    setState({ status: 'synced', lastSyncedAt: LAST_SYNCED_AT });
    render(<DisplayPreferencesSyncStatusRow />);

    const text = screen.getByRole('status').textContent ?? '';
    expect(text).toContain('已同步到账号');
    // 时间是「到底存没存上去」最直接的证据，必须可见（旧实现只写进 title，
    // 移动端与键盘用户都看不到）。
    expect(text).toContain(EXPECTED_SYNCED_AT);
  });

  it('synced 但缺时间时只显示状态，不留悬空分隔符', () => {
    setState({ status: 'synced', lastSyncedAt: null });
    render(<DisplayPreferencesSyncStatusRow />);

    const text = screen.getByRole('status').textContent ?? '';
    expect(text).toContain('已同步到账号');
    expect(text).not.toContain('·');
  });

  it('error 显示原因与重试入口，点击触发 retry', () => {
    const retry = vi.fn();
    setState({ status: 'error', errorMessage: '云端写入失败', retry });
    render(<DisplayPreferencesSyncStatusRow />);

    expect(screen.getByRole('status').textContent).toContain('同步失败');
    expect(screen.getByText('云端写入失败')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('非 error 状态不显示重试按钮', () => {
    setState({ status: 'synced', lastSyncedAt: LAST_SYNCED_AT });
    render(<DisplayPreferencesSyncStatusRow />);

    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });
});
