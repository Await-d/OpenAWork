import { useState } from 'react';
import { confirmAction } from '@openAwork/shared-ui';
import type {
  SessionAutoDeletePreviewInput,
  SessionAutoDeleteSettings,
  SessionAutoDeleteSnapshot,
  SessionAutoDeleteSweepOutcome,
} from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useSessionAutoDelete } from '../../../hooks/use-session-auto-delete.js';
import { SessionAutoDeleteActions } from './session-auto-delete-actions.js';
import { SessionAutoDeleteForm } from './session-auto-delete-form.js';
import { SessionAutoDeleteResult } from './session-auto-delete-result.js';
import './session-auto-delete-section.css';

function describeStatus(snapshot: SessionAutoDeleteSnapshot): {
  tone: 'active' | 'idle' | 'blocked';
  label: string;
  detail: string;
} {
  if (snapshot.hardDisabled) {
    return {
      tone: 'blocked',
      label: '已被部署禁用',
      detail:
        '本机通过环境变量 OPENAWORK_DISABLE_SESSION_AUTO_DELETE 关闭了自动清理，页面上的设置不会生效。需要启用请让运维移除该变量。',
    };
  }
  if (snapshot.active) {
    return {
      tone: 'active',
      label: '已启用',
      detail:
        snapshot.source === 'env'
          ? '当前配置来自环境变量。在本页保存一次后，以本页保存的值为准。'
          : '当前配置来自本页保存的值，保存后立即生效，无需重启网关。',
    };
  }
  return {
    tone: 'idle',
    label: '未启用',
    detail:
      snapshot.source === 'db'
        ? '已保存的配置处于关闭状态，不会执行任何清理。'
        : '还没有任何配置，不会执行任何清理。可以先预览会删多少，再决定是否启用。',
  };
}

function SessionAutoDeleteStatusLine({ snapshot }: { snapshot: SessionAutoDeleteSnapshot }) {
  const status = describeStatus(snapshot);
  return (
    <div className={`session-auto-delete__status session-auto-delete__status--${status.tone}`}>
      <div className="session-auto-delete__status-head">
        <span className="session-auto-delete__dot" aria-hidden="true" />
        <strong>{status.label}</strong>
        {snapshot.active && snapshot.settings.dryRun ? (
          <span className="session-auto-delete__badge">观察模式</span>
        ) : null}
      </div>
      <p className="session-auto-delete__hint">{status.detail}</p>
    </div>
  );
}

interface BodyProps {
  snapshot: SessionAutoDeleteSnapshot;
  save: (settings: SessionAutoDeleteSettings) => Promise<SessionAutoDeleteSnapshot>;
  preview: (input: SessionAutoDeletePreviewInput) => Promise<SessionAutoDeleteSweepOutcome>;
  run: () => Promise<SessionAutoDeleteSweepOutcome>;
}

function SessionAutoDeleteBody({ snapshot, save, preview, run }: BodyProps) {
  const [draft, setDraft] = useState<SessionAutoDeleteSettings>(snapshot.settings);
  const [busy, setBusy] = useState<'save' | 'preview' | 'run' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [outcome, setOutcome] = useState<SessionAutoDeleteSweepOutcome | null>(null);

  const handleSave = async () => {
    setBusy('save');
    setNotice(null);
    try {
      await save(draft);
      // 保存成功后快照变化会让本组件重挂载（外层 key），draft 随之对齐到已保存值。
      setNotice({ tone: 'ok', text: '配置已保存并生效。' });
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? `保存失败：${error.message}` : '保存失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  const handlePreview = async () => {
    setBusy('preview');
    setNotice(null);
    try {
      setOutcome(
        await preview({
          idleDays: draft.idleDays,
          maxRootsPerSweep: draft.maxRootsPerSweep,
          maxSessionsPerSweep: draft.maxSessionsPerSweep,
          maxScannedRootsPerSweep: draft.maxScannedRootsPerSweep,
          batchSize: draft.batchSize,
        }),
      );
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? `预览失败：${error.message}` : '预览失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleRun = async () => {
    // 破坏性操作，二次确认。确认文案用**已保存**的配置，因为执行用的就是它。
    // 走 `confirmAction` 而不是 `window.confirm`：原生确认会阻塞主线程（流式输出 /
    // 终端心跳一起停住）、脱离主题，且在 Tauri WebView 里表现不一致。
    const confirmed = await confirmAction({
      title: '执行自动清理',
      description: `将按已保存的配置清理超过 ${snapshot.settings.idleDays} 天未活动的会话，删除后不可恢复。已置顶（固定）的会话会被跳过。工作区里的文件与代码不受影响。`,
      confirmLabel: '开始清理',
      tone: 'danger',
    });
    if (!confirmed) return;
    setBusy('run');
    setNotice(null);
    try {
      setOutcome(await run());
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? `执行失败：${error.message}` : '执行失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <SessionAutoDeleteStatusLine snapshot={snapshot} />
      <SessionAutoDeleteForm
        draft={draft}
        saved={snapshot.settings}
        bounds={snapshot.bounds}
        canEdit={snapshot.canEdit}
        busy={busy === 'save'}
        onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
        onSave={() => void handleSave()}
      />
      {notice ? (
        <p
          className={
            notice.tone === 'error'
              ? 'session-auto-delete__notice session-auto-delete__notice--error'
              : 'session-auto-delete__notice'
          }
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      ) : null}
      <SessionAutoDeleteActions
        canEdit={snapshot.canEdit}
        active={snapshot.active}
        draft={draft}
        busy={busy === 'preview' || busy === 'run' ? busy : null}
        onPreview={() => void handlePreview()}
        onRun={() => void handleRun()}
      />
      {outcome ? <SessionAutoDeleteResult outcome={outcome} /> : null}
    </>
  );
}

export function SessionAutoDeleteSection() {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);
  const store = useSessionAutoDelete(gatewayUrl, token);

  return (
    <section className="session-auto-delete" aria-labelledby="session-auto-delete-title">
      <header className="session-auto-delete__header">
        <h3 id="session-auto-delete-title">会话自动清理</h3>
        <p className="session-auto-delete__hint">
          定期删除超过保留天数没有任何活动的会话，并回收它们的过程日志、附件与磁盘残留。 只删除
          OpenAWork 自己记录的会话数据，<strong>不会改动工作区里的任何文件</strong>。
          已置顶（固定）的会话会被跳过，不会进入清理候选。
        </p>
      </header>
      {!token ? <p role="status">登录后可配置会话自动清理。</p> : null}
      {token && store.loading && !store.snapshot ? <p role="status">正在读取配置…</p> : null}
      {store.error ? (
        <div
          className="session-auto-delete__notice session-auto-delete__notice--error"
          role="alert"
        >
          {store.error}{' '}
          <button type="button" onClick={() => void store.reload()}>
            重试
          </button>
        </div>
      ) : null}
      {store.snapshot ? (
        <SessionAutoDeleteBody
          key={JSON.stringify(store.snapshot.settings)}
          snapshot={store.snapshot}
          save={store.save}
          preview={store.preview}
          run={store.run}
        />
      ) : null}
    </section>
  );
}
