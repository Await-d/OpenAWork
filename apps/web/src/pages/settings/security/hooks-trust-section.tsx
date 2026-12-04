/**
 * 「Hooks 工作区信任」设置面板。
 *
 * ## 为什么这一节必须存在
 *
 * 项目级 `.openawork/hooks.json` 默认**不**生效（它随仓库 clone 而来，等价于「陌生仓库
 * 可以让网关跑任意 shell 命令」）。如果这条设计没有 UI 入口，用户在实机上只有两个状态：
 * 全不生效，或者打开 `OPENAWORK_TRUST_PROJECT_HOOKS=1` 全开——而后者恰好是最危险的
 * 那一档。**安全开关没有关闭方式时，用户只会绕过它。**
 *
 * ## 三段信息不可合并
 *
 * - 「已信任」：用户可以撤销（撤销后该工作区的项目级 hooks 立刻停止加载）；
 * - 「可信任」：候选来自 `/workspace/root`，点一下即生效，不需要手输路径；
 * - 「逃生门已打开」：此时信任列表**不参与判定**，必须显式告警——否则用户会疑惑
 *   「我明明撤销了信任，为什么 hook 还在跑」。
 */

import { confirmAction } from '@openAwork/shared-ui';
import { BS, BS_GHOST, PATH_BOX, SS, ST, UV } from '../shared/settings-section-styles.js';
import { useHooksTrust } from './use-hooks-trust.js';

/** 路径归一化比较：服务端会 `resolve()` 去末尾分隔符，前端比较必须同口径。 */
function normalizePath(path: string): string {
  if (path.length > 1 && (path.endsWith('/') || path.endsWith('\\'))) {
    return path.slice(0, -1);
  }
  return path;
}

interface WorkspaceRowProps {
  path: string;
  actionLabel: string;
  busy: boolean;
  disabled: boolean;
  onAction: () => void;
}

function WorkspaceRow({ path, actionLabel, busy, disabled, onAction }: WorkspaceRowProps) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
      }}
    >
      <code style={PATH_BOX} title={path}>
        {path}
      </code>
      <button
        type="button"
        style={busy || disabled ? { ...BS_GHOST, opacity: 0.6 } : BS_GHOST}
        disabled={busy || disabled}
        onClick={onAction}
      >
        {busy ? '处理中…' : actionLabel}
      </button>
    </div>
  );
}

export function HooksTrustSection() {
  const {
    roots,
    trusted,
    bypassed,
    trustFilePath,
    loading,
    error,
    busyRoot,
    statusMessage,
    refresh,
    trustWorkspace,
    untrustWorkspace,
  } = useHooksTrust();

  const trustedKeys = new Set(trusted.map(normalizePath));
  const candidates = roots.filter((root) => !trustedKeys.has(normalizePath(root)));

  const handleUntrust = (root: string) => {
    void (async () => {
      const confirmed = await confirmAction({
        title: '撤销工作区信任',
        description:
          '撤销后该工作区的项目级 hooks（.openawork/hooks.json 与 .cursor/hooks.json）将不再加载，相关的外部同步与校验脚本会静默停止。',
        detail: root,
        confirmLabel: '撤销信任',
        tone: 'danger',
      });
      if (!confirmed) return;
      await untrustWorkspace(root);
    })();
  };

  return (
    <section style={SS}>
      <h3 style={ST}>Hooks 工作区信任</h3>
      <p style={{ fontSize: 12, color: 'var(--fg-muted)', margin: 0, lineHeight: 1.6 }}>
        项目级 hooks 会在工具调用前后执行 shell 命令，而配置文件随仓库一同分发。因此只有你
        显式信任的工作区，其中的 hooks 才会被加载。用户级 hooks（配置目录下的
        <code style={{ margin: '0 4px' }}>hooks.json</code>）不受此限制。
      </p>

      {bypassed ? (
        <div
          style={{
            ...UV,
            borderRadius: 6,
            border: '1px solid color-mix(in srgb, var(--warning) 42%, var(--border-default))',
            background: 'color-mix(in srgb, var(--warning) 10%, var(--bg-overlay))',
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--warning)' }}>
            逃生门已打开（OPENAWORK_TRUST_PROJECT_HOOKS）
          </div>
          <div style={{ fontSize: 12, color: 'var(--fg-default)', lineHeight: 1.6 }}>
            当前环境信任<strong>所有</strong>项目级 hooks，下面的信任列表不参与判定——撤销某条
            信任不会让它停止生效。要恢复逐工作区控制，请移除该环境变量后重启网关。
          </div>
        </div>
      ) : null}

      {error !== null ? (
        <div
          style={{
            ...UV,
            borderRadius: 6,
            border: '1px solid color-mix(in srgb, var(--danger) 42%, var(--border-default))',
            background: 'color-mix(in srgb, var(--danger) 10%, var(--bg-overlay))',
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--danger)' }}>操作失败</div>
          <div style={{ fontSize: 12, color: 'var(--fg-default)', wordBreak: 'break-word' }}>
            {error}
          </div>
          <div>
            <button type="button" style={BS} onClick={() => void refresh()}>
              重试
            </button>
          </div>
        </div>
      ) : null}

      {statusMessage !== null && error === null ? (
        <div style={{ fontSize: 12, color: 'var(--accent)' }} role="status">
          {statusMessage}
        </div>
      ) : null}

      {loading ? (
        <p style={{ fontSize: 12, color: 'var(--fg-muted)' }}>加载中…</p>
      ) : (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-default)' }}>
              已信任（{trusted.length}）
            </div>
            {trusted.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--fg-muted)', margin: 0 }}>
                还没有信任任何工作区，项目级 hooks 全部不生效。
              </p>
            ) : (
              trusted.map((root) => (
                <WorkspaceRow
                  key={root}
                  path={root}
                  actionLabel="撤销信任"
                  busy={busyRoot === root}
                  disabled={busyRoot !== null && busyRoot !== root}
                  onAction={() => handleUntrust(root)}
                />
              ))
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-default)' }}>
              可信任的工作区
            </div>
            {candidates.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--fg-muted)', margin: 0 }}>
                {roots.length === 0 ? '网关未配置工作区根目录。' : '所有已配置的工作区都已被信任。'}
              </p>
            ) : (
              candidates.map((root) => (
                <WorkspaceRow
                  key={root}
                  path={root}
                  actionLabel="信任此工作区"
                  busy={busyRoot === root}
                  disabled={busyRoot !== null && busyRoot !== root}
                  onAction={() => void trustWorkspace(root)}
                />
              ))
            )}
          </div>
        </>
      )}

      {trustFilePath !== '' ? (
        <div style={{ fontSize: 11, color: 'var(--fg-subtle)', wordBreak: 'break-all' }}>
          信任记录：<code>{trustFilePath}</code>
        </div>
      ) : null}
    </section>
  );
}
