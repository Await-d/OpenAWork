/**
 * 260516-team-phase-e · T-08（仅剩 Adapter 配置面板）
 *
 * **本文件曾经还有两个导出**：`WorkflowSelector`（T-07）与 `WorkflowEditor`（T-06）。
 * 2026-12-01 实测两者在**全仓零具名引用**（含 desktop / mobile / packages / services），
 * 已删除 —— 给永不渲染的组件补 loading / empty / error 三态没有意义，用户看不到任何改善。
 * 判定走 import 说明符而非按名 grep：`WorkflowEditor` 这个名字「看起来」有引用，
 * 实际全部来自 import 路径字符串 `'../../shared/WorkflowEditor.js'`（见 TB-009 的教训）。
 *
 * **文件名为何还是 `WorkflowEditor`**：改名要同步 `tabs/governance/team-runtime-settings-panel
 * .test.tsx` 的 `vi.mock` 路径，而该文件当时有他人未提交改动，本任务不提交他人改动。
 * 改名登记在台账 TB-013。在那之前**不要**往本文件加新导出 ——
 * `team-runtime-shared-dead-modules.test.ts` 会断言这里只允许 `AdapterConfigPanel`。
 */

import type { CSSProperties } from 'react';

const PANEL_STYLE: CSSProperties = {
  display: 'grid',
  gap: 12,
  padding: 16,
  borderRadius: 12,
  border: '1px solid color-mix(in srgb, var(--border-default) 72%, transparent)',
  background: 'color-mix(in srgb, var(--bg-overlay) 86%, var(--bg-base))',
};

// ─── T-08: Adapter 配置面板 ─────────────────────────────────────────────────

const ROLE_LAYERS = ['reception', 'pm1', 'pm2', 'executor', 'reviewer'] as const;

export function AdapterConfigPanel() {
  return (
    <div style={PANEL_STYLE}>
      <header style={{ display: 'grid', gap: 4 }}>
        <span
          style={{
            fontSize: 11,
            color: 'var(--fg-muted)',
            textTransform: 'uppercase',
            letterSpacing: '0.04em',
          }}
        >
          Role Adapter 配置
        </span>
        <strong style={{ fontSize: 14 }}>角色适配器</strong>
        <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
          每个角色层的 adapter 决定使用哪个 agent 实现、哪个 LLM provider、以及额外的 prompt 注入。
        </span>
      </header>

      <div style={{ display: 'grid', gap: 8 }}>
        {ROLE_LAYERS.map((layer) => (
          <div
            key={layer}
            style={{
              display: 'flex',
              gap: 12,
              alignItems: 'center',
              padding: '8px 12px',
              borderRadius: 8,
              border: '1px solid color-mix(in srgb, var(--border-default) 60%, transparent)',
              background: 'color-mix(in srgb, var(--bg-overlay) 80%, var(--bg-base))',
            }}
          >
            <strong style={{ fontSize: 12, minWidth: 80 }}>{layer}</strong>
            <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
              内置 adapter（Phase E MVP 不支持自定义，后续版本开放）
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
