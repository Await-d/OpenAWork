import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

const METRIC = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  gap: 12,
  fontSize: 11,
  color: 'var(--fg-muted)',
};

const HINT = { fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5, margin: 0 };

/**
 * 「占了多少」—— 只读区块。
 *
 * 首屏**不跑** `dbstat`（十万级页表的全库扫描要一分钟上下），只读三个 `PRAGMA`
 * 与磁盘目录；表级明细由用户点「分析」显式触发。这个取舍是刻意的：打开设置页
 * 就卡住一分钟的体验，比少看到一张表更糟。
 */
export function StorageUsageSection() {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const client = useMemo(() => createStorageMaintenanceClient(gatewayUrl), [gatewayUrl]);
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [busy, setBusy] = useState<'load' | 'analyze' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(
    async (analyzeTables: boolean) => {
      if (!token) return;
      const ticket = ++requestRef.current;
      setBusy(analyzeTables ? 'analyze' : 'load');
      setError(null);
      try {
        const next = await client.readOverview(token, { analyzeTables });
        if (requestRef.current !== ticket) return;
        setOverview(next);
      } catch (cause) {
        if (requestRef.current !== ticket) return;
        setError(cause instanceof Error ? cause.message : '读取存储占用失败，请重试。');
      } finally {
        if (requestRef.current === ticket) setBusy(null);
      }
    },
    [client, token],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '0 2px' }}>
          <h3 style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg-strong)', margin: 0 }}>
            存储占用
          </h3>
          <p style={HINT}>看得到体积才谈得上清理：这里只统计，不改变任何数据。</p>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" disabled={busy !== null} onClick={() => void load(false)}>
            {busy === 'load' ? '读取中…' : '刷新'}
          </button>
          <button type="button" disabled={busy !== null} onClick={() => void load(true)}>
            {busy === 'analyze' ? '分析中（约 1 分钟）…' : '分析表占用'}
          </button>
        </div>
      </div>

      {error ? <p style={{ ...HINT, color: 'var(--danger)' }}>{error}</p> : null}

      <div style={CARD}>
        <div style={METRIC}>
          <span>数据库文件（逻辑大小）</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? formatBytes(overview.databaseBytes) : '—'}
          </strong>
        </div>
        <div style={METRIC}>
          <span>WAL 预写日志</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? formatBytes(overview.walBytes) : '—'}
          </strong>
        </div>
        <div style={METRIC}>
          <span>空闲页（可回收）</span>
          <strong style={{ color: 'var(--fg-strong)' }}>
            {overview ? formatBytes(overview.freeBytes) : '—'}
          </strong>
        </div>
        <p style={HINT}>
          空闲页是删除后留下的空洞：不会自己缩小文件，需要生成紧凑副本才能还给磁盘。
        </p>
      </div>

      {overview?.directories.length ? (
        <div style={CARD}>
          <strong style={{ fontSize: 11, color: 'var(--fg-strong)' }}>数据目录</strong>
          {overview.directories.map((dir) => (
            <div key={dir.name} style={METRIC}>
              <span>
                {dir.name} <span style={{ opacity: 0.7 }}>· {dir.files} 个文件</span>
              </span>
              <strong style={{ color: 'var(--fg-strong)' }}>{formatBytes(dir.bytes)}</strong>
            </div>
          ))}
        </div>
      ) : null}

      <div style={CARD}>
        <strong style={{ fontSize: 11, color: 'var(--fg-strong)' }}>表占用</strong>
        {overview?.tableUsage ? (
          overview.tableUsage.map((table) => {
            const max = overview.tableUsage?.[0]?.bytes ?? 0;
            const ratio = max > 0 ? Math.max(2, Math.round((table.bytes / max) * 100)) : 0;
            return (
              <div key={table.name} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div style={METRIC}>
                  <span style={{ fontFamily: 'var(--font-mono)' }}>{table.name}</span>
                  <strong style={{ color: 'var(--fg-strong)' }}>{formatBytes(table.bytes)}</strong>
                </div>
                <div
                  style={{
                    height: 4,
                    borderRadius: 2,
                    background: 'var(--border-subtle)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${ratio}%`,
                      height: '100%',
                      background: 'var(--accent, #4f8cff)',
                    }}
                  />
                </div>
              </div>
            );
          })
        ) : (
          <p style={HINT}>
            还没分析过。表级占用要扫全库页表，10 GB 量级约需一分钟，结果缓存 10 分钟。
          </p>
        )}
      </div>
    </div>
  );
}
