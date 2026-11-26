import type {
  DispatchAttempt,
  DispatchDetail,
  DispatchItem,
  DispatchStatus,
} from '@openAwork/shared';

/**
 * 派工计划卡：把一次派工渲染成对话时间线里的一行。
 *
 * 与面板式页面（`pages/dispatches/`）的区别在于**取舍**：
 * 这里只回答「交给我哪几件事 / 每件做到了什么程度 / 结果是什么」，
 * 不承载编辑草稿、翻页、批量操作等管理动作——那些留在总览页。
 *
 * 状态语义不靠单一色块传达：左侧色条 + 勾/数字标记 + 文字标签三重表达，
 * 保证色弱或去色环境下仍可读。
 */

type Tone = 'wait' | 'run' | 'done' | 'alert';

function toneOfStatus(status: DispatchStatus): Tone {
  switch (status) {
    case 'draft':
      return 'wait';
    case 'queued':
    case 'running':
    case 'partial':
      return 'run';
    case 'succeeded':
      return 'done';
    case 'failed':
    case 'interrupted':
      return 'alert';
    case 'cancelled':
      return 'wait';
  }
}

const STATUS_LABEL: Record<DispatchStatus, string> = {
  draft: '待确认',
  queued: '排队中',
  running: '进行中',
  partial: '部分完成',
  succeeded: '已完成',
  failed: '有失败',
  interrupted: '已中断',
  cancelled: '已取消',
};

/** 当前尝试：`attempts` 按 number 降序，头部即最新一次。 */
function latestAttempt(item: DispatchItem): DispatchAttempt | undefined {
  return item.attempts[0];
}

function itemTone(item: DispatchItem): Tone {
  const attempt = latestAttempt(item);
  if (!attempt) return 'wait';
  return toneOfStatus(attempt.status);
}

function itemMark(item: DispatchItem, index: number): string {
  const attempt = latestAttempt(item);
  if (!attempt) return String(index + 1);
  if (attempt.status === 'succeeded') return '✓';
  if (attempt.status === 'failed' || attempt.status === 'interrupted') return '!';
  if (attempt.status === 'running') return '·';
  return String(index + 1);
}

function itemStateLabel(item: DispatchItem): string | null {
  const attempt = latestAttempt(item);
  if (!attempt) return null;
  if (attempt.status === 'running') return '进行中';
  if (attempt.status === 'queued') return '排队中';
  if (attempt.status === 'failed') return '失败';
  if (attempt.status === 'interrupted') return '已中断';
  if (attempt.status === 'cancelled') return '已取消';
  return null;
}

export interface DispatchPlanCardProps {
  detail: DispatchDetail;
  /** 追问：进入该事项的独立线程（总览页承接）。 */
  onFollowUp?: (itemId: string) => void;
  onOpenDetail?: () => void;
}

export function DispatchPlanCard({ detail, onFollowUp, onOpenDetail }: DispatchPlanCardProps) {
  const tone = toneOfStatus(detail.status);
  const isDraft = detail.status === 'draft';
  const items = isDraft ? [] : detail.items;
  const draftItems = isDraft ? detail.draftItems : [];
  const count = isDraft ? draftItems.length : items.length;

  return (
    <div className="dispatch-plan" data-component="dispatch-plan" data-tone={tone}>
      <div className="dispatch-plan__head">
        <h3 className="dispatch-plan__title">{detail.title}</h3>
        <span className="dispatch-plan__count">{count} 件事</span>
        <span className="dispatch-plan__spacer" />
        <span className="dispatch-plan__status" data-tone={tone}>
          {STATUS_LABEL[detail.status]}
        </span>
      </div>

      {isDraft ? (
        <ol className="dispatch-plan__steps">
          {draftItems.map((draft, index) => (
            <li className="dispatch-plan__step" data-state="wait" key={`${draft.title}-${index}`}>
              <span className="dispatch-plan__mark">{index + 1}</span>
              <div className="dispatch-plan__body">
                <p className="dispatch-plan__step-title">{draft.title}</p>
                <p className="dispatch-plan__step-desc">{draft.objective}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="dispatch-plan__steps">
          {items.map((item, index) => {
            const state = itemTone(item);
            const result = latestAttempt(item)?.result ?? null;
            const stateLabel = itemStateLabel(item);
            return (
              <li className="dispatch-plan__step" data-state={state} key={item.id}>
                <span className="dispatch-plan__mark">{itemMark(item, index)}</span>
                <div className="dispatch-plan__body">
                  <div className="dispatch-plan__step-head">
                    <p className="dispatch-plan__step-title">{item.title}</p>
                    <span className="dispatch-plan__spacer" />
                    {onFollowUp ? (
                      <button
                        type="button"
                        className="dispatch-plan__follow"
                        onClick={() => onFollowUp(item.id)}
                      >
                        追问
                      </button>
                    ) : null}
                    <span className="dispatch-plan__step-state" data-state={state}>
                      {stateLabel ?? '已完成'}
                    </span>
                  </div>
                  {result === null ? (
                    <p className="dispatch-plan__step-desc">{item.objective}</p>
                  ) : (
                    <p className="dispatch-plan__result">{result}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="dispatch-plan__foot">
        <span className="dispatch-plan__note">
          {isDraft
            ? '确认后才会把粘贴的文本发给模型'
            : `结果只基于你提供的文本 · ${detail.succeeded}/${detail.total} 已完成`}
        </span>
        <span className="dispatch-plan__spacer" />
        {onOpenDetail ? (
          <button type="button" className="dispatch-plan__link" onClick={onOpenDetail}>
            查看全部
          </button>
        ) : null}
      </div>
    </div>
  );
}
