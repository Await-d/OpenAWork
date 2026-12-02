import type { SessionAutoDeleteSettings } from '@openAwork/web-client';

interface SessionAutoDeleteActionsProps {
  canEdit: boolean;
  /** 当前是否真的在清理（已启用）。「立即执行」只在启用时可用。 */
  active: boolean;
  draft: SessionAutoDeleteSettings;
  busy: 'preview' | 'run' | null;
  onPreview: () => void;
  onRun: () => void;
}

/**
 * 预览与立即执行。
 *
 * 两个按钮的可用条件刻意不同：
 * - **预览永远可用**（有编辑权限即可）：它不删数据，而且「先调天数看看会删多少」
 *   本来就是用户决定要不要启用的依据。
 * - **立即执行只在已启用时可用**：它与定时任务走同一条 sweep，用未保存的草稿值
 *   去真删是不可接受的（见 `routes/settings-session-auto-delete.ts` 的文件头）。
 */
export function SessionAutoDeleteActions({
  canEdit,
  active,
  draft,
  busy,
  onPreview,
  onRun,
}: SessionAutoDeleteActionsProps) {
  if (!canEdit) return null;
  const disabled = busy !== null;
  return (
    <div className="session-auto-delete__actions">
      <div className="session-auto-delete__actions-copy">
        <h4>预览与立即执行</h4>
        <p className="session-auto-delete__hint">
          预览按当前填写的保留天数统计，不会删除任何数据。立即执行会真正删除，且与定时任务使用同一套判定与上限。
        </p>
      </div>
      <div className="session-auto-delete__actions-buttons">
        <button type="button" disabled={disabled} onClick={onPreview}>
          {busy === 'preview' ? '统计中…' : '预览（不删除）'}
        </button>
        <button
          type="button"
          className="session-auto-delete__danger"
          disabled={disabled || !active}
          title={active ? undefined : '请先保存并启用自动清理'}
          onClick={onRun}
        >
          {busy === 'run' ? '执行中…' : '立即执行一次'}
        </button>
      </div>
      {!active ? (
        <p className="session-auto-delete__hint">保存并启用后才能立即执行；当前可以先预览。</p>
      ) : null}
      {active && draft.dryRun ? (
        <p className="session-auto-delete__hint">
          观察模式已开启，立即执行同样只统计不删除。要真正清理请先关闭观察模式并保存。
        </p>
      ) : null}
    </div>
  );
}
