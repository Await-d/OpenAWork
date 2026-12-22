import { useEffect, useRef, useState } from 'react';
import { confirmAction } from '@openAwork/shared-ui';
import type {
  BotsClient,
  BotAutonomySettingsView,
  BotMemoryRevisionView,
  BotView,
} from '@openAwork/web-client';
import { canStartBotChat } from './bots-page-model.js';

interface BotMemoryPanelProps {
  token: string | null;
  client: BotsClient;
  bot: BotView;
  memoryDraft: string;
  onMemoryDraftChange: (value: string) => void;
  savingMemory: boolean;
  onSaveMemory: () => void;
  onMemoryRestored: (memory: string) => void;
  onError: (message: string | null) => void;
  /** 页面实时刷新信号：静默重拉自治配置（上次运行时间）与记忆历史。 */
  refreshSignal?: number;
  /** 打开后台会话（查看流式输出）：整理 / 巡检触发后返回的 sessionId。 */
  onOpenSession?: (sessionId: string) => void;
}

/** 记忆卡片：手工编辑、自动整理（upkeep）、Look around 与历史版本恢复。 */
export function BotMemoryPanel({
  token,
  client,
  bot,
  memoryDraft,
  onMemoryDraftChange,
  savingMemory,
  onSaveMemory,
  onMemoryRestored,
  onError,
  refreshSignal,
  onOpenSession,
}: BotMemoryPanelProps) {
  const [revisions, setRevisions] = useState<BotMemoryRevisionView[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [revisionsVersion, setRevisionsVersion] = useState(0);
  const [busyAction, setBusyAction] = useState<'upkeep' | 'lookAround' | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [autonomy, setAutonomy] = useState<BotAutonomySettingsView | null>(null);
  const [loadingAutonomy, setLoadingAutonomy] = useState(false);
  const [savingAutonomy, setSavingAutonomy] = useState(false);
  const [upkeepEnabled, setUpkeepEnabled] = useState(false);
  const [upkeepMinutes, setUpkeepMinutes] = useState('1440');
  const [lookAroundEnabled, setLookAroundEnabled] = useState(false);
  const [lookAroundMinutes, setLookAroundMinutes] = useState('240');
  /** 最近一次手动触发的后台会话（整理 / 巡检），供「查看实时输出」跳转。 */
  const [triggeredSessionId, setTriggeredSessionId] = useState<string | null>(null);
  /** 已处理过的 refreshSignal：首帧不重复拉取（首屏加载由上面的 effect 负责）。 */
  const lastRefreshSignalRef = useRef<number | undefined>(refreshSignal);

  useEffect(() => {
    setTriggeredSessionId(null);
  }, [bot.id]);

  useEffect(() => {
    let cancelled = false;
    setAutonomy(null);
    if (!token) {
      setLoadingAutonomy(false);
      return;
    }
    setLoadingAutonomy(true);
    void client
      .getAutonomy(token, bot.id)
      .then((settings) => {
        if (cancelled) return;
        setAutonomy(settings);
        setUpkeepEnabled(settings.memoryUpkeepEnabled);
        setUpkeepMinutes(String(Math.max(1, Math.round(settings.memoryUpkeepIntervalMs / 60_000))));
        setLookAroundEnabled(settings.lookAroundEnabled);
        setLookAroundMinutes(
          String(Math.max(1, Math.round(settings.lookAroundIntervalMs / 60_000))),
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          onError(cause instanceof Error ? cause.message : '读取自治配置失败。');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingAutonomy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bot.id, client, onError, token]);

  useEffect(() => {
    let cancelled = false;
    setRevisions([]);
    setNotice(null);
    if (!token) {
      setLoadingRevisions(false);
      return;
    }
    setLoadingRevisions(true);
    void client
      .listMemoryRevisions(token, bot.id, 20)
      .then((list) => {
        if (!cancelled) setRevisions(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          onError(cause instanceof Error ? cause.message : '读取记忆历史失败。');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingRevisions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bot.id, client, onError, revisionsVersion, token]);

  // 实时刷新信号：静默更新「上次整理 / 上次巡检」与历史版本，不动表单字段。
  useEffect(() => {
    if (refreshSignal === undefined || lastRefreshSignalRef.current === refreshSignal) {
      return undefined;
    }
    lastRefreshSignalRef.current = refreshSignal;
    if (!token) {
      return undefined;
    }
    let cancelled = false;
    void client
      .getAutonomy(token, bot.id)
      .then((settings) => {
        if (!cancelled) setAutonomy(settings);
      })
      .catch(() => undefined);
    void client
      .listMemoryRevisions(token, bot.id, 20)
      .then((list) => {
        if (!cancelled) setRevisions(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bot.id, client, refreshSignal, token]);

  const refreshAutonomy = async () => {
    if (!token) return;
    try {
      const settings = await client.getAutonomy(token, bot.id);
      setAutonomy(settings);
    } catch {
      // 刷新失败不阻断主流程（下次实时刷新会再对账）。
    }
  };

  const runUpkeep = async () => {
    if (!token || busyAction) return;
    setBusyAction('upkeep');
    setNotice(null);
    try {
      const result = await client.triggerMemoryUpkeep(token, bot.id);
      setTriggeredSessionId(result.sessionId);
      setNotice(
        '已启动记忆整理（后台运行），可点「查看实时输出」看流式进度，完成后可在下方历史版本查看。',
      );
      onError(null);
      void refreshAutonomy();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '触发记忆整理失败。');
    } finally {
      setBusyAction(null);
    }
  };

  const runLookAround = async () => {
    if (!token || busyAction) return;
    setBusyAction('lookAround');
    setNotice(null);
    try {
      const result = await client.triggerLookAround(token, bot.id);
      setTriggeredSessionId(result.sessionId);
      setNotice(
        '已启动 Look around（只读巡检），可点「查看实时输出」看流式进度，建议会写入通知中心。',
      );
      onError(null);
      void refreshAutonomy();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '触发 Look around 失败。');
    } finally {
      setBusyAction(null);
    }
  };

  const saveAutonomy = async () => {
    if (!token || savingAutonomy) return;
    const upkeepMin = Number(upkeepMinutes);
    const lookMin = Number(lookAroundMinutes);
    if (!Number.isFinite(upkeepMin) || upkeepMin < 1 || upkeepMin > 43_200) {
      onError('记忆整理间隔必须在 1–43200 分钟之间。');
      return;
    }
    if (!Number.isFinite(lookMin) || lookMin < 1 || lookMin > 43_200) {
      onError('巡检间隔必须在 1–43200 分钟之间。');
      return;
    }
    setSavingAutonomy(true);
    setNotice(null);
    try {
      const next = await client.updateAutonomy(token, bot.id, {
        memoryUpkeepEnabled: upkeepEnabled,
        memoryUpkeepIntervalMs: Math.round(upkeepMin * 60_000),
        lookAroundEnabled,
        lookAroundIntervalMs: Math.round(lookMin * 60_000),
      });
      setAutonomy(next);
      setNotice('已保存自治配置。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '保存自治配置失败。');
    } finally {
      setSavingAutonomy(false);
    }
  };

  const restoreRevision = async (revision: BotMemoryRevisionView) => {
    if (!token || restoringId) return;
    const label = revision.reason.trim() || '历史版本';
    const confirmed = await confirmAction({
      title: '恢复记忆历史版本',
      description: `确定将记忆恢复到「${label}」吗？当前记忆将被覆盖。`,
      tone: 'danger',
      confirmLabel: '恢复',
    });
    if (!confirmed) return;
    setRestoringId(revision.id);
    try {
      const result = await client.restoreMemoryRevision(token, bot.id, revision.id);
      onMemoryRestored(result.memory);
      setRevisionsVersion((value) => value + 1);
      setNotice('已恢复记忆历史版本。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '恢复记忆失败。');
    } finally {
      setRestoringId(null);
    }
  };

  const active = canStartBotChat(bot);

  return (
    <div className="bots-card">
      <h3>记忆（MEMORY.md）</h3>
      <textarea
        className="bots-textarea"
        rows={8}
        value={memoryDraft}
        onChange={(event) => onMemoryDraftChange(event.target.value)}
        placeholder="可手工编辑 Bot 记忆；也可触发自动整理并查看历史版本。"
      />
      <div className="bots-btn-row">
        <button
          type="button"
          className="bots-btn bots-btn--primary"
          onClick={onSaveMemory}
          disabled={savingMemory}
        >
          {savingMemory ? '保存中…' : '保存记忆'}
        </button>
        <button
          type="button"
          className="bots-btn"
          onClick={() => void runUpkeep()}
          disabled={busyAction !== null || !active}
          title={active ? undefined : '仅启用状态的 Bot 可以整理记忆'}
        >
          {busyAction === 'upkeep' ? '整理中…' : '整理记忆'}
        </button>
        <button
          type="button"
          className="bots-btn"
          onClick={() => void runLookAround()}
          disabled={busyAction !== null || !active}
          title={active ? undefined : '仅启用状态的 Bot 可以巡检'}
        >
          {busyAction === 'lookAround' ? '巡检中…' : 'Look around'}
        </button>
      </div>
      {notice ? <p className="bots-notice">{notice}</p> : null}
      {triggeredSessionId && onOpenSession ? (
        <div className="bots-btn-row">
          <button
            type="button"
            className="bots-link-btn"
            onClick={() => onOpenSession(triggeredSessionId)}
          >
            查看实时输出
          </button>
        </div>
      ) : null}

      <h4>自治配置（自动运行）</h4>
      {loadingAutonomy ? (
        <p className="bots-empty">正在加载自治配置…</p>
      ) : (
        <>
          <div className="bots-btn-row">
            <label className="bots-checkbox">
              <input
                type="checkbox"
                checked={upkeepEnabled}
                onChange={(event) => setUpkeepEnabled(event.target.checked)}
              />
              定时整理记忆
            </label>
            <input
              type="number"
              min={1}
              max={43200}
              value={upkeepMinutes}
              onChange={(event) => setUpkeepMinutes(event.target.value)}
              aria-label="记忆整理间隔（分钟）"
            />
            <span>分钟</span>
          </div>
          <div className="bots-btn-row">
            <label className="bots-checkbox">
              <input
                type="checkbox"
                checked={lookAroundEnabled}
                onChange={(event) => setLookAroundEnabled(event.target.checked)}
              />
              定时 Look around
            </label>
            <input
              type="number"
              min={1}
              max={43200}
              value={lookAroundMinutes}
              onChange={(event) => setLookAroundMinutes(event.target.value)}
              aria-label="巡检间隔（分钟）"
            />
            <span>分钟</span>
          </div>
          <p className="bots-empty">
            上次整理：{autonomy?.lastMemoryUpkeepAt ?? '从未'} · 上次巡检：
            {autonomy?.lastLookAroundAt ?? '从未'}
          </p>
          <div className="bots-btn-row">
            <button
              type="button"
              className="bots-btn"
              onClick={() => void saveAutonomy()}
              disabled={savingAutonomy}
            >
              {savingAutonomy ? '保存中…' : '保存自治配置'}
            </button>
          </div>
        </>
      )}

      <div className="bots-btn-row">
        <h4>记忆历史</h4>
        <button
          type="button"
          className="bots-link-btn"
          onClick={() => setRevisionsVersion((value) => value + 1)}
          disabled={loadingRevisions}
        >
          刷新历史
        </button>
      </div>
      {loadingRevisions ? (
        <p className="bots-empty">正在加载…</p>
      ) : revisions.length === 0 ? (
        <p className="bots-empty">暂无历史版本。</p>
      ) : (
        <ul className="bots-list bots-revision-list">
          {revisions.map((revision) => (
            <li key={revision.id} className="bots-list-row bots-revision-row">
              <div className="bots-revision-row__meta">
                <strong>{revision.reason.trim() || '记忆快照'}</strong>
                <span>{revision.createdAt}</span>
              </div>
              <p className="bots-revision-row__memory">
                {revision.memory.trim().slice(0, 160) || '（空）'}
              </p>
              <button
                type="button"
                className="bots-link-btn"
                onClick={() => void restoreRevision(revision)}
                disabled={restoringId !== null}
              >
                {restoringId === revision.id ? '恢复中…' : '恢复'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
