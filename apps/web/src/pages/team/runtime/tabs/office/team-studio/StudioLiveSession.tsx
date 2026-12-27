/**
 * team-studio · 活跃会话筛选器与右侧「会话实时渲染」面板
 *
 * - StudioSessionPicker：挂在 3D 视图顶栏团队名称上，点击展开活跃会话列表，
 *   支持按关键词 / 活跃范围筛选；点击某个会话后由上层打开实时渲染面板。
 * - StudioLiveSessionPanel：右侧独立浮层（与右侧主对话面板 TeamChatDock 互不替代），
 *   实时展示所选会话的任务、动作、进度与最近消息 / 流式输出。
 */

import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  filterLiveSessions,
  type LiveSessionScope,
  type StudioLiveSession,
} from './live-sessions.js';

export interface StudioSessionPickerProps {
  title: string;
  sessions: readonly StudioLiveSession[];
  selectedSessionId: string | null;
  livePanelOpen: boolean;
  onSelectSession: (sessionId: string) => void;
}

export function StudioSessionPicker({
  title,
  sessions,
  selectedSessionId,
  livePanelOpen,
  onSelectSession,
}: StudioSessionPickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<LiveSessionScope>('active');
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const activeCount = useMemo(
    () => sessions.filter((session) => session.active).length,
    [sessions],
  );
  const visible = useMemo(
    () => filterLiveSessions(sessions, { query, scope }),
    [sessions, query, scope],
  );

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node | null)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const selectedActive =
    livePanelOpen && selectedSessionId
      ? sessions.find((session) => session.sessionId === selectedSessionId)
      : undefined;

  return (
    <div className="ts-session-picker" ref={rootRef}>
      <h2 className="ts-top__title" title={title}>
        <button
          type="button"
          className={`ts-top__title-btn${open ? ' is-open' : ''}${selectedActive ? ' is-live' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${title}，筛选活跃会话`}
          title="筛选活跃会话，查看会话实时渲染信息"
          onClick={() => setOpen((value) => !value)}
        >
          <span className="ts-top__title-text">{title}</span>
          {selectedActive ? (
            <span
              className="ts-top__live-chip"
              title={`正在查看 ${selectedActive.name} 的实时渲染`}
            >
              <i aria-hidden="true" />
              实时 · {selectedActive.name}
            </span>
          ) : null}
          <svg
            className="ts-top__title-caret"
            viewBox="0 0 12 12"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M2.5 4.5 6 8l3.5-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </h2>

      {open ? (
        <div className="ts-session-picker__pop" role="dialog" aria-label="活跃会话筛选">
          <div className="ts-session-picker__head">
            <div>
              <p className="ts-session-picker__eyebrow">ACTIVE SESSIONS</p>
              <h3 className="ts-session-picker__title">活跃会话</h3>
            </div>
            <span className="ts-session-picker__count">
              活跃 {activeCount} / 共 {sessions.length}
            </span>
          </div>
          <div className="ts-session-picker__controls">
            <div className="ts-session-picker__scopes" role="group" aria-label="会话范围">
              <button
                type="button"
                className={`ts-session-picker__scope${scope === 'active' ? ' is-active' : ''}`}
                aria-pressed={scope === 'active'}
                onClick={() => setScope('active')}
              >
                仅活跃
              </button>
              <button
                type="button"
                className={`ts-session-picker__scope${scope === 'all' ? ' is-active' : ''}`}
                aria-pressed={scope === 'all'}
                onClick={() => setScope('all')}
              >
                全部
              </button>
            </div>
            <input
              ref={inputRef}
              type="search"
              className="ts-session-picker__search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选活跃会话…"
              aria-label="筛选会话"
            />
          </div>
          <div className="ts-session-picker__list">
            {visible.length === 0 ? (
              <p className="ts-session-picker__empty">
                {scope === 'active' ? '暂无活跃会话' : '没有匹配的会话'}
              </p>
            ) : (
              visible.map((session) => {
                const selected = livePanelOpen && session.sessionId === selectedSessionId;
                return (
                  <button
                    key={session.sessionId}
                    type="button"
                    className={`ts-session-picker__item${selected ? ' is-selected' : ''}`}
                    aria-pressed={selected}
                    onClick={() => {
                      onSelectSession(session.sessionId);
                      setOpen(false);
                    }}
                  >
                    <span
                      className="ts-session-picker__dot"
                      data-live={session.active ? 'true' : 'false'}
                      data-streaming={session.streaming ? 'true' : 'false'}
                      aria-hidden="true"
                    />
                    <span className="ts-session-picker__main">
                      <span className="ts-session-picker__row">
                        <strong>{session.name}</strong>
                        <span className="ts-session-picker__layer">{session.layerLabel}</span>
                        <span className={`ts-session-picker__state is-${session.state}`}>
                          {session.stateLabel}
                        </span>
                      </span>
                      <span className="ts-session-picker__sub">
                        {session.actionLabel || session.title || '暂无实时动作'}
                      </span>
                      {session.latestText ? (
                        <span className="ts-session-picker__msg">{session.latestText}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface StudioLiveSessionPanelProps {
  session: StudioLiveSession | null;
  onClose: () => void;
}

export const StudioLiveSessionPanel = memo(function StudioLiveSessionPanel({
  session,
  onClose,
}: StudioLiveSessionPanelProps): ReactElement | null {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastMessage = session?.messages[session.messages.length - 1];
  const lastContent = lastMessage?.content ?? '';

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    // 合并到下一帧再读取 scrollHeight，避免流式更新提交阶段同步读取布局触发强制回流。
    const frame = window.requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [session?.sessionId, session?.messages.length, lastContent]);

  if (!session) return null;
  const live = session.active || session.streaming;
  return (
    <aside className="ts-live-panel" role="complementary" aria-label="会话实时渲染">
      <header className="ts-live-panel__head">
        <div className="ts-live-panel__identity">
          <p className="ts-live-panel__eyebrow">LIVE RENDER · 会话实时渲染</p>
          <h3 className="ts-live-panel__title">{session.name}</h3>
          <div className="ts-live-panel__meta">
            <span className="ts-live-panel__layer">{session.layerLabel}</span>
            <span className={`ts-live-panel__state is-${session.state}`}>
              <i data-live={live ? 'true' : 'false'} aria-hidden="true" />
              {session.stateLabel}
            </span>
            {session.streaming ? (
              <span className="ts-live-panel__streaming">正在实时输出</span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className="ts-live-panel__close"
          aria-label="关闭会话实时渲染"
          title="关闭实时渲染"
          onClick={onClose}
        >
          ×
        </button>
      </header>

      <div className="ts-live-panel__body">
        <section className="ts-live-panel__section">
          <h4 className="ts-live-panel__section-title">当前任务</h4>
          <p className="ts-live-panel__task">
            {session.title || session.actionLabel || '暂无任务'}
          </p>
          <div className="ts-live-panel__kv">
            <span>实时动作</span>
            <strong>{session.actionLabel || session.stateLabel}</strong>
          </div>
          {session.substate ? (
            <div className="ts-live-panel__kv">
              <span>当前阶段</span>
              <strong>{session.substate}</strong>
            </div>
          ) : null}
          <div className="ts-live-panel__progress" aria-label={`推进度 ${session.progress}%`}>
            <span style={{ width: `${Math.max(0, Math.min(100, session.progress))}%` }} />
          </div>
          <div className="ts-live-panel__progress-label">
            <span>推进进度</span>
            <strong>{session.progress}%</strong>
          </div>
        </section>

        <section className="ts-live-panel__section ts-live-panel__section--live">
          <div className="ts-live-panel__section-head">
            <h4 className="ts-live-panel__section-title">实时渲染</h4>
            <span className="ts-live-panel__msg-count">{session.messages.length} 条</span>
          </div>
          <div
            className="ts-live-panel__messages"
            ref={scrollRef}
            role="log"
            aria-live="polite"
            aria-label="会话实时消息"
          >
            {session.messages.length === 0 ? (
              <p className="ts-live-panel__empty">暂无消息，等待会话输出…</p>
            ) : (
              session.messages.map((message) => (
                <div
                  key={message.id}
                  className={`ts-live-panel__msg is-${message.role}${message.streaming ? ' is-streaming' : ''}`}
                >
                  <span className="ts-live-panel__role">
                    {message.role === 'user' ? '用户' : '助手'}
                  </span>
                  <p className="ts-live-panel__text">
                    {message.content}
                    {message.streaming ? (
                      <i className="ts-live-panel__caret" aria-hidden="true" />
                    ) : null}
                  </p>
                </div>
              ))
            )}
          </div>
        </section>

        <footer className="ts-live-panel__foot">
          <span>会话 ID</span>
          <code title={session.sessionId}>{session.sessionId}</code>
        </footer>
      </div>
    </aside>
  );
});
