import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  createBotsClient,
  type BotHomeItemView,
  type BotHomeView,
  type BotTriggerView,
  type BotView,
  type BotWhoCanAskRuleView,
  type BotWhoCanAskSubjectType,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  BOT_HOME_COLUMNS,
  BOT_STATUS_LABELS,
  BOT_WHO_CAN_ASK_LABELS,
  botHomeItemBadge,
  buildBotChatRoute,
  canStartBotChat,
  formatBotChatErrorMessage,
} from './bots-page-model.js';
import { BotGroupsPanel } from './BotGroupsPanel.js';
import { BotMemoryPanel } from './BotMemoryPanel.js';
import { BotRequestsPanel } from './BotRequestsPanel.js';
import { BotTriggerPanel } from './BotTriggerPanel.js';
import { useBotsLiveRefresh } from './use-bots-live-refresh.js';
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
  onAssign,
  assigningKey,
  canAssign,
}: {
  title: string;
  tone: string;
  items: BotHomeItemView[];
  onOpenSession: (sessionId: string) => void;
  onAssign: (item: BotHomeItemView) => void;
  assigningKey: string | null;
  canAssign: boolean;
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
              <div className="bots-btn-row">
                {item.sessionId ? (
                  <button
                    type="button"
                    className="bots-link-btn"
                    onClick={() => onOpenSession(item.sessionId ?? '')}
                  >
                    打开会话
                  </button>
                ) : null}
                {item.kind !== 'session' && canAssign ? (
                  <button
                    type="button"
                    className="bots-link-btn"
                    onClick={() => onAssign(item)}
                    disabled={assigningKey === `${item.kind}:${item.id}`}
                  >
                    {assigningKey === `${item.kind}:${item.id}` ? '分配中…' : '交给此 Bot 处理'}
                  </button>
                ) : null}
              </div>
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
  const [startingChat, setStartingChat] = useState(false);
  const [assigningKey, setAssigningKey] = useState<string | null>(null);

  const [newBotName, setNewBotName] = useState('');
  const [newBotPurpose, setNewBotPurpose] = useState('');
  const [newBotAgentId, setNewBotAgentId] = useState('');
  const [newBotWorkspace, setNewBotWorkspace] = useState('');
  const [creating, setCreating] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  /** 实时刷新信号：递增后触发 Home / 请求 / 群聊 / 自治面板静默重拉。 */
  const [liveVersion, setLiveVersion] = useState(0);
  /** 已载入过记忆草稿的 Bot：避免实时刷新把用户正在编辑的草稿冲掉。 */
  const memoryBotIdRef = useRef<string | null>(null);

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

  const bumpLiveVersion = useCallback(() => {
    setLiveVersion((value) => value + 1);
  }, []);

  // 后台 Bot 活动（触发器 / 请求唤醒 / 整理 / 巡检 / 群聊回复）落库后自动刷新页面数据。
  useBotsLiveRefresh(Boolean(token), bumpLiveVersion);

  useEffect(() => {
    if (!selectedBotId || !token) {
      memoryBotIdRef.current = null;
      setHome(EMPTY_HOME);
      setTriggers([]);
      setWhoCanAsk([]);
      setMemoryDraft('');
      return;
    }
    const controller = new AbortController();
    // 切换 Bot 才覆盖记忆草稿；实时刷新 / 轮询只更新 Home / 触发器 / 规则，
    // 不碰用户正在编辑的 memoryDraft。
    const botChanged = memoryBotIdRef.current !== selectedBotId;
    void client
      .getHome(token, selectedBotId, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setHome(data.home);
        setTriggers(data.triggers);
        setWhoCanAsk(data.whoCanAsk);
        if (botChanged) {
          setMemoryDraft(data.bot.memory);
          memoryBotIdRef.current = selectedBotId;
          // 只在首次加载 / 切换 Bot 成功时清错；实时刷新成功不清掉其它操作留下的错误提示。
          setError(null);
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // 实时刷新失败不弹错（保留上一次数据）；只有切换 Bot 的首次加载才报错。
        if (botChanged) {
          setError(cause instanceof Error ? cause.message : '读取 Bot Home 失败。');
        }
      });
    return () => controller.abort();
  }, [client, liveVersion, selectedBotId, token]);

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

  const handleMemoryRestored = useCallback(
    (memory: string) => {
      setMemoryDraft(memory);
      setBots((previous) =>
        previous.map((bot) => (bot.id === selectedBotId ? { ...bot, memory } : bot)),
      );
    },
    [selectedBotId],
  );

  const startChat = useCallback(async () => {
    if (!token || !selectedBotId || startingChat) return;
    const bot = bots.find((item) => item.id === selectedBotId);
    if (!bot) return;
    if (!canStartBotChat(bot)) {
      setError('Bot 当前不可用，仅启用状态可以发起对话。');
      return;
    }
    const botId = bot.id;
    setStartingChat(true);
    try {
      const { sessionId } = await client.startChat(token, botId);
      setError(null);
      void navigate(buildBotChatRoute(sessionId));
    } catch (cause) {
      setError(formatBotChatErrorMessage(cause));
    } finally {
      setStartingChat(false);
    }
  }, [bots, client, navigate, selectedBotId, startingChat, token]);

  const assignHomeItem = useCallback(
    async (item: BotHomeItemView) => {
      if (!token || !selectedBotId || assigningKey) return;
      if (item.kind === 'session') return;
      const key = `${item.kind}:${item.id}`;
      setAssigningKey(key);
      try {
        const { sessionId } = await client.assignToBot(token, selectedBotId, {
          kind: item.kind,
          id: item.id,
        });
        setError(null);
        void navigate(buildBotChatRoute(sessionId));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '分配给 Bot 失败。');
      } finally {
        setAssigningKey(null);
      }
    },
    [assigningKey, client, navigate, selectedBotId, token],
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
                <div className="bots-detail-head__row">
                  <div>
                    <h2>{selectedBot.name}</h2>
                    <p>{selectedBot.purpose || '未填写用途'}</p>
                    <div className="bots-detail-meta">
                      <span>{BOT_STATUS_LABELS[selectedBot.status]}</span>
                      {selectedBot.agentId ? <span>Agent: {selectedBot.agentId}</span> : null}
                      {selectedBot.workspaceRoot ? <span>{selectedBot.workspaceRoot}</span> : null}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="bots-btn bots-btn--primary"
                    onClick={() => void startChat()}
                    disabled={startingChat || !canStartBotChat(selectedBot)}
                    title={
                      canStartBotChat(selectedBot) ? undefined : '仅启用状态的 Bot 可以发起对话'
                    }
                  >
                    {startingChat ? '发起中…' : '和 Bot 对话'}
                  </button>
                </div>
              </section>

              <section className="bots-home" aria-label="Bot Home">
                {BOT_HOME_COLUMNS.map((column) => (
                  <HomeColumn
                    key={column.key}
                    title={column.title}
                    tone={column.tone}
                    items={home[column.key]}
                    onOpenSession={(sessionId) => void navigate(buildBotChatRoute(sessionId))}
                    onAssign={(item) => void assignHomeItem(item)}
                    assigningKey={assigningKey}
                    canAssign={canStartBotChat(selectedBot)}
                  />
                ))}
              </section>

              <section className="bots-config-grid">
                <BotMemoryPanel
                  token={token}
                  client={client}
                  bot={selectedBot}
                  memoryDraft={memoryDraft}
                  onMemoryDraftChange={setMemoryDraft}
                  savingMemory={savingMemory}
                  onSaveMemory={() => void saveMemory()}
                  onMemoryRestored={handleMemoryRestored}
                  onError={setError}
                  refreshSignal={liveVersion}
                  onOpenSession={(sessionId) => void navigate(buildBotChatRoute(sessionId))}
                />

                <BotTriggerPanel
                  token={token}
                  client={client}
                  botId={selectedBot.id}
                  triggers={triggers}
                  onTriggersChange={setTriggers}
                  onError={setError}
                />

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

              <BotRequestsPanel
                token={token}
                client={client}
                botId={selectedBot.id}
                bots={bots}
                onError={setError}
                refreshSignal={liveVersion}
              />

              <BotGroupsPanel
                token={token}
                client={client}
                bots={bots}
                onError={setError}
                onOpenSession={(sessionId) => void navigate(buildBotChatRoute(sessionId))}
                refreshSignal={liveVersion}
              />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
