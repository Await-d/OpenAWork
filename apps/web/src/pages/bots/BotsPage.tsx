import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  createBotsClient,
  type BotHomeItemView,
  type BotHomeView,
  type BotView,
  type BotWhoCanAskRuleView,
  type BotWhoCanAskSubjectType,
  type BotTriggerView,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  BOT_HOME_COLUMNS,
  BOT_STATUS_LABELS,
  BOT_TRIGGER_TYPE_LABELS,
  BOT_WHO_CAN_ASK_LABELS,
  botHomeItemBadge,
  formatBotTriggerConfig,
} from './bots-page-model.js';
import './bots-page.css';

const EMPTY_HOME: BotHomeView = {
  needsYou: [],
  inProgress: [],
  planned: [],
  closed: [],
};

function HomeColumn({
  title,
  tone,
  items,
  onOpenSession,
}: {
  title: string;
  tone: string;
  items: BotHomeItemView[];
  onOpenSession: (sessionId: string) => void;
}) {
  return (
    <section className="bots-home-column" data-tone={tone} aria-label={title}>
      <header className="bots-home-column__head">
        <span>{title}</span>
        <span className="bots-home-column__count">{items.length}</span>
      </header>
      <div className="bots-home-column__body">
        {items.length === 0 ? (
          <p className="bots-empty">暂无</p>
        ) : (
          items.map((item) => (
            <article key={`${item.kind}:${item.id}`} className="bots-home-card">
              <div className="bots-home-card__meta">
                <span className="bots-home-card__kind">{botHomeItemBadge(item)}</span>
                <span className="bots-home-card__status">{item.status}</span>
              </div>
              <div className="bots-home-card__title">{item.title}</div>
              {item.detail ? <p className="bots-home-card__detail">{item.detail}</p> : null}
              {item.sessionId ? (
                <button
                  type="button"
                  className="bots-link-btn"
                  onClick={() => onOpenSession(item.sessionId ?? '')}
                >
                  打开会话
                </button>
              ) : null}
            </article>
          ))
        )}
      </div>
    </section>
  );
}

