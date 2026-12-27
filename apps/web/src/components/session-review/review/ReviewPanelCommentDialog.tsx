import { useEffect, useState } from 'react';
import type { SessionReviewCommentView } from '@openAwork/web-client';
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from '@openAwork/shared-ui';
import type { ReviewPanelCommentTarget } from './review-comment-anchor.js';

export interface ReviewPanelCommentDialogProps {
  readonly busy: boolean;
  /** 已按「文件 + 目标行」过滤好的评论。 */
  readonly comments: readonly SessionReviewCommentView[];
  readonly filePath: string;
  readonly onClose: () => void;
  readonly onCreate: (body: string) => void;
  readonly onDelete: (commentId: string) => void;
  readonly onReopen: (commentId: string) => void;
  readonly onResolve: (commentId: string) => void;
  readonly target: ReviewPanelCommentTarget;
}

const PRIMARY_BUTTON_STYLE = {
  height: 34,
  padding: '0 14px',
  borderRadius: 10,
  border: '1px solid var(--accent-border)',
  background: 'var(--accent)',
  color: 'var(--fg-on-accent)',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
} as const;

const SECONDARY_BUTTON_STYLE = {
  height: 30,
  padding: '0 10px',
  borderRadius: 8,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-overlay)',
  color: 'var(--fg-default)',
  cursor: 'pointer',
  fontSize: 11,
} as const;

function sideLabel(side: ReviewPanelCommentTarget['side']): string {
  return side === 'old' ? '旧侧' : '新侧';
}

export function ReviewPanelCommentDialog({
  busy,
  comments,
  filePath,
  onClose,
  onCreate,
  onDelete,
  onReopen,
  onResolve,
  target,
}: ReviewPanelCommentDialogProps) {
  const [body, setBody] = useState('');

  useEffect(() => {
    setBody('');
  }, [target.lineNumber, target.side]);

  const canSubmit = body.trim().length > 0 && !busy;

  return (
    <ModalShell ariaLabel="审查评论" maxWidth={560} onDismiss={onClose} zIndex={70}>
      <ModalHeader style={{ padding: '20px 20px 0' }}>
        <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--fg-strong)' }}>
          评论 {filePath}:{target.lineNumber}
          <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 400, color: 'var(--fg-muted)' }}>
            {sideLabel(target.side)}
          </span>
        </div>
        <pre
          style={{
            margin: '10px 0 0',
            padding: '8px 10px',
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            background: 'var(--bg-overlay)',
            color: 'var(--fg-default)',
            fontFamily:
              'ui-monospace, SFMono-Regular, SFMono, Menlo, Monaco, Consolas, Liberation Mono, monospace',
            fontSize: 11,
            lineHeight: 1.5,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            maxHeight: 96,
            overflow: 'auto',
          }}
        >
          {target.text.length > 0 ? target.text : '（空行）'}
        </pre>
      </ModalHeader>

      <ModalBody style={{ padding: '14px 20px 0' }}>
        {comments.length > 0 && (
          <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
            {comments.map((comment) => (
              <div
                key={comment.id}
                style={{
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 10,
                  background:
                    comment.status === 'resolved'
                      ? 'color-mix(in srgb, var(--bg-overlay) 60%, transparent)'
                      : 'var(--bg-overlay)',
                  padding: '8px 10px',
                  opacity: comment.status === 'resolved' ? 0.72 : 1,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    marginBottom: 4,
                    fontSize: 11,
                    color: 'var(--fg-muted)',
                  }}
                >
                  <span>{comment.status === 'resolved' ? '已解决' : '待处理'}</span>
                  {comment.anchorStatus === 'stale' && (
                    <span style={{ color: 'var(--warning, #b45309)' }}>原文已变化</span>
                  )}
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                    <button
                      disabled={busy}
                      onClick={() =>
                        comment.status === 'resolved' ? onReopen(comment.id) : onResolve(comment.id)
                      }
                      style={SECONDARY_BUTTON_STYLE}
                      type="button"
                    >
                      {comment.status === 'resolved' ? '重新打开' : '解决'}
                    </button>
                    <button
                      disabled={busy}
                      onClick={() => onDelete(comment.id)}
                      style={{ ...SECONDARY_BUTTON_STYLE, color: 'var(--danger, #b91c1c)' }}
                      type="button"
                    >
                      删除
                    </button>
                  </span>
                </div>
                <div
                  style={{
                    color: 'var(--fg-default)',
                    fontSize: 12,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {comment.body}
                </div>
              </div>
            ))}
          </div>
        )}

        <label
          htmlFor="review-comment-body"
          style={{ display: 'block', marginBottom: 6, fontSize: 12, color: 'var(--fg-default)' }}
        >
          新评论
        </label>
        <textarea
          autoFocus
          id="review-comment-body"
          maxLength={4000}
          onChange={(event) => setBody(event.target.value)}
          placeholder="说明这一行哪里需要改，发送给 agent 后会按行锚定。"
          rows={4}
          style={{
            boxSizing: 'border-box',
            width: '100%',
            resize: 'vertical',
            minHeight: 88,
            padding: '8px 10px',
            border: '1px solid var(--border-default)',
            borderRadius: 8,
            background: 'var(--bg-base)',
            color: 'var(--fg-strong)',
            fontFamily: 'inherit',
            fontSize: 12,
            lineHeight: 1.6,
          }}
          value={body}
        />
      </ModalBody>

      <ModalFooter
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 8,
          padding: '16px 20px 18px',
        }}
      >
        <button onClick={onClose} style={SECONDARY_BUTTON_STYLE} type="button">
          取消
        </button>
        <button
          disabled={!canSubmit}
          onClick={() => onCreate(body.trim())}
          style={{
            ...PRIMARY_BUTTON_STYLE,
            cursor: canSubmit ? 'pointer' : 'not-allowed',
            opacity: canSubmit ? 1 : 0.55,
          }}
          type="button"
        >
          {busy ? '保存中…' : '保存评论'}
        </button>
      </ModalFooter>
    </ModalShell>
  );
}
