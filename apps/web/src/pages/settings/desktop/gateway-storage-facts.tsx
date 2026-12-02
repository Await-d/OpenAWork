import type { GatewayStorageInfo } from '@openAwork/web-client';
import { BS_GHOST, PATH_BOX } from '../shared/settings-section-styles.js';
import { describeStorageSource } from './use-gateway-storage-info.js';

/**
 * 网关进程实际使用的数据目录（只读展示）。
 *
 * 三种环境都要能解释清楚「为什么不能在这里改」：
 * - 容器（Docker）：容器内路径 + 宿主侧由 compose 的卷映射决定；
 * - 远端主机（systemd / 裸进程）：由启动时的 `OPENAWORK_DATA_DIR` 决定；
 * - 桌面端 sidecar：路径与上面一致，但桌面端另有一套「迁移数据目录」的能力
 *   （那是 Tauri 的 `migrate_data_root`，会停 sidecar 搬文件），因此本组件
 *   只负责显示事实，动作仍留在 `DesktopTabContent` 里。
 */

/**
 * 只读展示所需的最小状态。
 *
 * 刻意不收 `GatewayStorageConsoleState` 整体：本组件只读不写，用超集类型会让
 * 「它是否依赖迁移 / 端口动作」变得模糊，测试也不得不伪造一堆用不上的方法。
 */
export interface GatewayStorageFactsState {
  info: GatewayStorageInfo | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

interface GatewayStorageFactsProps {
  state: GatewayStorageFactsState;
  /** 是否展示「改它要动部署配置」的说明。桌面端自己会说明迁移流程，不需要。 */
  showDeploymentHint?: boolean;
}

/**
 * 部署侧修改方式的说明文案。
 *
 * 必须按容器 / 非容器分叉：容器里改环境变量而不改卷，数据会写进容器层，
 * 下次 `docker compose down` 就一起没了；非容器环境则没有「卷」这个概念。
 */
export function buildDeploymentHint(info: GatewayStorageInfo | null): string[] {
  if (!info) return [];
  if (info.containerized) {
    return [
      '当前网关运行在容器内，这个路径是容器内路径；它在宿主上的实际位置由 docker-compose 的 volumes 映射决定。',
      '要换位置：改 docker-compose.yml 里的 OPENAWORK_DATA_DIR 与对应的卷映射，再 docker compose up -d --force-recreate；只改其中一侧会让数据落到容器可写层（容器删除即丢）。',
      '迁移已有数据：先把旧卷内容拷到新宿主目录，否则新目录是空库，界面上看起来像「会话全没了」。',
    ];
  }
  return [
    '这个路径由网关进程启动时读取的 OPENAWORK_DATA_DIR（或 OPENAWORK_DATABASE_PATH）决定，界面无法热改。',
    '要换位置：改启动配置（systemd unit 的 Environment= / 启动脚本里的环境变量），再重启网关进程。',
  ];
}

function FactRow(props: { label: string; value: string; hint: string }): React.JSX.Element {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{ fontSize: 11, color: 'var(--fg-default)', fontWeight: 600 }}>
        {props.label}
      </span>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code style={PATH_BOX} title={props.value}>
          {props.value}
        </code>
        <span style={{ fontSize: 10, color: 'var(--fg-muted)', whiteSpace: 'nowrap' }}>
          {props.hint}
        </span>
      </div>
    </div>
  );
}

export function GatewayStorageFacts({
  state,
  showDeploymentHint = false,
}: GatewayStorageFactsProps): React.JSX.Element {
  const { info, loading, error, reload } = state;

  if (loading && !info) {
    return (
      <div role="status" aria-live="polite" style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
        正在读取网关存储信息…
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div role="alert" style={{ fontSize: 11, color: 'var(--danger)', lineHeight: 1.5 }}>
          读取网关存储信息失败：{error}
        </div>
        <div>
          <button type="button" style={BS_GHOST} onClick={reload}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!info) {
    return <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>当前没有可用的网关连接。</div>;
  }

  const hints = showDeploymentHint ? buildDeploymentHint(info) : [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <FactRow
        label="数据目录（网关进程实际使用）"
        value={info.dataDir}
        hint={describeStorageSource(info.dataDirSource)}
      />
      <FactRow
        label="数据库文件"
        value={info.databasePath}
        hint={describeStorageSource(info.databasePathSource)}
      />
      {info.containerized ? (
        <div style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
          已检测到容器运行时（{info.platform}）——上方是容器内路径。
        </div>
      ) : null}
      {hints.length > 0 ? (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-overlay)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-strong)' }}>
            怎么修改这个目录
          </div>
          {hints.map((line) => (
            <div key={line} style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
              {line}
            </div>
          ))}
        </div>
      ) : null}
      <div>
        <button type="button" style={BS_GHOST} onClick={reload} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
    </div>
  );
}
