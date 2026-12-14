import { useMemo, useState } from 'react';
import { confirmAction } from '@openAwork/shared-ui';
import {
  createStorageMaintenanceClient,
  type StoragePrunePreview,
  type StoragePruneResult,
} from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';

const CARD = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 8,
  padding: '10px 12px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 6,
  background: 'var(--bg-overlay)',
};

const HINT = { fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5, margin: 0 };

const ROW = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  gap: 12,
  fontSize: 11,
  color: 'var(--fg-muted)',
} as const;

const DEFAULT_DAYS = 7;
const MIN_DAYS = 3;
const MAX_DAYS = 365;

function total(counts: {
  sessionRunEvents: number;
  sessionEntries: number;
  sessionSnapshots: number;
}) {
  return counts.sessionRunEvents + counts.sessionEntries + counts.sessionSnapshots;
}

/**
 * 「能减多少」—— 只裁过程明细，不删会话、不删消息。
 *
 * 与上方「会话自动清理」的分工必须一眼看清：那个是**按会话整棵删除**，
 * 这个是**保留会话、只丢掉过期的逐事件回放与检查点**。所以这里的按钮对
 * 「还想留着的会话」同样是安全的 —— 老会话仍然打得开、仍然看得到消息，
 * 只是没法再逐事件重放当时的过程。
 */
export function StorageMaintenanceSection() {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const client = useMemo(() => createStorageMaintenanceClient(gatewayUrl), [gatewayUrl]);
  const [days, setDays] = useState(DEFAULT_DAYS);
  const [busy, setBusy] = useState<'preview' | 'run' | null>(null);
  const [preview, setPreview] = useState<StoragePrunePreview | null>(null);
  const [result, setResult] = useState<StoragePruneResult | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const clampedDays = Math.min(MAX_DAYS, Math.max(MIN_DAYS, Math.round(days) || DEFAULT_DAYS));

  const handlePreview = async () => {
    if (!token) return;
    setBusy('preview');
    setNotice(null);
    setResult(null);
    try {
      setPreview(await client.previewPrune(token, clampedDays));
    } catch (cause) {
      setNotice({
        tone: 'error',
        text: cause instanceof Error ? cause.message : '预览失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleRun = async () => {
    if (!token) return;
    const pending = preview ? total(preview) : null;
    const confirmed = await confirmAction({
      title: `删除 ${clampedDays} 天前的过程明细？`,
      description:
        pending === null
          ? '将删除保留期外的逐事件回放与检查点。会话本身、消息正文与工作区文件都不会被触碰。'
          : `预计删除约 ${pending.toLocaleString()} 行过程明细（逐事件回放与检查点）。会话本身、消息正文与工作区文件都不会被触碰。`,
      confirmLabel: '删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    setBusy('run');
    setNotice(null);
    try {
      const outcome = await client.runPrune(token, clampedDays);
      setResult(outcome);
      setPreview(null);
      setNotice({
        tone: 'ok',
        text: outcome.exhausted
          ? `本轮已删除 ${total(outcome).toLocaleString()} 行（触到单次上限），还有剩余，请再执行一次。`
          : `已删除 ${total(outcome).toLocaleString()} 行过程明细。`,
      });
    } catch (cause) {
      setNotice({
        tone: 'error',
        text: cause instanceof Error ? cause.message : '执行失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '0 2px' }}>
        <h3 style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg-strong)', margin: 0 }}>
          过程明细瘦身
        </h3>
        <p style={HINT}>
          保留最近 N 天的逐事件回放与检查点，更早的删掉。会话与消息不受影响，正在运行的会话会跳过。
        </p>
      </div>

      <div style={CARD}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <label htmlFor="storage-prune-days" style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
            保留最近
          </label>
          <input
            id="storage-prune-days"
            type="number"
            min={MIN_DAYS}
            max={MAX_DAYS}
            value={days}
            disabled={busy !== null}
            onChange={(event) => setDays(Number(event.target.value) || DEFAULT_DAYS)}
            style={{ width: 72 }}
          />
          <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
            天（{MIN_DAYS}–{MAX_DAYS}）
          </span>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
            <button type="button" disabled={busy !== null} onClick={() => void handlePreview()}>
              {busy === 'preview' ? '统计中…' : '预览（不删除）'}
            </button>
            <button type="button" disabled={busy !== null} onClick={() => void handleRun()}>
              {busy === 'run' ? '执行中…' : '执行清理'}
            </button>
          </div>
        </div>

        {preview ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div style={ROW}>
              <span>逐事件回放 session_run_events</span>
              <strong style={{ color: 'var(--fg-strong)' }}>
                {preview.sessionRunEvents.toLocaleString()}
                {preview.truncated ? '+' : ''} 行
              </strong>
            </div>
            <div style={ROW}>
              <span>会话事件 session_entry</span>
              <strong style={{ color: 'var(--fg-strong)' }}>
                {preview.sessionEntries.toLocaleString()}
                {preview.truncated ? '+' : ''} 行
              </strong>
            </div>
            <div style={ROW}>
              <span>检查点 session_snapshots</span>
              <strong style={{ color: 'var(--fg-strong)' }}>
                {preview.sessionSnapshots.toLocaleString()}
                {preview.truncated ? '+' : ''} 行
              </strong>
            </div>
            {preview.truncated ? (
              <p style={HINT}>
                计数到扫描上限就停了，真实待删量只多不少：先执行一轮，再点一次预览就能看到剩余。
              </p>
            ) : null}
          </div>
        ) : null}

        {result ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div style={ROW}>
              <span>本轮删除</span>
              <strong style={{ color: 'var(--fg-strong)' }}>
                {total(result).toLocaleString()} 行
              </strong>
            </div>
          </div>
        ) : null}

        {notice ? (
          <p
            style={{
              ...HINT,
              color: notice.tone === 'error' ? 'var(--danger)' : 'var(--fg-muted)',
            }}
          >
            {notice.text}
          </p>
        ) : null}

        <p style={HINT}>
          删除只会腾出空闲页，磁盘文件不会自己缩小：要真正还给磁盘，请在网关空闲时用
          `scripts/compact-gateway-db.ts` 生成一份紧凑副本，替换后重启网关。
        </p>
      </div>
    </div>
  );
}
