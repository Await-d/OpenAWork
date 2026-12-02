// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GatewayRuntimeConfig,
  GatewayStorageInfo,
  StorageMigrationResult,
  StorageRollbackResult,
} from '@openAwork/web-client';
import { GatewayDeploymentSection } from './gateway-deployment-section.js';
import type { GatewayStorageConsoleState } from './use-gateway-storage-info.js';

/**
 * 回滚入口的可见性与行为。
 *
 * 两条不能退让的口径：
 * 1. **没有可回滚目标时不渲染按钮**——渲染一个必然 409 的按钮，用户会以为功能坏了；
 * 2. 说明文案必须写清「反向同步」而不是「回到旧快照」，否则用户会以为迁移后新增的
 *    会话会消失（这正是他们不敢点回滚的原因）。
 */

const INFO: GatewayStorageInfo = {
  dataDir: '/data/new',
  dataDirSource: 'bootstrap',
  databasePath: '/data/new/openAwork.db',
  databasePathSource: 'default',
  containerized: false,
  platform: 'linux',
  bootedDataDir: '/data/old',
  pendingRestart: true,
  bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
  bootstrapPersistent: true,
  pendingCleanupState: 'none',
};

function buildState(
  overrides: Partial<GatewayRuntimeConfig> = {},
  rollback: GatewayStorageConsoleState['rollback'] = vi.fn(),
): GatewayStorageConsoleState {
  const config: GatewayRuntimeConfig = {
    bootstrap: { dataDir: '/data/new' },
    bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
    bootstrapPersistent: true,
    effective: { port: 3000, dataDir: '/data/old', dataDirSource: 'bootstrap' },
    pendingKeys: ['dataDir'],
    ...overrides,
  };
  return {
    info: INFO,
    config,
    loading: false,
    error: null,
    busy: null,
    reload: vi.fn(),
    migrate: vi.fn(),
    rollback,
    updatePort: vi.fn(),
    resetConfig: vi.fn(),
  };
}

afterEach(cleanup);

describe('迁移入口', () => {
  it('说明文案写明旧目录在重启后自动清理，且迁移前仍可回滚', () => {
    render(<GatewayDeploymentSection state={buildState()} />);

    const body = document.body.textContent ?? '';
    // 用户必须知道「迁移完旧数据会被清掉」——这决定了他们要不要先备份。
    expect(body).toContain('网关重启时自动清理');
    expect(body).toContain('不能再回滚');
  });

  it('迁移成功后提示旧目录将在重启后清理，而不是含糊地说「已保留」', async () => {
    const result: StorageMigrationResult = {
      from: '/data/old',
      to: '/data/new',
      filesCopied: 3,
      bytesCopied: 1024,
      databaseSnapshotBytes: 512,
      previousDirRetained: true,
      pendingCleanupDir: '/data/old',
      restartRequired: true,
      storage: INFO,
    };
    const migrate = vi.fn(async () => result);

    render(<GatewayDeploymentSection state={{ ...buildState(), migrate }} />);

    fireEvent.change(screen.getByLabelText('迁移目标目录'), { target: { value: '/data/new' } });
    fireEvent.click(screen.getByRole('button', { name: '开始迁移' }));

    await waitFor(() => expect(migrate).toHaveBeenCalledWith('/data/new'));
    await waitFor(() => {
      expect(document.body.textContent ?? '').toContain('将在网关重启后');
    });
    const body = document.body.textContent ?? '';
    expect(body).toContain('/data/old');
    // 「重启前仍可回滚」是用户唯一的反悔窗口，必须写出来。
    expect(body).toContain('重启前仍可回滚');
  });
});

