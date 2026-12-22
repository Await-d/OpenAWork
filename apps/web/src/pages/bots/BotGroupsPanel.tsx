import { useEffect, useMemo, useRef, useState } from 'react';
import { confirmAction } from '@openAwork/shared-ui';
import {
  createRandomUuid,
  HttpError,
  type BotsClient,
  type BotGroupView,
  type SendBotGroupMessageResultView,
  type BotView,
} from '@openAwork/web-client';
import { BOT_STATUS_LABELS, toggleBotGroupSelection } from './bots-page-model.js';

interface BotGroupsPanelProps {
  token: string | null;
  client: BotsClient;
  bots: BotView[];
  onError: (message: string | null) => void;
  onOpenSession: (sessionId: string) => void;
  /** 页面实时刷新信号（递增时静默重拉群聊室列表）。 */
  refreshSignal?: number;
}

/** 群聊室：列表、创建（勾选成员）、成员增删与发送消息。 */
export function BotGroupsPanel({
  token,
  client,
  bots,
  onError,
  onOpenSession,
  refreshSignal,
}: BotGroupsPanelProps) {
  const [groups, setGroups] = useState<BotGroupView[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');
  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [memberToAdd, setMemberToAdd] = useState('');
  const [memberBusy, setMemberBusy] = useState(false);
  const [messageText, setMessageText] = useState('');
  const [sending, setSending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<SendBotGroupMessageResultView | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  /** 是否已经完成过一次加载：静默刷新时不闪「正在加载…」。 */
  const loadedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      loadedRef.current = false;
      setGroups([]);
      setLoading(false);
      return;
    }
    if (!loadedRef.current) {
      setLoading(true);
    }
    void client
      .listGroups(token)
      .then((list) => {
        if (cancelled) return;
        loadedRef.current = true;
        setGroups(list);
        setSelectedGroupId((previous) =>
          previous && list.some((group) => group.id === previous)
            ? previous
            : (list[0]?.id ?? null),
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          onError(cause instanceof Error ? cause.message : '读取群聊室列表失败。');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, onError, refreshSignal, reloadVersion, token]);

  const selectedGroup = useMemo(
    () => groups.find((group) => group.id === selectedGroupId) ?? null,
    [groups, selectedGroupId],
  );

  const availableBots = useMemo(() => {
    if (!selectedGroup) return [];
    const memberIds = new Set(selectedGroup.members.map((member) => member.botId));
    return bots.filter((bot) => !memberIds.has(bot.id));
  }, [bots, selectedGroup]);

  const selectGroup = (groupId: string) => {
    setSelectedGroupId(groupId);
    setMemberToAdd('');
    setLastResult(null);
    setNotice(null);
  };

  const createGroup = async () => {
    if (!token || creating) return;
    const name = groupName.trim();
    if (!name) {
      onError('请输入群聊室名称。');
      return;
    }
    if (selectedBotIds.length === 0) {
      onError('请至少选择一个 Bot 成员。');
      return;
    }
    setCreating(true);
    try {
      const group = await client.createGroup(token, { name, botIds: selectedBotIds });
      setGroups((previous) => [group, ...previous]);
      setSelectedGroupId(group.id);
      setGroupName('');
      setSelectedBotIds([]);
      setMemberToAdd('');
      setLastResult(null);
      setNotice('群聊室已创建。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '创建群聊室失败。');
    } finally {
      setCreating(false);
    }
  };

  const addMember = async () => {
    if (!token || !selectedGroup || !memberToAdd || memberBusy) return;
    setMemberBusy(true);
    try {
      const updated = await client.addGroupMember(token, selectedGroup.id, memberToAdd);
      setGroups((previous) => previous.map((group) => (group.id === updated.id ? updated : group)));
      const added = updated.members.find((member) => member.botId === memberToAdd);
      setMemberToAdd('');
      setNotice(`已添加成员：${added?.botName ?? memberToAdd}`);
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '添加群聊室成员失败。');
    } finally {
      setMemberBusy(false);
    }
  };

  const removeMember = async (botId: string) => {
    if (!token || !selectedGroup || memberBusy) return;
    setMemberBusy(true);
    try {
      const updated = await client.removeGroupMember(token, selectedGroup.id, botId);
      setGroups((previous) => previous.map((group) => (group.id === updated.id ? updated : group)));
      setNotice('已移除群聊室成员。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '移除群聊室成员失败。');
    } finally {
      setMemberBusy(false);
    }
  };

  const deleteGroup = async () => {
    if (!token || !selectedGroup || deleting) return;
    const confirmed = await confirmAction({
      title: '删除群聊室',
      description: `确定删除群聊室「${selectedGroup.name}」吗？`,
      tone: 'danger',
      confirmLabel: '删除',
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await client.removeGroup(token, selectedGroup.id);
      const remaining = groups.filter((group) => group.id !== selectedGroup.id);
      setGroups(remaining);
      setSelectedGroupId(remaining[0]?.id ?? null);
      setLastResult(null);
      setNotice('群聊室已删除。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '删除群聊室失败。');
    } finally {
      setDeleting(false);
    }
  };

  const sendMessage = async () => {
    if (!token || !selectedGroup || sending) return;
    const text = messageText.trim();
    if (!text) {
      onError('请输入消息内容。');
      return;
    }
    setSending(true);
    setLastResult(null);
    try {
      const result = await client.sendGroupMessage(token, selectedGroup.id, {
        messageId: createRandomUuid(),
        expectedRevision: selectedGroup.revision,
        text,
      });
      setMessageText('');
      setLastResult(result);
      setGroups((previous) =>
        previous.map((group) =>
          group.id === result.groupId ? { ...group, revision: result.revision } : group,
        ),
      );
      setNotice('消息已发送。');
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '发送群聊消息失败。');
      if (cause instanceof HttpError && cause.status === 409) {
        try {
          const list = await client.listGroups(token);
          setGroups(list);
        } catch {
          // 刷新失败时保留原列表，错误条已提示用户重试。
        }
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="bots-card" aria-label="Bot 群聊室">
      <div className="bots-card-head">
        <h3>群聊室</h3>
        <div className="bots-btn-row">
          <span className="bots-empty">{groups.length} 个</span>
          <button
            type="button"
            className="bots-link-btn"
            onClick={() => setReloadVersion((value) => value + 1)}
            disabled={loading}
          >
            刷新
          </button>
        </div>
      </div>
      {notice ? <p className="bots-notice">{notice}</p> : null}

      <div className="bots-groups-layout">
        <div className="bots-groups-side">
          {loading ? (
            <p className="bots-empty">正在加载…</p>
          ) : groups.length === 0 ? (
            <p className="bots-empty">还没有群聊室，在下方创建。</p>
          ) : (
            <div className="bots-group-list">
              {groups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  className="bots-group-item"
                  data-active={group.id === selectedGroupId}
                  onClick={() => selectGroup(group.id)}
                >
                  <span className="bots-group-item__name">{group.name}</span>
                  <span className="bots-group-item__meta">
                    {group.members.length} 个成员 · rev {group.revision}
                  </span>
                </button>
              ))}
            </div>
          )}

          <div className="bots-inline-form">
            <input
              placeholder="群聊室名称"
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
            />
            {bots.length === 0 ? (
              <p className="bots-empty">请先创建 Bot 再组建群聊室。</p>
            ) : (
              <div className="bots-checkbox-grid">
                {bots.map((bot) => (
                  <label key={bot.id} className="bots-checkbox">
                    <input
                      type="checkbox"
                      checked={selectedBotIds.includes(bot.id)}
                      onChange={() =>
                        setSelectedBotIds((previous) => toggleBotGroupSelection(previous, bot.id))
                      }
                    />
                    {bot.name}（{BOT_STATUS_LABELS[bot.status]}）
                  </label>
                ))}
              </div>
            )}
            <button
              type="button"
              className="bots-btn"
              onClick={() => void createGroup()}
              disabled={creating}
            >
              {creating ? '创建中…' : '创建群聊室'}
            </button>
          </div>
        </div>

        <div className="bots-groups-detail">
          {!selectedGroup ? (
            <p className="bots-empty">选择一个群聊室查看成员与发送消息。</p>
          ) : (
            <>
              <div className="bots-group-head">
                <div>
                  <h4>{selectedGroup.name}</h4>
                  <span className="bots-empty">
                    版本 {selectedGroup.revision} · {selectedGroup.members.length} 个成员
                  </span>
                </div>
                <div className="bots-btn-row">
                  <button
                    type="button"
                    className="bots-btn"
                    onClick={() => onOpenSession(selectedGroup.sessionId)}
                  >
                    打开群聊
                  </button>
                  <button
                    type="button"
                    className="bots-btn"
                    onClick={() => void deleteGroup()}
                    disabled={deleting}
                  >
                    {deleting ? '删除中…' : '删除'}
                  </button>
                </div>
              </div>

              <h4>成员</h4>
              <ul className="bots-list">
                {selectedGroup.members.map((member) => (
                  <li key={member.botId} className="bots-list-row">
                    <span>
                      <strong>{member.botName}</strong> · {BOT_STATUS_LABELS[member.botStatus]}
                    </span>
                    <button
                      type="button"
                      className="bots-link-btn"
                      onClick={() => void removeMember(member.botId)}
                      disabled={memberBusy || selectedGroup.members.length <= 1}
                      title={
                        selectedGroup.members.length <= 1
                          ? '群聊室至少保留 1 个 Bot 成员'
                          : undefined
                      }
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
              <div className="bots-inline-form">
                <select
                  value={memberToAdd}
                  aria-label="选择要添加的 Bot"
                  onChange={(event) => setMemberToAdd(event.target.value)}
                >
                  <option value="">选择要添加的 Bot</option>
                  {availableBots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}（{BOT_STATUS_LABELS[bot.status]}）
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="bots-btn"
                  onClick={() => void addMember()}
                  disabled={memberBusy || !memberToAdd}
                >
                  {memberBusy ? '处理中…' : '添加成员'}
                </button>
              </div>

              <h4>发送消息</h4>
              <div className="bots-inline-form">
                <textarea
                  rows={2}
                  placeholder="输入消息，可用 @all 或 @Bot名称 指定受众"
                  value={messageText}
                  onChange={(event) => setMessageText(event.target.value)}
                />
                <button
                  type="button"
                  className="bots-btn bots-btn--primary"
                  onClick={() => void sendMessage()}
                  disabled={sending}
                >
                  {sending ? '发送中…' : '发送'}
                </button>
              </div>

              {lastResult ? (
                <div className="bots-group-replies">
                  <h4>本次回复</h4>
                  {lastResult.replies.length === 0 ? (
                    <p className="bots-empty">没有 Bot 回复。</p>
                  ) : (
                    <ul className="bots-list">
                      {lastResult.replies.map((reply) => (
                        <li key={reply.botId} className="bots-list-row bots-request-row">
                          <strong>{reply.botName}</strong>
                          {reply.error ? (
                            <p className="bots-request-answer">失败：{reply.error}</p>
                          ) : (
                            <p className="bots-request-body">{reply.text || '（空回复）'}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
