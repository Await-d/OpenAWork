import { useEffect, useRef, useState } from 'react';
import { promptAction } from '@openAwork/shared-ui';
import type {
  BotsClient,
  BotRequestDirection,
  BotRequestKind,
  BotRequestView,
  BotView,
} from '@openAwork/web-client';
import {
  BOT_REQUEST_DIRECTION_LABELS,
  BOT_REQUEST_KIND_LABELS,
  BOT_REQUEST_STATUS_LABELS,
  formatBotRequestPeer,
  resolveBotRequestTarget,
} from './bots-page-model.js';

interface BotRequestsPanelProps {
  token: string | null;
  client: BotsClient;
  botId: string;
  bots: BotView[];
  onError: (message: string | null) => void;
  /** 页面实时刷新信号（递增时静默重拉列表，不展示整页 loading）。 */
  refreshSignal?: number;
}

/** Bot 间请求：收件箱 / 发件箱列表、最小创建表单与待处理请求回复。 */
export function BotRequestsPanel({
  token,
  client,
  botId,
  bots,
  onError,
  refreshSignal,
}: BotRequestsPanelProps) {
  const [direction, setDirection] = useState<BotRequestDirection>('inbox');
  const [requests, setRequests] = useState<BotRequestView[]>([]);
  const [loading, setLoading] = useState(false);
  const [version, setVersion] = useState(0);
  const [target, setTarget] = useState('');
  const [kind, setKind] = useState<BotRequestKind>('question');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [creating, setCreating] = useState(false);
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 当前列表上下文（botId + direction）：切换时才清空列表 / 提示。 */
  const listKeyRef = useRef<string | null>(null);
  /** 当前上下文是否已完成过一次加载：已加载后静默刷新不再显示「正在加载…」。 */
  const loadedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const listKey = `${botId}:${direction}`;
    const contextChanged = listKeyRef.current !== listKey;
    if (contextChanged) {
      listKeyRef.current = listKey;
      loadedRef.current = false;
      setRequests([]);
      setNotice(null);
    }
    if (!token) {
      setLoading(false);
      return;
    }
    // 首次加载 / 切换 Bot / 切方向时显示加载态；实时刷新信号只静默重拉，
    // 保留旧列表直到新数据到达，避免每次轮询都闪一下「正在加载…」。
    setLoading(true);
    void client
      .listRequests(token, botId, { direction, limit: 50 })
      .then((list) => {
        if (cancelled) return;
        loadedRef.current = true;
        setRequests(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          onError(cause instanceof Error ? cause.message : '读取 Bot 请求失败。');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, client, direction, onError, refreshSignal, token, version]);

  const submitRequest = async () => {
    if (!token || creating) return;
    const resolved = resolveBotRequestTarget(target, bots);
    if (!resolved) {
      onError('请填写目标 Bot 的名称或 ID。');
      return;
    }
    if (!body.trim()) {
      onError('请填写请求内容。');
      return;
    }
    setCreating(true);
    try {
      const result = await client.createRequest(token, botId, {
        ...resolved,
        kind,
        subject: subject.trim(),
        body: body.trim(),
      });
      setNotice(result.duplicate ? '存在相同的待处理请求，已返回已有请求。' : '请求已发送。');
      setTarget('');
      setSubject('');
      setBody('');
      setVersion((value) => value + 1);
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '发送请求失败。');
    } finally {
      setCreating(false);
    }
  };

  const replyRequest = async (request: BotRequestView) => {
    if (!token || replyingId) return;
    const peer = formatBotRequestPeer(request, 'inbox');
    const answer = await promptAction({
      title: '回复 Bot 请求',
      description: `回复来自「${peer}」的请求：`,
      label: '回复内容',
      confirmLabel: '发送回复',
    });
    if (answer === null) return;
    const trimmed = answer.trim();
    if (!trimmed) {
      onError('回复内容不能为空。');
      return;
    }
    setReplyingId(request.id);
    try {
      await client.replyRequest(token, botId, request.id, trimmed);
      setNotice('已回复请求。');
      setVersion((value) => value + 1);
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '回复请求失败。');
    } finally {
      setReplyingId(null);
    }
  };

  return (
    <section className="bots-card" aria-label="Bot 间请求">
      <div className="bots-card-head">
        <h3>Bot 间请求</h3>
        <div className="bots-btn-row">
          <select
            className="bots-compact-select"
            value={direction}
            aria-label="请求方向"
            onChange={(event) => setDirection(event.target.value as BotRequestDirection)}
          >
            {Object.entries(BOT_REQUEST_DIRECTION_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="bots-link-btn"
            onClick={() => setVersion((value) => value + 1)}
            disabled={loading}
          >
            刷新
          </button>
        </div>
      </div>

      {notice ? <p className="bots-notice">{notice}</p> : null}

      {loading && !loadedRef.current ? (
        <p className="bots-empty">正在加载…</p>
      ) : requests.length === 0 ? (
        <p className="bots-empty">暂无请求。</p>
      ) : (
        <ul className="bots-list bots-revision-list">
          {requests.map((request) => (
            <li key={request.id} className="bots-list-row bots-request-row">
              <div className="bots-request-meta">
                <span>{BOT_REQUEST_KIND_LABELS[request.kind]}</span>
                <span>{BOT_REQUEST_STATUS_LABELS[request.status]}</span>
                <span>
                  {direction === 'inbox' ? '来自' : '发往'}{' '}
                  {formatBotRequestPeer(request, direction)}
                </span>
                {request.chainDepth > 1 ? <span>链深 {request.chainDepth}</span> : null}
                <span>{request.createdAt}</span>
              </div>
              {request.subject ? <strong>{request.subject}</strong> : null}
              <p className="bots-request-body">{request.body}</p>
              {request.answer ? (
                <p className="bots-request-answer">回复：{request.answer}</p>
              ) : null}
              {direction === 'inbox' && request.status === 'pending' ? (
                <button
                  type="button"
                  className="bots-link-btn"
                  onClick={() => void replyRequest(request)}
                  disabled={replyingId !== null}
                >
                  {replyingId === request.id ? '回复中…' : '回复'}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <div className="bots-inline-form">
        <input
          placeholder="目标 Bot 名称或 ID"
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        />
        <select
          value={kind}
          aria-label="请求类型"
          onChange={(event) => setKind(event.target.value as BotRequestKind)}
        >
          {Object.entries(BOT_REQUEST_KIND_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <input
          placeholder="主题（可选）"
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
        />
        <textarea
          rows={2}
          placeholder="请求内容"
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
        <button
          type="button"
          className="bots-btn"
          onClick={() => void submitRequest()}
          disabled={creating}
        >
          {creating ? '发送中…' : '发送请求'}
        </button>
      </div>
    </section>
  );
}
