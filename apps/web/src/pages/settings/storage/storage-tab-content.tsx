import type { CSSProperties } from 'react';
import { SessionAutoDeleteSection } from './session-auto-delete-section.js';
import { StorageCompactionSection } from './storage-compaction-section.js';
import { StorageMaintenanceSection } from './storage-maintenance-section.js';
import { StorageUsageSection } from './storage-usage-section.js';

const GROUP_TITLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  color: 'var(--fg-strong)',
  letterSpacing: '-0.01em',
  margin: 0,
};

const GROUP_DESC: CSSProperties = {
  fontSize: 11,
  color: 'var(--fg-muted)',
  lineHeight: 1.5,
  margin: '1px 0 0',
};

const CARD: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '10px 12px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 6,
  background: 'var(--bg-overlay)',
};

const LIST: CSSProperties = {
  margin: 0,
  paddingLeft: 18,
  color: 'var(--fg-muted)',
  fontSize: 11,
  lineHeight: 1.7,
};

/**
 * 「存储与清理」设置页。
 *
 * 只有一个功能块（会话自动清理）+ 一段清理范围说明。说明不是凑数：这套能力的
 * 风险点在「它到底会删什么」，而用户最担心的两件事 —— 会不会删掉工作区里的代码、
 * 会不会删掉还在等我审批的会话 —— 只能靠明确写出来才能消解。
 */
export function StorageTabContent() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <StorageUsageSection />
      <StorageMaintenanceSection />
      <StorageCompactionSection />
      <SessionAutoDeleteSection />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '0 2px' }}>
          <h3 style={GROUP_TITLE}>清理范围</h3>
          <p style={GROUP_DESC}>确认哪些内容会被删除、哪些绝不会被触碰。</p>
        </div>
        <div style={CARD}>
          <strong style={{ fontSize: 11, color: 'var(--fg-strong)' }}>会删除</strong>
          <ul style={LIST}>
            <li>超过保留天数且没有任何活动的会话本身，以及它派生的子代理 / 团队会话</li>
            <li>这些会话的消息、过程日志、审批与提问记录、文件变更快照</li>
            <li>这些会话在磁盘上的工具输出、附件、截图与任务图</li>
          </ul>
          <strong style={{ fontSize: 11, color: 'var(--fg-strong)', marginTop: 4 }}>
            不会删除
          </strong>
          <ul style={LIST}>
            <li>工作区里的任何文件，包括代码改动与未提交的变更</li>
            <li>仍在运行、等待审批、等待回答或仍有活跃运行线程的会话</li>
            <li>会话树里只要有一个节点未到期，整棵树都会跳过</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