export default function BotsPage() {
  const navigate = useNavigate();
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);
  const client = useMemo(() => createBotsClient(gatewayUrl), [gatewayUrl]);

  const [bots, setBots] = useState<BotView[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [home, setHome] = useState<BotHomeView>(EMPTY_HOME);
  const [triggers, setTriggers] = useState<BotTriggerView[]>([]);
  const [whoCanAsk, setWhoCanAsk] = useState<BotWhoCanAskRuleView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [savingMemory, setSavingMemory] = useState(false);

  const [newBotName, setNewBotName] = useState('');
  const [newBotPurpose, setNewBotPurpose] = useState('');
  const [newBotAgentId, setNewBotAgentId] = useState('');
  const [newBotWorkspace, setNewBotWorkspace] = useState('');
  const [creating, setCreating] = useState(false);
  const [showCreate, setShowCreate] = useState(false);

  const [triggerType, setTriggerType] = useState<'channel' | 'schedule'>('channel');
  const [channelId, setChannelId] = useState('');
  const [chatId, setChatId] = useState('');
  const [requireMention, setRequireMention] = useState(true);
  const [schedulePrompt, setSchedulePrompt] = useState('');
  const [scheduleKind, setScheduleKind] = useState<'every' | 'cron' | 'at'>('every');
  const [scheduleEvery, setScheduleEvery] = useState('3600000');
  const [scheduleExpr, setScheduleExpr] = useState('0 9 * * *');
  const [scheduleTz, setScheduleTz] = useState('Asia/Shanghai');
  const [scheduleAt, setScheduleAt] = useState('');
  const [addingTrigger, setAddingTrigger] = useState(false);

  const [ruleType, setRuleType] = useState<BotWhoCanAskSubjectType>('anyone');
  const [ruleSubject, setRuleSubject] = useState('');
  const [savingRules, setSavingRules] = useState(false);

  const selectedBot = useMemo(
    () => bots.find((bot) => bot.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const loadBots = useCallback(async () => {
    if (!token) {
      setLoading(false);
      setError('登录已失效，请重新登录。');
      return;
    }
    setLoading(true);
    try {
      const next = await client.list(token);
      setBots(next);
      setSelectedBotId((previous) =>
        previous && next.some((bot) => bot.id === previous) ? previous : (next[0]?.id ?? null),
      );
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取 Bot 列表失败。');
    } finally {
      setLoading(false);
    }
  }, [client, token]);

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  useEffect(() => {
    if (!selectedBotId || !token) {
      setHome(EMPTY_HOME);
      setTriggers([]);
      setWhoCanAsk([]);
      setMemoryDraft('');
      return;
    }
    const controller = new AbortController();
    void client
      .getHome(token, selectedBotId, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setHome(data.home);
        setTriggers(data.triggers);
        setWhoCanAsk(data.whoCanAsk);
        setMemoryDraft(data.bot.memory);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '读取 Bot Home 失败。');
      });
    return () => controller.abort();
  }, [client, selectedBotId, token]);

  const createBot = useCallback(async () => {
    if (!token || creating) return;
    if (newBotName.trim().length === 0) {
      setError('请输入 Bot 名称。');
      return;
    }
    setCreating(true);
    try {
      const created = await client.create(token, {
        name: newBotName.trim(),
        purpose: newBotPurpose.trim(),
        ...(newBotAgentId.trim() ? { agentId: newBotAgentId.trim() } : {}),
        ...(newBotWorkspace.trim() ? { workspaceRoot: newBotWorkspace.trim() } : {}),
      });
      setBots((previous) => [created, ...previous]);
      setSelectedBotId(created.id);
      setNewBotName('');
      setNewBotPurpose('');
      setNewBotAgentId('');
      setNewBotWorkspace('');
      setShowCreate(false);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建 Bot 失败。');
    } finally {
      setCreating(false);
    }
  }, [client, creating, newBotAgentId, newBotName, newBotPurpose, newBotWorkspace, token]);

  const saveMemory = useCallback(async () => {
    if (!token || !selectedBotId || savingMemory) return;
    setSavingMemory(true);
    try {
      const saved = await client.putMemory(token, selectedBotId, memoryDraft);
      setBots((previous) =>
        previous.map((bot) => (bot.id === selectedBotId ? { ...bot, memory: saved } : bot)),
      );
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存记忆失败。');
    } finally {
      setSavingMemory(false);
    }
  }, [client, memoryDraft, savingMemory, selectedBotId, token]);

  const addTrigger = useCallback(async () => {
    if (!token || !selectedBotId || addingTrigger) return;
    setAddingTrigger(true);
    try {
      if (triggerType === 'channel') {
        if (!channelId.trim()) throw new Error('请填写渠道 ID。');
        await client.createTrigger(token, selectedBotId, {
          type: 'channel',
          config: {
            channelId: channelId.trim(),
            ...(chatId.trim() ? { chatId: chatId.trim() } : {}),
            requireMention,
          },
        });
        setChannelId('');
        setChatId('');
      } else {
        if (!schedulePrompt.trim()) throw new Error('请填写定时任务 prompt。');
        await client.createTrigger(token, selectedBotId, {
          type: 'schedule',
          config: {
            prompt: schedulePrompt.trim(),
            scheduleKind,
            ...(scheduleKind === 'every'
              ? { scheduleEvery: Number(scheduleEvery) }
              : scheduleKind === 'cron'
                ? { scheduleExpr, scheduleTz }
                : { scheduleAt: new Date(scheduleAt).getTime() }),
          },
        });
        setSchedulePrompt('');
      }
      const data = await client.getHome(token, selectedBotId);
      setTriggers(data.triggers);
      setHome(data.home);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建触发器失败。');
    } finally {
      setAddingTrigger(false);
    }
  }, [
    addingTrigger,
    channelId,
    chatId,
    client,
    requireMention,
    scheduleAt,
    scheduleEvery,
    scheduleExpr,
    scheduleKind,
    schedulePrompt,
    scheduleTz,
    selectedBotId,
    token,
    triggerType,
  ]);

  const removeTrigger = useCallback(
    async (triggerId: string) => {
      if (!token || !selectedBotId) return;
      try {
        await client.deleteTrigger(token, selectedBotId, triggerId);
        setTriggers((previous) => previous.filter((trigger) => trigger.id !== triggerId));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '删除触发器失败。');
      }
    },
    [client, selectedBotId, token],
  );

  const addRule = useCallback(async () => {
    if (!token || !selectedBotId || savingRules) return;
    if (
      (ruleType === 'user' || ruleType === 'role' || ruleType === 'team') &&
      !ruleSubject.trim()
    ) {
      setError('该规则类型需要填写 subjectId。');
      return;
    }
    setSavingRules(true);
    try {
      const rules = await client.putWhoCanAsk(token, selectedBotId, [
        ...whoCanAsk.map((rule) => ({
          subjectType: rule.subjectType,
          ...(rule.subjectId ? { subjectId: rule.subjectId } : {}),
        })),
        {
          subjectType: ruleType,
          ...(ruleType === 'user' || ruleType === 'role' || ruleType === 'team'
            ? { subjectId: ruleSubject.trim() }
            : {}),
        },
      ]);
      setWhoCanAsk(rules);
      setRuleSubject('');
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '更新 who-can-ask 失败。');
    } finally {
      setSavingRules(false);
    }
  }, [client, ruleSubject, ruleType, savingRules, selectedBotId, token, whoCanAsk]);

  const removeRule = useCallback(
    async (ruleId: number) => {
      if (!token || !selectedBotId || savingRules) return;
      setSavingRules(true);
      try {
        const remaining = whoCanAsk.filter((rule) => rule.id !== ruleId);
        const rules = await client.putWhoCanAsk(
          token,
          selectedBotId,
          remaining.map((rule) => ({
            subjectType: rule.subjectType,
            ...(rule.subjectId ? { subjectId: rule.subjectId } : {}),
          })),
        );
        setWhoCanAsk(rules);
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '移除规则失败。');
      } finally {
        setSavingRules(false);
      }
    },
    [client, savingRules, selectedBotId, token, whoCanAsk],
  );

  return (
    <div className="bots-page">
      <header className="page-header">
        <div>
          <h1 className="page-title">数字同事（Bots）</h1>
          <p className="bots-subtitle">
            把渠道、定时任务、通知与 Agent 组合成可持续协作的 Bot；Needs you 复用通知中心
            actionable，任务列复用统一任务池。
          </p>
        </div>
        <button
          type="button"
          className="bots-btn bots-btn--primary"
          onClick={() => setShowCreate((previous) => !previous)}
        >
          {showCreate ? '收起新建' : '新建 Bot'}
        </button>
      </header>

      {error ? (
        <div className="bots-error" role="alert">
          {error}
        </div>
      ) : null}

      {showCreate ? (
        <section className="bots-create">
          <div className="bots-create__grid">
            <label>
              <span>名称 *</span>
              <input
                value={newBotName}
                onChange={(event) => setNewBotName(event.target.value)}
                placeholder="例如：值班助手"
              />
            </label>
            <label>
              <span>职责 / 用途</span>
              <input
                value={newBotPurpose}
                onChange={(event) => setNewBotPurpose(event.target.value)}
                placeholder="巡检构建、汇总告警…"
              />
            </label>
            <label>
              <span>Agent ID（可选）</span>
              <input
                value={newBotAgentId}
                onChange={(event) => setNewBotAgentId(event.target.value)}
                placeholder="绑定已有 Agent"
              />
            </label>
            <label>
              <span>工作目录（可选）</span>
              <input
                value={newBotWorkspace}
                onChange={(event) => setNewBotWorkspace(event.target.value)}
                placeholder="/abs/path/to/workspace"
              />
            </label>
          </div>
          <div className="bots-create__actions">
            <button
              type="button"
              className="bots-btn bots-btn--primary"
              onClick={() => void createBot()}
              disabled={creating}
            >
              {creating ? '创建中…' : '创建'}
            </button>
          </div>
        </section>
      ) : null}

      <div className="bots-layout">
        <aside className="bots-sidebar" aria-label="Bot 列表">
          {loading ? (
            <p className="bots-empty">正在加载…</p>
          ) : bots.length === 0 ? (
            <p className="bots-empty">还没有 Bot，点击右上角新建。</p>
          ) : (
            bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                className="bots-sidebar-item"
                data-active={bot.id === selectedBotId}
                onClick={() => setSelectedBotId(bot.id)}
              >
                <span className="bots-sidebar-item__name">{bot.name}</span>
                <span className="bots-sidebar-item__meta">
                  {BOT_STATUS_LABELS[bot.status]} · {bot.purpose || '未填写用途'}
                </span>
              </button>
            ))
          )}
        </aside>

        <main className="bots-main">
          {!selectedBot ? (
            <p className="bots-empty">选择一个 Bot 查看 Home 与配置。</p>
          ) : (
            <>
              <section className="bots-card bots-detail-head">
                <div>
                  <h2>{selectedBot.name}</h2>
                  <p>{selectedBot.purpose || '未填写用途'}</p>
                  <div className="bots-detail-meta">
                    <span>{BOT_STATUS_LABELS[selectedBot.status]}</span>
                    {selectedBot.agentId ? <span>Agent: {selectedBot.agentId}</span> : null}
                    {selectedBot.workspaceRoot ? <span>{selectedBot.workspaceRoot}</span> : null}
                  </div>
                </div>
              </section>

              <section className="bots-home" aria-label="Bot Home">
                {BOT_HOME_COLUMNS.map((column) => (
                  <HomeColumn
                    key={column.key}
                    title={column.title}
                    tone={column.tone}
                    items={home[column.key]}
                    onOpenSession={(sessionId) => void navigate(`/chat/${sessionId}`)}
                  />
                ))}
              </section>

              <section className="bots-config-grid">
                <div className="bots-card">
                  <h3>记忆（MEMORY.md）</h3>
                  <textarea
                    className="bots-textarea"
                    rows={8}
                    value={memoryDraft}
                    onChange={(event) => setMemoryDraft(event.target.value)}
                    placeholder="可查看 / 手工编辑 Bot 记忆；自动整理不在 MVP 范围内。"
                  />
                  <button
                    type="button"
                    className="bots-btn bots-btn--primary"
                    onClick={() => void saveMemory()}
                    disabled={savingMemory}
                  >
                    {savingMemory ? '保存中…' : '保存记忆'}
                  </button>
                </div>

                <div className="bots-card">
                  <h3>触发器</h3>
                  <ul className="bots-list">
                    {triggers.length === 0 ? (
                      <li className="bots-empty">尚未绑定触发器。</li>
                    ) : (
                      triggers.map((trigger) => (
                        <li key={trigger.id} className="bots-list-row">
                          <span>
                            <strong>{BOT_TRIGGER_TYPE_LABELS[trigger.type]}</strong>{' '}
                            {formatBotTriggerConfig(trigger.type, trigger.config)}
                            {!trigger.enabled ? '（已停用）' : ''}
                          </span>
                          <button
                            type="button"
                            className="bots-link-btn"
                            onClick={() => void removeTrigger(trigger.id)}
                          >
                            移除
                          </button>
                        </li>
                      ))
                    )}
                  </ul>
                  <div className="bots-inline-form">
                    <select
                      value={triggerType}
                      onChange={(event) =>
                        setTriggerType(event.target.value as 'channel' | 'schedule')
                      }
                    >
                      <option value="channel">渠道触发</option>
                      <option value="schedule">定时触发</option>
                    </select>
                    {triggerType === 'channel' ? (
                      <>
                        <input
                          placeholder="渠道 ID"
                          value={channelId}
                          onChange={(event) => setChannelId(event.target.value)}
                        />
                        <input
                          placeholder="Chat ID（可选，留空=全部会话）"
                          value={chatId}
                          onChange={(event) => setChatId(event.target.value)}
                        />
                        <label className="bots-checkbox">
                          <input
                            type="checkbox"
                            checked={requireMention}
                            onChange={(event) => setRequireMention(event.target.checked)}
                          />
                          需 @bot 触发
                        </label>
                      </>
                    ) : (
                      <>
                        <input
                          placeholder="本次任务 prompt"
                          value={schedulePrompt}
                          onChange={(event) => setSchedulePrompt(event.target.value)}
                        />
                        <select
                          value={scheduleKind}
                          onChange={(event) =>
                            setScheduleKind(event.target.value as 'every' | 'cron' | 'at')
                          }
                        >
                          <option value="every">固定间隔</option>
                          <option value="cron">Cron</option>
                          <option value="at">一次性</option>
                        </select>
                        {scheduleKind === 'every' ? (
                          <input
                            placeholder="间隔毫秒（≥1000）"
                            value={scheduleEvery}
                            onChange={(event) => setScheduleEvery(event.target.value)}
                          />
                        ) : scheduleKind === 'cron' ? (
                          <>
                            <input
                              placeholder="cron 表达式"
                              value={scheduleExpr}
                              onChange={(event) => setScheduleExpr(event.target.value)}
                            />
                            <input
                              placeholder="时区"
                              value={scheduleTz}
                              onChange={(event) => setScheduleTz(event.target.value)}
                            />
                          </>
                        ) : (
                          <input
                            type="datetime-local"
                            value={scheduleAt}
                            onChange={(event) => setScheduleAt(event.target.value)}
                          />
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      className="bots-btn"
                      onClick={() => void addTrigger()}
                      disabled={addingTrigger}
                    >
                      {addingTrigger ? '添加中…' : '添加触发器'}
                    </button>
                  </div>
                </div>

                <div className="bots-card">
                  <h3>Who can ask</h3>
                  <ul className="bots-list">
                    {whoCanAsk.length === 0 ? (
                      <li className="bots-empty">未配置规则（全部拒绝）。</li>
                    ) : (
                      whoCanAsk.map((rule) => (
                        <li key={rule.id} className="bots-list-row">
                          <span>
                            {BOT_WHO_CAN_ASK_LABELS[rule.subjectType]}
                            {rule.subjectId ? ` · ${rule.subjectId}` : ''}
                          </span>
                          <button
                            type="button"
                            className="bots-link-btn"
                            onClick={() => void removeRule(rule.id)}
                            disabled={savingRules}
                          >
                            移除
                          </button>
                        </li>
                      ))
                    )}
                  </ul>
                  <div className="bots-inline-form">
                    <select
                      value={ruleType}
                      onChange={(event) =>
                        setRuleType(event.target.value as BotWhoCanAskSubjectType)
                      }
                    >
                      {Object.entries(BOT_WHO_CAN_ASK_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                    {ruleType === 'user' || ruleType === 'role' || ruleType === 'team' ? (
                      <input
                        placeholder="subjectId"
                        value={ruleSubject}
                        onChange={(event) => setRuleSubject(event.target.value)}
                      />
                    ) : null}
                    <button
                      type="button"
                      className="bots-btn"
                      onClick={() => void addRule()}
                      disabled={savingRules}
                    >
                      添加规则
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
