import type {
  DispatchDetail,
  DispatchItem,
  DispatchItemAction,
  DispatchList,
} from '@openAwork/shared';
import { useActionState, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useAuthStore } from '../../stores/auth/auth.js';
import { DispatchEntry } from './dispatch-entry.js';
import { defaultExpanded, groupByDay } from './dispatch-entry-model.js';
import { modelDisclosure } from './dispatch-labels.js';
import { DispatchDraftEditor } from './dispatch-draft-forms.js';
import { dispatchError, useDispatches } from './use-dispatches.js';
import './dispatches-page.css';

/**
 * 事项级动作（重试 / 追问 / 取消）。
 *
 * 必须单独成组件：`useActionState` 是每个事项一份的，写在列表里会变成
 * 条件调用 Hook。动作区挂在事项内部而不是条目级，因为「重试第 3 项」和
 * 「追问第 1 项」是两件不同的事，共用一组按钮会让用户不知道作用于谁。
 */
function ItemActions({
  item,
  locked,
  busy,
  act,
}: {
  item: DispatchItem;
  locked: boolean;
  busy: boolean;
  act: (action: DispatchItemAction) => Promise<unknown>;
}) {
  const [question, setQuestion] = useState('');
  const latest = item.attempts.reduce<(typeof item.attempts)[number] | null>(
    (best, attempt) => (best === null || attempt.number > best.number ? attempt : best),
    null,
  );
  const [error, submit, pending] = useActionState(async (_previous: string, form: FormData) => {
    const kind = form.get('kind');
    if (!latest || busy) return '';
    try {
      if (kind === 'follow-up') {
        if (!question.trim()) return '请输入追问内容。';
        await act({ kind, expectedAttemptId: latest.id, question: question.trim() });
        setQuestion('');
      } else if (kind === 'cancel' || kind === 'retry') {
        await act({ kind, expectedAttemptId: latest.id });
      }
      return '';
    } catch (cause) {
      return dispatchError(cause, '无法更新此事项，请核对最新状态后重试。');
    }
  }, '');

  const canCancel =
    !locked &&
    latest &&
    !latest.stopRequested &&
    (latest.status === 'queued' || latest.status === 'running');
  const canRetry =
    !locked &&
    (latest?.status === 'failed' ||
      latest?.status === 'interrupted' ||
      latest?.status === 'cancelled');
  const canAsk = !locked && latest?.status === 'succeeded';
  if (!canCancel && !canRetry && !canAsk) return null;

  return (
    <form action={submit} className="dispatch-entry__actions">
      {canAsk ? (
        <input
          className="dispatch-entry__ask"
          placeholder="追问这一项…"
          maxLength={2000}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          disabled={pending || busy}
        />
      ) : null}
      {canAsk ? (
        <button
          className="dispatch-entry__action"
          name="kind"
          value="follow-up"
          disabled={pending || busy || question.trim().length === 0}
        >
          追问
        </button>
      ) : null}
      {canRetry ? (
        <button
          className="dispatch-entry__action"
          name="kind"
          value="retry"
          disabled={pending || busy}
        >
          重试
        </button>
      ) : null}
      {canCancel ? (
        <button
          className="dispatch-entry__action"
          name="kind"
          value="cancel"
          data-tone="danger"
          disabled={pending || busy}
        >
          取消
        </button>
      ) : null}
      {pending ? <span className="dispatch-entry__action-hint">处理中…</span> : null}
      {error ? (
        <span role="alert" className="dispatch-entry__action-hint" data-tone="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

function DispatchTimeline({
  list,
  cursor,
  setCursor,
  nextCursor,
  pageLoading,
}: {
  list: DispatchList;
  cursor: string | undefined;
  setCursor: (value: string | undefined) => void;
  nextCursor: string | null;
  pageLoading: boolean;
}) {
  const groups = groupByDay(list.entries);
  return (
    <>
      {groups.map((group) => (
        <section key={group.key} className="dispatch-day">
          <h2 className="dispatch-day__label">{group.label}</h2>
          {group.entries.map((summary) => (
            <Link
              key={summary.id}
              className="dispatch-day__link"
              to={`/dispatches/${encodeURIComponent(summary.id)}`}
            >
              <span className="dispatch-day__title">{summary.title}</span>
              <span className="dispatch-day__progress">
                {summary.succeeded}/{summary.total}
              </span>
            </Link>
          ))}
        </section>
      ))}
      {(cursor || nextCursor) && (
        <div className="dispatch-pager">
          {cursor ? (
            <button type="button" onClick={() => setCursor(undefined)}>
              回到最新
            </button>
          ) : null}
          {nextCursor ? (
            <button type="button" onClick={() => setCursor(nextCursor)} disabled={pageLoading}>
              更早的记录
            </button>
          ) : null}
        </div>
      )}
    </>
  );
}

function DispatchWorkspace({
  id,
  gatewayUrl,
  email,
}: {
  id: string | undefined;
  gatewayUrl: string;
  email: string | null;
}) {
  const { list, detail, error, busy, mutate, cursor, setCursor, reload, nextCursor, pageLoading } =
    useDispatches(gatewayUrl, email, id);
  const enabled = list?.enabled === true;
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const isExpanded = (candidate: DispatchDetail) =>
    expandedIds[candidate.id] ?? defaultExpanded(candidate.status);

  return (
    <div className="dispatch-page">
      <div className="dispatch-shell">
        <header className="dispatch-hero">
          <h1>派工</h1>
          {list ? <span className="dispatch-hero__count">{list.entries.length} 次</span> : null}
          <span className="dispatch-hero__spacer" />
          <Link className="dispatch-hero__start" to="/chat">
            在对话里发起 →
          </Link>
        </header>
        <p className="dispatch-hero__lede">
          每次派工都在原会话里留有卡片。这里是全部历史，点开看细节。
        </p>

        {list && !enabled ? (
          <p role="status" className="dispatch-notice">
            派工已被网关主动关闭（<code>OPENAWORK_ENABLE_DISPATCH=0</code>
            ）。移除该配置并重启网关即可重新启用；已有记录仍可查看与取消。
          </p>
        ) : null}

        {error ? (
          <div className="dispatch-notice" role="alert">
            <p>{error}</p>
            <button type="button" onClick={reload} disabled={busy}>
              重新加载
            </button>
          </div>
        ) : null}

        {!error && (!list || (id && !detail)) ? (
          <p role="status" className="dispatch-loading">
            正在加载…
          </p>
        ) : null}

        {!id && list ? (
          list.entries.length === 0 ? (
            <div className="dispatch-empty">
              <strong>还没有派工记录</strong>
              在任意对话里输入 <code>/dispatch</code> 发起第一次。
            </div>
          ) : (
            <DispatchTimeline
              list={list}
              cursor={cursor}
              setCursor={setCursor}
              nextCursor={nextCursor}
              pageLoading={pageLoading}
            />
          )
        ) : null}

        {id && detail ? (
          <>
            <Link className="dispatch-back" to="/dispatches">
              ← 全部派工
            </Link>
            <DispatchEntry
              detail={detail}
              expanded={isExpanded(detail)}
              onToggle={() =>
                setExpandedIds((previous) => ({
                  ...previous,
                  [detail.id]: !isExpanded(detail),
                }))
              }
              renderItemActions={(item) => (
                <ItemActions
                  item={item}
                  locked={!enabled}
                  busy={busy}
                  act={(action) => mutate((api, token) => api.act(token, id, item.id, action))}
                />
              )}
            />
            {detail.status === 'draft' ? (
              <DispatchDraftEditor
                detail={detail}
                enabled={enabled}
                busy={busy}
                save={(input) => mutate((api, token) => api.editDraft(token, id, input))}
                confirm={(revision) => mutate((api, token) => api.confirm(token, id, revision))}
              />
            ) : null}
            <details className="dispatch-context">
              <summary>原始需求</summary>
              <p>{detail.request}</p>
              {detail.excerpt ? <p>{detail.excerpt}</p> : null}
              <p className="dispatch-context__disclosure">{modelDisclosure}</p>
            </details>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function DispatchesPage() {
  const { dispatchId } = useParams();
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const email = useAuthStore((state) => state.email);
  return (
    <DispatchWorkspace
      key={JSON.stringify([gatewayUrl, email, dispatchId])}
      gatewayUrl={gatewayUrl}
      email={email}
      id={dispatchId}
    />
  );
}
