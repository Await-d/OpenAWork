import { useState, type CSSProperties } from 'react';
import type { GatewayStorageConsoleState } from './use-gateway-storage-info.js';
import { describeStorageSource } from './use-gateway-storage-info.js';
import { BP, BS_GHOST, PATH_BOX, ST } from '../shared/settings-section-styles.js';

/**
 * 「部署的网关服务」——真正可改的那一半。
 *
 * 与 `GatewayStorageFacts`（只读展示）的区别：这里承担**动作**，并且必须把「两步走」
 * 的语义讲清楚——保存只写引导配置 + 拷数据，切换发生在网关下次启动。把这条藏起来
 * 就会得到最坏的结果：用户点了保存、界面说成功、服务仍在旧目录上跑。
 *
 * 容器部署下还有第二层限制：平台配置目录通常在镜像层，容器重建后引导配置消失，
 * 网关静默回落到 `OPENAWORK_DATA_DIR`。因此 `bootstrapPersistent === false` 时必须
 * 提示「还要同步改 compose 的 env / 卷」。
 */

const NOTE_BOX: CSSProperties = {
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid var(--border-subtle)',
  background: 'var(--bg-overlay)',
  color: 'var(--fg-muted)',
  fontSize: 11,
  lineHeight: 1.7,
};

const WARN_BOX: CSSProperties = {
  ...NOTE_BOX,
  border: '1px solid var(--border-emphasis)',
  color: 'var(--fg-default)',
};

const FIELD_INPUT: CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '6px 10px',
  borderRadius: 6,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-base)',
  color: 'var(--fg-strong)',
  fontSize: 12,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

const ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 10,
};

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function FactLine({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 6 }}>
      <span style={{ color: 'var(--fg-muted)', fontSize: 11, flexShrink: 0 }}>{label}</span>
      <span style={{ ...PATH_BOX, fontSize: 11 }} title={value}>
        {value}
      </span>
    </div>
  );
}

export interface GatewayDeploymentSectionProps {
  state: GatewayStorageConsoleState;
}