describe('回滚入口', () => {
  it('没有 previousDataDir 时不渲染回滚区块', () => {
    render(<GatewayDeploymentSection state={buildState()} />);

    expect(screen.queryByRole('heading', { name: '回滚到迁移前的目录' })).toBeNull();
    expect(screen.queryByRole('button', { name: '回滚到迁移前的目录' })).toBeNull();
  });

  it('有 previousDataDir 时渲染入口，并说明是反向同步而非回到旧快照', () => {
    render(
      <GatewayDeploymentSection
        state={buildState({ bootstrap: { dataDir: '/data/new', previousDataDir: '/data/old' } })}
      />,
    );

    expect(screen.getByRole('heading', { name: '回滚到迁移前的目录' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '回滚到迁移前的目录' })).toBeTruthy();
    const body = document.body.textContent ?? '';
    // 目标路径要露出来，用户才知道会回到哪。
    expect(body).toContain('/data/old');
    // 「反向同步」与「迁移后的增量也会带过去」是这条功能的语义核心。
    expect(body).toContain('反向同步');
    expect(body).toContain('迁移之后新增的会话也会一并带过去');
    // 旧库改名保留，不是删掉。
    expect(body).toContain('pre-rollback');
    // 单级语义必须写明：连续迁移时这里只是「上一次」，不是「最初的目录」。
    expect(body).toContain('最近一次');
  });

  it('点击后调用 rollback 并展示结果', async () => {
    const result: StorageRollbackResult = {
      from: '/data/new',
      to: '/data/old',
      rolledBackTo: '/data/old',
      filesCopied: 7,
      bytesCopied: 2048,
      databaseSnapshotBytes: 1024,
      previousDirRetained: true,
      restartRequired: true,
      storage: INFO,
    };
    const rollback = vi.fn(async () => result);

    render(
      <GatewayDeploymentSection
        state={buildState(
          { bootstrap: { dataDir: '/data/new', previousDataDir: '/data/old' } },
          rollback,
        )}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '回滚到迁移前的目录' }));

    await waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(document.body.textContent ?? '').toContain('已把 7 个文件');
    });
    expect(document.body.textContent ?? '').toContain('/data/old');
  });

  it('回滚失败时把服务端原因原样展示（不吞成「操作失败」）', async () => {
    const rollback = vi.fn(async () => {
      throw new Error('引导配置里没有记录迁移前的目录，无法回滚。');
    });

    render(
      <GatewayDeploymentSection
        state={buildState(
          { bootstrap: { dataDir: '/data/new', previousDataDir: '/data/old' } },
          rollback,
        )}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '回滚到迁移前的目录' }));

    await waitFor(() => {
      expect(document.body.textContent ?? '').toContain('没有记录迁移前的目录');
    });
  });
});

describe('旧目录清理状态', () => {
  it('迁移区块提醒「改回用回滚、别再迁移一次」，避免回滚点被覆盖', () => {
    render(<GatewayDeploymentSection state={buildState()} />);

    const body = document.body.textContent ?? '';
    // 连续迁移会把 `previousDataDir` 覆盖掉（单级回滚），更早的目录再也找不回来。
    // 这条提示是用户唯一能提前知道的机会。
    expect(body).toContain('不要再迁移一次');
    expect(body).toContain('回滚点只有');
  });

  it('已重启但清理失败时显式告警（否则用户以为磁盘已释放）', () => {
    const state = buildState({
      bootstrap: {
        dataDir: '/data/new',
        previousDataDir: '/data/old',
        pendingCleanupDataDir: '/data/old',
      },
    });
    render(
      <GatewayDeploymentSection
        state={{
          ...state,
          // 已重启（bootstrap 的 dataDir 与 bootedDataDir 一致）+ 服务端判定清理失败。
          // 注意这里**不能**用「登记还在 + 已重启」自己推断——见下一条用例。
          info: {
            ...INFO,
            bootedDataDir: '/data/new',
            pendingRestart: false,
            pendingCleanupState: 'failed',
          },
        }}
      />,
    );

    const body = document.body.textContent ?? '';
    expect(body).toContain('本该在网关重启时自动删除，但还没删掉');
    // 手动释放路径必须给出来——不然用户只能看着磁盘占着。
    expect(body).toContain('手动删除它');
  });

  it('已重启但清理仍在进行时不告警（19GB 的 rm 要几十秒）', () => {
    const state = buildState({
      bootstrap: {
        dataDir: '/data/new',
        previousDataDir: '/data/old',
        pendingCleanupDataDir: '/data/old',
      },
    });
    render(
      <GatewayDeploymentSection
        state={{
          ...state,
          // 关键组合：登记还在、已重启、但服务端说是 `in-progress`。
          // 若用「登记还在 + 已重启」自己推断，这里会误报——而它建议用户手动删除。
          info: {
            ...INFO,
            bootedDataDir: '/data/new',
            pendingRestart: false,
            pendingCleanupState: 'in-progress',
          },
        }}
      />,
    );

    expect(document.body.textContent ?? '').not.toContain('本该在网关重启时自动删除');
  });

  it('待重启期间不告警（清理本来就还没到时机）', () => {
    render(
      <GatewayDeploymentSection
        state={buildState({
          bootstrap: {
            dataDir: '/data/new',
            previousDataDir: '/data/old',
            pendingCleanupDataDir: '/data/old',
          },
        })}
      />,
    );

    // buildState 的 INFO 是 pendingRestart: true / pendingCleanupState: 'none'。
    expect(document.body.textContent ?? '').not.toContain('本该在网关重启时自动删除');
  });
});
