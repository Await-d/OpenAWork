import type { DispatchAttempt, DispatchDetail, DispatchItem } from '@openAwork/shared';
import { Link } from 'react-router';
import {
  defaultExpanded,
  entryProgressLabel,
  itemMark,
  itemState,
  latestAttempt,
  railSegments,
} from './dispatch-entry-model.js';
import { roleLabels, statusLabels } from './dispatch-labels.js';

const failures = {
  'model-unavailable': '执行模型不可用，未产生结果。',
  'generation-failed': '模型生成失败，未产生结果。',
  'gateway-stopped': '网关停止，执行被中断。',
} as const;

/** 结果以引用式呈现：左侧一条中性竖线，不加底色，避免被读成另一个人的气泡。 */
function ItemResult({ item }: { item: DispatchItem }) {
  const attempt: DispatchAttempt | null = latestAttempt(item);
  if (!attempt) return null;
  if (attempt.error) {
    return (
      <p className="dispatch-entry__result" data-tone="alert">
        {failures[attempt.error]}
      </p>
    );
  }
  if (!attempt.result) return null;
  return <p className="dispatch-entry__result">{attempt.result}</p>;
}

/** 单条事项。动作（重试 / 追问 / 取消）由宿主传入，本组件不持有副作用。 */
export function DispatchEntryItem({
  item,
  actions,
}: {
  item: DispatchItem;
  actions?: React.ReactNode;
}) {
  const state = itemState(item);
  return (
    <li className="dispatch-entry__item" data-s={state}>
      <span className="dispatch-entry__mark" aria-hidden="true">
        {itemMark(item)}
      </span>
      <span className="dispatch-entry__item-title">{item.title}</span>
      <span className="dispatch-entry__item-role">{roleLabels[item.role]}</span>
      <ItemResult item={item} />
      {actions}
    </li>
  );
}

/** 分段进度轨：每个事项一段，段数 = 事项数，颜色只在这里承担语义。 */
export function DispatchProgressRail({ segments }: { segments: ReturnType<typeof railSegments> }) {
  if (segments.length === 0) return null;
  return (
    <div className="dispatch-entry__rail" aria-hidden="true">
      {segments.map((segment, index) => (
        <i key={index} data-s={segment} />
      ))}
    </div>
  );
}

export interface DispatchEntryProps {
  detail: DispatchDetail;
  expanded: boolean;
  /** 切换展开。由宿主决定是改 URL 还是改本地状态。 */
  onToggle: () => void;
  /** 事项级动作区（重试 / 追问 / 取消），由宿主装配。 */
  renderItemActions?: (item: DispatchItem) => React.ReactNode;
}

/**
 * 派工条目：一条 = 一次派工。
 *
 * 结构顺序刻意固定为「标题行 → 进度轨 → 事项 → 条目尾」，四段在所有条目里
 * 完全一致。早期版本让「已完成」与「进行中」走两套结构（前者无事项列表），
 * 结果是同一屏里出现两种行高与两种对齐，看上去像两个人写的。
 */
export function DispatchEntry({
  detail,
  expanded,
  onToggle,
  renderItemActions,
}: DispatchEntryProps) {
  const segments = railSegments(detail);
  const items = detail.items;
  const canExpand = items.length > 0;

  return (
    <article className="dispatch-entry" data-status={detail.status}>
      <div className="dispatch-entry__head">
        <h2 className="dispatch-entry__title">{detail.title}</h2>
        <div className="dispatch-entry__meta">
          <span className="dispatch-entry__state">{statusLabels[detail.status]}</span>
          <span className="dispatch-entry__progress">{entryProgressLabel(detail)}</span>
        </div>
      </div>

      <DispatchProgressRail segments={segments} />

      {expanded && canExpand ? (
        <ul className="dispatch-entry__items">
          {items.map((item) => (
            <DispatchEntryItem key={item.id} item={item} actions={renderItemActions?.(item)} />
          ))}
        </ul>
      ) : null}

      <div className="dispatch-entry__foot">
        {canExpand ? (
          <button type="button" className="dispatch-entry__toggle" onClick={onToggle}>
            {expanded ? '收起' : `展开 ${items.length} 项`}
          </button>
        ) : null}
        <span className="dispatch-entry__from">
          {detail.originSessionId ? (
            <>
              来自 <Link to={`/chat/${encodeURIComponent(detail.originSessionId)}`}>原会话</Link>
            </>
          ) : (
            '独立发起'
          )}
          <span aria-hidden="true">·</span>
          {detail.selection.modelId}
        </span>
      </div>
    </article>
  );
}

/** 摘要态条目（列表里尚未加载详情时的占位，只有标题 + 进度数字）。 */
export function DispatchEntrySkeleton() {
  return (
    <article className="dispatch-entry" data-skeleton="1">
      <div className="dispatch-entry__head">
        <span className="dispatch-entry__title-skeleton" />
      </div>
      <div className="dispatch-entry__rail" aria-hidden="true">
        <i data-s="wait" />
        <i data-s="wait" />
      </div>
    </article>
  );
}

export { defaultExpanded };