export function GatewayDeploymentSection({
  state,
}: GatewayDeploymentSectionProps): React.JSX.Element {
  const { info, config, loading, error, busy, reload, migrate, rollback, updatePort, resetConfig } =
    state;
  const [targetDir, setTargetDir] = useState('');
  const [portDraft, setPortDraft] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [migrated, setMigrated] = useState<string | null>(null);
  const [rolledBack, setRolledBack] = useState<string | null>(null);

  if (!config && !info && !loading && !error) {
    return (
      <div role="note" style={NOTE_BOX}>
        当前没有可用的网关连接。
      </div>
    );
  }

  const effectivePort = config?.effective.port ?? 0;
  const pendingPort = config?.bootstrap?.port;
  const pendingRestart = info?.pendingRestart === true;
  const pendingKeys = config?.pendingKeys ?? [];
  /**
   * 可回滚目标。
   *
   * 只在**迁移成功过**之后才有值（迁移时写入 `bootstrap.previousDataDir`）——没有它
   * 就不渲染回滚入口，而不是渲染一个必然 409 的按钮。
   */
  const previousDataDir = config?.bootstrap?.previousDataDir ?? null;

  /**
   * 待清理的旧目录（迁移时登记，网关重启且新目录可用后删除）。
   *
   * 只用于**展示路径**；能不能告警一律看 `pendingCleanupState`。
   */
  const pendingCleanupDataDir = config?.bootstrap?.pendingCleanupDataDir ?? null;
  /**
   * 清理是否卡住了。
   *
   * **必须用服务端给的 `pendingCleanupState`，不要自己拿「登记还在 + 已重启」推断**：
   * 清理是 fire-and-forget 的（19GB 要几十秒），那几十秒里登记本来就还在，推断结果
   * 会是「失败」，于是每次重启后的设置页都会误报一次——而它建议用户「手动删除」，
   * 用户照做后刷新发现告警消失，会以为是手动删的功劳，进而认为自动清理从未生效。
   */
  const cleanupStalled = info?.pendingCleanupState === 'failed';

  const runMigrate = async (): Promise<void> => {
    setActionError(null);
    setMigrated(null);
    setRolledBack(null);
    try {
      const result = await migrate(targetDir.trim());
      setTargetDir('');
      setMigrated(
        `已拷贝 ${result.filesCopied} 个文件（${formatBytes(result.bytesCopied)}），` +
          `数据库快照 ${formatBytes(result.databaseSnapshotBytes)}。` +
          (result.pendingCleanupDir
            ? `旧目录 ${result.pendingCleanupDir} 将在网关重启后**自动清理**（重启前仍可回滚）。`
            : `旧目录保留在 ${result.from}。`),
      );
    } catch (migrateError) {
      setActionError(migrateError instanceof Error ? migrateError.message : String(migrateError));
    }
  };

  const runRollback = async (): Promise<void> => {
    setActionError(null);
    setMigrated(null);
    setRolledBack(null);
    try {
      const result = await rollback();
      setRolledBack(
        `已把 ${result.filesCopied} 个文件（${formatBytes(result.bytesCopied)}）反向同步回 ` +
          `${result.rolledBackTo}，数据库快照 ${formatBytes(result.databaseSnapshotBytes)}。` +
          '旧目录清理登记已撤销，重启后不会删除任何数据。',
      );
    } catch (rollbackError) {
      setActionError(
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      );
    }
  };

  const runSavePort = async (): Promise<void> => {
    setActionError(null);
    const trimmed = portDraft.trim();
    const parsed = trimmed === '' ? null : Number.parseInt(trimmed, 10);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535)) {
      setActionError('端口必须是 1–65535 之间的整数。');
      return;
    }
    try {
      await updatePort(parsed);
      setPortDraft('');
    } catch (saveError) {
      setActionError(saveError instanceof Error ? saveError.message : String(saveError));
    }
  };

  return (
    <div>
      {loading ? (
        <div role="status" style={{ ...NOTE_BOX, marginBottom: 10 }}>
          正在读取网关配置…
        </div>
      ) : null}

      {error ? (
        <div role="alert" style={{ ...WARN_BOX, marginBottom: 10 }}>
          读取网关配置失败：{error}
          <button type="button" style={{ ...BS_GHOST, marginLeft: 8 }} onClick={reload}>
            重试
          </button>
        </div>
      ) : null}

      {pendingRestart ? (
        <div role="status" style={{ ...WARN_BOX, marginBottom: 10 }}>
          已保存，<strong>等待重启网关生效</strong>。当前进程仍在用{' '}
          <code>{info?.bootedDataDir}</code>；重启后才会切到 <code>{info?.dataDir}</code>。
          {pendingKeys.length > 0 ? `（待生效字段：${pendingKeys.join('、')}）` : ''}
        </div>
      ) : null}

      <h4 style={ST}>当前生效</h4>
      <FactLine label="数据目录" value={info?.bootedDataDir ?? '（读取中）'} />
      <FactLine label="数据库文件" value={info?.databasePath ?? '（读取中）'} />
      <FactLine label="配置来源" value={describeStorageSource(info?.dataDirSource ?? 'default')} />
      <FactLine label="引导配置" value={info?.bootstrapPath ?? '（读取中）'} />

      <h4 style={ST}>迁移数据目录</h4>
      <div style={{ ...NOTE_BOX, marginBottom: 10 }}>
        迁移会<strong>拷贝</strong>
        当前数据目录到新位置并逐文件校验。完成后需要重启网关才会真正切换。
        <br />
        数据多时拷贝要花几分钟（十几 GB 的目录不必意外），<strong>请求期间请勿关闭页面</strong>
        ——关掉只会让界面丢掉进度，网关仍会继续拷完，但你会不知道它到底成没成。
        <br />
        旧目录会在<strong>网关重启时自动清理</strong>：迁移这一刻删不得——当前进程仍在使用它（SQLite
        连接、产物索引、文件备份都指向旧路径），当场删除会让运行中的网关立刻坏掉。所以清理被登记到
        重启之后，不需要你额外操作；但<strong>重启后旧目录就没了，也不能再回滚</strong>。
        <br />
        目标目录必须是空目录，且不能位于当前目录之内。
        <br />
        如果只是想<strong>改回原来的目录</strong>，请用下方的回滚入口，不要再迁移一次——回滚点只有
        一个，再迁移一次会把回滚点前移，更早的目录就再也找不回来了。
      </div>
      <div style={ROW}>
        <input
          style={FIELD_INPUT}
          value={targetDir}
          onChange={(event) => setTargetDir(event.target.value)}
          placeholder="/绝对路径/新数据目录"
          aria-label="迁移目标目录"
          disabled={busy !== null}
        />
        <button
          type="button"
          style={BP}
          onClick={() => void runMigrate()}
          disabled={busy !== null || targetDir.trim() === ''}
        >
          {busy === 'migrate' ? '迁移中…' : '开始迁移'}
        </button>
      </div>

      {info?.containerized ? (
        <div role="note" style={{ ...WARN_BOX, marginBottom: 10 }}>
          当前网关运行在容器内，这里填的是<strong>容器内路径</strong>。目标目录必须已经由 compose 的
          volumes 映射到宿主（否则重启后数据落在容器可写层，容器删除即丢）； 同时要把 compose 的{' '}
          <code>OPENAWORK_DATA_DIR</code> 改成同一路径， 否则容器重建后会回落到旧目录。
        </div>
      ) : null}

      {info && !info.bootstrapPersistent ? (
        <div role="note" style={{ ...WARN_BOX, marginBottom: 10 }}>
          引导配置文件（<code>{info.bootstrapPath}</code>）在容器内、未挂载卷：
          容器重建后它会消失，网关将回落到环境变量。要让改动长期生效， 仍需在 compose 里同步更新{' '}
          <code>OPENAWORK_DATA_DIR</code> 与卷映射。
        </div>
      ) : null}

      {migrated ? (
        <div role="status" style={{ ...NOTE_BOX, marginBottom: 10 }}>
          {migrated}
        </div>
      ) : null}

      {cleanupStalled ? (
        <div role="note" style={{ ...WARN_BOX, marginBottom: 10 }}>
          旧目录 <code>{pendingCleanupDataDir}</code> 本该在网关重启时自动删除，但还没删掉
          （清理失败会保留登记并在下次启动重试）。
          在此之前它会一直占着磁盘，回滚入口也因此仍然可用。
          若想立即释放空间，确认数据无误后手动删除它，然后重启网关——重启时会发现目录已不存在
          并自动清掉登记。
        </div>
      ) : null}

      {previousDataDir ? (
        <>
          <h4 style={ST}>回滚到迁移前的目录</h4>
          <div style={{ ...NOTE_BOX, marginBottom: 10 }}>
            回滚会把<strong>当前目录的数据反向同步回</strong> <code>{previousDataDir}</code>
            ，再把引导配置指回去（重启后生效）。
            <br />
            注意：它不是「回到迁移那一刻的快照」——迁移之后新增的会话也会一并带过去；
            旧目录里原有的数据库会改名为 <code>openAwork.db.pre-rollback-*</code> 保留，不删。
            <br />
            它只撤销<strong>最近一次</strong>迁移：连续迁移过多次时，这里显示的是上一次迁移前的
            目录，更早的目录不会被自动找回。
            <br />
            <strong>回滚会撤销重启后的自动清理</strong>，因此如果还没重启，现在回滚就能保住旧目录；
            一旦重启完成（旧目录已被删除），这里就不会再显示回滚入口。
          </div>
          <div style={{ ...ROW, marginBottom: 10 }}>
            <button
              type="button"
              style={BS_GHOST}
              onClick={() => void runRollback()}
              disabled={busy !== null}
            >
              {busy === 'rollback' ? '回滚中…' : '回滚到迁移前的目录'}
            </button>
          </div>
        </>
      ) : null}

      {rolledBack ? (
        <div role="status" style={{ ...NOTE_BOX, marginBottom: 10 }}>
          {rolledBack}
        </div>
      ) : null}

      <h4 style={ST}>监听端口</h4>
      <div style={{ ...NOTE_BOX, marginBottom: 10 }}>
        当前生效端口 <code>{effectivePort}</code>
        {pendingPort !== undefined && pendingPort !== effectivePort
          ? `，已保存 ${pendingPort}（重启后生效）`
          : ''}
        。容器部署下改端口还要同步改 compose 的端口映射，否则宿主访问不到。
      </div>
      <div style={ROW}>
        <input
          style={FIELD_INPUT}
          value={portDraft}
          onChange={(event) => setPortDraft(event.target.value)}
          placeholder={String(effectivePort)}
          aria-label="网关监听端口"
          inputMode="numeric"
          disabled={busy !== null}
        />
        <button
          type="button"
          style={BP}
          onClick={() => void runSavePort()}
          disabled={busy !== null}
        >
          {busy === 'port' ? '保存中…' : '保存端口'}
        </button>
      </div>

      {actionError ? (
        <div role="alert" style={{ ...WARN_BOX, marginBottom: 10 }}>
          {actionError}
        </div>
      ) : null}

      <div style={ROW}>
        <button
          type="button"
          style={BS_GHOST}
          onClick={reload}
          disabled={busy !== null}
          aria-label="刷新网关配置"
        >
          刷新
        </button>
        <button
          type="button"
          style={BS_GHOST}
          onClick={() => {
            setActionError(null);
            void resetConfig().catch(() => undefined);
          }}
          disabled={busy !== null || !config?.bootstrap}
          title="删除引导配置文件，回落到环境变量 / 平台默认"
        >
          {busy === 'reset' ? '重置中…' : '删除引导配置'}
        </button>
      </div>
    </div>
  );
}
