import { ModalBody, ModalFooter, ModalHeader, ModalShell } from '@openAwork/shared-ui';

interface RetryModeDialogProps {
  messagePreview: string;
  onClose: () => void;
  onRetryCurrent: () => void;
  onRetryBranch?: () => void;
  open: boolean;
}

/**
 * 「选择重试方式」弹窗。
 *
 * 走 `ModalShell` 而不是自己拼 `position: fixed` 遮罩：这里的 `messagePreview`
 * 是被重试那轮消息的**全文**，消息一长卡片就会被撑到超屏 —— 旧实现既没有高度上限、
 * 也没有内部滚动，而且只支持「点按钮关闭」（没有 Esc、没有点遮罩关闭），
 * 于是按钮被挤出视口后弹窗**关不掉**，移动端只能刷新页面。
 *
 * 现在：标题固定、消息预览在 `ModalBody` 里滚动、按钮固定在 `ModalFooter`，
 * 并补齐 Esc 与点击遮罩两条关闭通道。
 */
export default function RetryModeDialog({
  messagePreview,
  onClose,
  onRetryCurrent,
  onRetryBranch,
  open,
}: RetryModeDialogProps) {
  if (!open) return null;

  const canRetryInNewSession = typeof onRetryBranch === 'function';

  return (
    <ModalShell
      ariaLabel="重试方式"
      onDismiss={onClose}
      maxWidth={520}
      // 与 ChatPage 内的其它浮层保持同一次序（不抢全局确认框的层级）。
      zIndex={70}
    >
      <ModalHeader style={{ padding: '20px 20px 0' }}>
        <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--fg-strong)' }}>选择重试方式</div>
        <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.6, color: 'var(--fg-default)' }}>
          {canRetryInNewSession
            ? '你可以清空这轮回答后在当前会话重新生成，也可以从这里新建会话，避免影响现有历史。'
            : '你可以清空这轮回答后在当前会话重新生成。'}
        </div>
      </ModalHeader>

      {/* 唯一可滚动的一段：消息再长也只滚这里，标题与按钮始终可见。 */}
      <ModalBody style={{ padding: '14px 20px 0' }}>
        <div
          style={{
            borderRadius: 12,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-overlay)',
            padding: '10px 12px',
            fontSize: 12,
            lineHeight: 1.6,
            color: 'var(--fg-default)',
            whiteSpace: 'pre-wrap',
            // 超长无空格串（URL / base64 / 单行代码）不能把卡片顶宽。
            overflowWrap: 'anywhere',
          }}
        >
          {messagePreview}
        </div>
      </ModalBody>

      <ModalFooter
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 8,
          flexWrap: 'wrap',
          padding: '16px 20px 18px',
        }}
      >
        <button
          type="button"
          onClick={onClose}
          style={{
            height: 34,
            padding: '0 14px',
            borderRadius: 10,
            border: '1px solid var(--border-default)',
            background: 'var(--bg-overlay)',
            color: 'var(--fg-default)',
            cursor: 'pointer',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          取消
        </button>
        <button
          type="button"
          onClick={onRetryCurrent}
          style={{
            height: 34,
            padding: '0 14px',
            borderRadius: 10,
            border: '1px solid var(--border-default)',
            background: 'var(--bg-overlay)',
            color: 'var(--fg-strong)',
            cursor: 'pointer',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          清空本轮回答并重试
        </button>
        {onRetryBranch ? (
          <button
            type="button"
            onClick={onRetryBranch}
            style={{
              height: 34,
              padding: '0 14px',
              borderRadius: 10,
              border: '1px solid var(--accent)',
              background: 'var(--accent)',
              color: 'var(--fg-on-accent)',
              cursor: 'pointer',
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            新建会话重试
          </button>
        ) : null}
      </ModalFooter>
    </ModalShell>
  );
}
