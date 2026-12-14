import { useCallback, useEffect, useMemo, useState } from 'react';
import { createStorageMaintenanceClient, type StorageOverview } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { formatBytes } from './storage-format.js';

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

const METRIC = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  gap: 12,
  fontSize: 11,
  color: 'var(--fg-muted)',
};

const CODE = {
  display: 'block',
  padding: '6px 8px',
  borderRadius: 4,
  background: 'var(--bg-sunken, rgba(127,127,127,0.12))',
  fontFamily: 'var(--font-mono)',
  fontSize: 11,
  color: 'var(--fg-strong)',
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const,
  userSelect: 'text' as const,
};

/** 生成紧凑副本的命令：与 `scripts/compact-gateway-db.ts` 的入口保持一致。 */
const COMPACT_COMMAND = 'bun scripts/compact-gateway-db.ts';

/**
 * 替换步骤。
 *
 * 这几步**不能**由页面代劳：`VACUUM` 是同步、不可中断的整库重写，放在请求里会把
 * 网关事件循环占死数分钟；而替换文件要求网关已经停止。所以页面只负责把「该敲什么」
 * 摆到眼前，执行时机交给用户。
 */
const REPLACE_STEPS = [
  '停止网关',
  'mv openAwork.db openAwork.db.old',
  'mv openAwork.compact-<时间戳>.db openAwork.db',
  'rm -f openAwork.db-wal openAwork.db-shm',
  '启动网关，确认会话列表与历史消息正常',
  '确认无误后删除 openAwork.db.old',
];

/**
 * 「怎么把文件真的变小」—— 页面唯一需要用户动手的一步。
 *
 * 前两个区块（占用 / 过程明细瘦身）都能在页面内闭环，但删除只会在文件里留下空洞：
 * SQLite 不会自动把空洞还给磁盘。回收必须走 `VACUUM INTO` 紧凑副本，而它在 10 GB
 * 量级要跑几分钟且独占数据库 —— 只能由用户在终端挑一个空闲窗口执行。
 *
 * 这里把「可回收多少」算给用户看，并把命令与替换步骤摆出来，避免用户拿着一个
 * 空闲页数字却不知道下一步该做什么。
 */
export function StorageCompactionSection() {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const client = useMemo(() => createStorageMaintenanceClient(gatewayUrl), [gatewayUrl]);
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    setError(null);
    try {
      setOverview(await client.readOverview(token));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取存储占用失败，请重试。');
    }
  }, [client, token]);

  useEffect(() => {
    void load();
  }, [load]);

  const freeBytes = overview?.freeBytes ?? 0;
  const databaseBytes = overview?.databaseBytes ?? 0;
  const projectedBytes = Math.max(0, databaseBytes - freeBytes);

  const handleCopy = () => {
    void globalThis.navigator?.clipboard
      ?.writeText(COMPACT_COMMAND)
      .then(() => {
        setCopied(true);
        globalThis.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => setCopied(false));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '0 2px' }}>
        <h3 style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg-strong)', margin: 0 }}>
          空间回收（压缩数据库）
        </h3>
        <p style={HINT}>
          删除只会留下空闲页，文件不会自己缩小。要真正还给磁盘，需要生成一份紧凑副本再替换。
        </p>
      </div>

      {error ? <p style={{ ...HINT, color: 'var(--danger)' }}>{error}</p> : null}

      <div style={CARD}>
        <div style={METRIC}>
          <span>当前文件（逻辑大小）</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? formatBytes(databaseBytes) : '—'}
          </strong>
        </div>
        <div style={METRIC}>
          <span>其中空闲页</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? formatBytes(freeBytes) : '—'}
          </strong>
        </div>
        <div style={METRIC}>
          <span>压缩后预计</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? `约 ${formatBytes(projectedBytes)}` : '—'}
          </strong>
        </div>
        <p style={HINT}>
          预计值 = 逻辑大小 − 空闲页。碎片整理通常还能再多收一点，所以实际结果一般更小。
        </p>
      </div>

      <div style={CARD}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong style={{ fontSize: 11, color: 'var(--fg-strong)' }}>1. 生成紧凑副本</strong>
          <button type="button" style={{ marginLeft: 'auto' }} onClick={handleCopy}>
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
        <code style={CODE}>{COMPACT_COMMAND}</code>
        <p style={HINT}>
          只读打开源库，网关可以继续运行；副本与源同目录，文件名带时间戳，不会覆盖任何已有文件。 10
          GB 量级大约几分钟。
        </p>
      </div>

      <div style={CARD}>
        <strong style={{ fontSize: 11, color: 'var(--fg-strong)' }}>2. 停网关后替换</strong>
        {REPLACE_STEPS.map((step, index) => (
          <div key={step} style={{ ...METRIC, alignItems: 'flex-start' }}>
            <span style={{ flex: '0 0 auto', opacity: 0.7 }}>{index + 1}.</span>
            <code style={{ ...CODE, flex: 1, margin: 0 }}>{step}</code>
          </div>
        ))}
        <p style={HINT}>
          替换必须在网关停止时做：旧文件上的 WAL / SHM 属于旧库，必须一起删掉，否则新库会被
          旧日志污染。确认新库正常之前不要删除 `openAwork.db.old`。
        </p>
      </div>
    </div>
  );
}
