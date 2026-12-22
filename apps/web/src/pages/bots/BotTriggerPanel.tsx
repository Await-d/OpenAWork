import { useState } from 'react';
import type { BotsClient, BotTriggerType, BotTriggerView } from '@openAwork/web-client';
import {
  BOT_TRIGGER_TYPE_LABELS,
  buildBotTriggerCreateInput,
  formatBotTriggerConfig,
  type BotTriggerFormState,
} from './bots-page-model.js';

interface BotTriggerPanelProps {
  token: string | null;
  client: BotsClient;
  botId: string;
  triggers: BotTriggerView[];
  onTriggersChange: (triggers: BotTriggerView[]) => void;
  onError: (message: string | null) => void;
}

const INITIAL_TRIGGER_FORM: BotTriggerFormState = {
  type: 'channel',
  channelId: '',
  chatId: '',
  requireMention: true,
  schedulePrompt: '',
  scheduleKind: 'every',
  scheduleEvery: '3600000',
  scheduleExpr: '0 9 * * *',
  scheduleTz: 'Asia/Shanghai',
  scheduleAt: '',
  githubRepo: '',
  githubEvents: 'push, pull_request.opened',
  githubPromptTemplate: '',
  webhookSecret: '',
  webhookPromptTemplate: '',
};

const TRIGGER_TYPE_OPTIONS: Array<{ value: BotTriggerType; label: string }> = [
  { value: 'channel', label: '渠道触发' },
  { value: 'schedule', label: '定时触发' },
  { value: 'github', label: 'GitHub 触发' },
  { value: 'webhook', label: 'Webhook 触发' },
];

/** 触发器卡片：列表 / 移除 + channel / schedule / github / webhook 表单。 */
export function BotTriggerPanel({
  token,
  client,
  botId,
  triggers,
  onTriggersChange,
  onError,
}: BotTriggerPanelProps) {
  const [form, setForm] = useState<BotTriggerFormState>(INITIAL_TRIGGER_FORM);
  const [adding, setAdding] = useState(false);

  const updateForm = (patch: Partial<BotTriggerFormState>) => {
    setForm((previous) => ({ ...previous, ...patch }));
  };

  const addTrigger = async () => {
    if (!token || adding) return;
    setAdding(true);
    try {
      const input = buildBotTriggerCreateInput(form);
      await client.createTrigger(token, botId, input);
      const next = await client.listTriggers(token, botId);
      onTriggersChange(next);
      setForm((previous) => ({
        ...previous,
        channelId: '',
        chatId: '',
        schedulePrompt: '',
        githubPromptTemplate: '',
        webhookSecret: '',
        webhookPromptTemplate: '',
      }));
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '创建触发器失败。');
    } finally {
      setAdding(false);
    }
  };

  const removeTrigger = async (triggerId: string) => {
    if (!token) return;
    try {
      await client.deleteTrigger(token, botId, triggerId);
      onTriggersChange(triggers.filter((trigger) => trigger.id !== triggerId));
      onError(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '删除触发器失败。');
    }
  };

  return (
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
                {trigger.type === 'webhook' ? (
                  <code className="bots-trigger-endpoint">
                    POST /webhooks/bot/{botId}/{trigger.id}
                  </code>
                ) : null}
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
          value={form.type}
          onChange={(event) => updateForm({ type: event.target.value as BotTriggerType })}
        >
          {TRIGGER_TYPE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {form.type === 'channel' ? (
          <>
            <input
              placeholder="渠道 ID"
              value={form.channelId}
              onChange={(event) => updateForm({ channelId: event.target.value })}
            />
            <input
              placeholder="Chat ID（可选，留空=全部会话）"
              value={form.chatId}
              onChange={(event) => updateForm({ chatId: event.target.value })}
            />
            <label className="bots-checkbox">
              <input
                type="checkbox"
                checked={form.requireMention}
                onChange={(event) => updateForm({ requireMention: event.target.checked })}
              />
              需 @bot 触发
            </label>
          </>
        ) : form.type === 'schedule' ? (
          <>
            <input
              placeholder="本次任务 prompt"
              value={form.schedulePrompt}
              onChange={(event) => updateForm({ schedulePrompt: event.target.value })}
            />
            <select
              value={form.scheduleKind}
              onChange={(event) =>
                updateForm({
                  scheduleKind: event.target.value as BotTriggerFormState['scheduleKind'],
                })
              }
            >
              <option value="every">固定间隔</option>
              <option value="cron">Cron</option>
              <option value="at">一次性</option>
            </select>
            {form.scheduleKind === 'every' ? (
              <input
                placeholder="间隔毫秒（≥1000）"
                value={form.scheduleEvery}
                onChange={(event) => updateForm({ scheduleEvery: event.target.value })}
              />
            ) : form.scheduleKind === 'cron' ? (
              <>
                <input
                  placeholder="cron 表达式"
                  value={form.scheduleExpr}
                  onChange={(event) => updateForm({ scheduleExpr: event.target.value })}
                />
                <input
                  placeholder="时区"
                  value={form.scheduleTz}
                  onChange={(event) => updateForm({ scheduleTz: event.target.value })}
                />
              </>
            ) : (
              <input
                type="datetime-local"
                value={form.scheduleAt}
                onChange={(event) => updateForm({ scheduleAt: event.target.value })}
              />
            )}
          </>
        ) : form.type === 'github' ? (
          <>
            <input
              placeholder="仓库（owner/repo）"
              value={form.githubRepo}
              onChange={(event) => updateForm({ githubRepo: event.target.value })}
            />
            <input
              placeholder="事件（逗号分隔：pull_request / pull_request.opened / pull_request.* / *）"
              value={form.githubEvents}
              onChange={(event) => updateForm({ githubEvents: event.target.value })}
            />
            <input
              placeholder="Prompt 模板（可选，支持 {{repo}} / {{event}} / {{payload}}）"
              value={form.githubPromptTemplate}
              onChange={(event) => updateForm({ githubPromptTemplate: event.target.value })}
            />
          </>
        ) : (
          <>
            <input
              placeholder="Webhook 密钥（HMAC / Bearer 校验）"
              value={form.webhookSecret}
              onChange={(event) => updateForm({ webhookSecret: event.target.value })}
            />
            <input
              placeholder="Prompt 模板（可选，支持 {{payload}} / {{delivery}}）"
              value={form.webhookPromptTemplate}
              onChange={(event) => updateForm({ webhookPromptTemplate: event.target.value })}
            />
          </>
        )}
        <button
          type="button"
          className="bots-btn"
          onClick={() => void addTrigger()}
          disabled={adding}
        >
          {adding ? '添加中…' : '添加触发器'}
        </button>
      </div>
      {form.type === 'webhook' ? (
        <p className="bots-empty">
          回调地址：POST /webhooks/bot/{botId}/&lt;触发器
          ID&gt;（创建后显示在列表中），使用上方密钥做 HMAC-SHA256 或 Bearer 鉴权。
        </p>
      ) : null}
    </div>
  );
}
