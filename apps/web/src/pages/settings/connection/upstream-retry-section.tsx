import { StatusPill } from '@openAwork/shared-ui';
import { BP, SS, ST } from '../shared/settings-section-styles.js';
import {
  SettingsSegmentedRow,
  type SettingsSegmentedOption,
} from '../shared/settings-segmented-row.js';

interface UpstreamRetrySectionProps {
  isSaving: boolean;
  maxRetries: number;
  onChange: (value: number) => void;
  onSave: () => void;
  savedMaxRetries: number;
}

const RETRY_OPTION_VALUES = ['0', '1', '2', '3', '5', '10'] as const;

type RetryOptionValue = (typeof RETRY_OPTION_VALUES)[number];

const RETRY_OPTIONS: ReadonlyArray<SettingsSegmentedOption<RetryOptionValue>> =
  RETRY_OPTION_VALUES.map((value) => ({ value, label: `${value} 次` }));

function toRetryOptionValue(maxRetries: number): RetryOptionValue {
  return RETRY_OPTION_VALUES.find((option) => option === String(maxRetries)) ?? '0';
}

export function UpstreamRetrySection({
  isSaving,
  maxRetries,
  onChange,
  onSave,
  savedMaxRetries,
}: UpstreamRetrySectionProps) {
  const hasUnsavedChanges = maxRetries !== savedMaxRetries;

  return (
    <section style={{ ...SS, marginBottom: 0, padding: '10px 12px', gap: '0.5rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 200, flex: '1 1 240px' }}>
          <h3 style={ST}>
            <span style={{ whiteSpace: 'nowrap' }}>上游失败自动重试</span>
          </h3>
          <p
            style={{
              margin: '2px 0 0',
              color: 'var(--fg-default)',
              fontSize: 11,
              lineHeight: 1.5,
            }}
          >
            当模型上游出现<span style={{ whiteSpace: 'nowrap' }}>短暂性错误</span>时，网关会在停止前
            <span style={{ whiteSpace: 'nowrap' }}>自动重试</span>。该策略也会同步应用到
            <span style={{ whiteSpace: 'nowrap' }}>后台子代理</span>。
          </p>
        </div>
        <StatusPill color="accent">
          当前值{' '}
          <span style={{ color: 'var(--fg-strong)', fontWeight: 700 }}>{savedMaxRetries}</span>
        </StatusPill>
      </div>

      <SettingsSegmentedRow<RetryOptionValue>
        ariaLabel="上游失败自动重试次数"
        options={RETRY_OPTIONS}
        value={toRetryOptionValue(maxRetries)}
        onChange={(next) => onChange(Number(next))}
      />

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <span style={{ color: 'var(--fg-muted)', fontSize: 11, lineHeight: 1.4 }}>
          <span style={{ whiteSpace: 'nowrap' }}>0 次</span>表示遇到上游错误后立即停止； 最多可设
          <span style={{ whiteSpace: 'nowrap' }}>10 次</span>（首次失败后最多再尝试
          <span style={{ whiteSpace: 'nowrap' }}>10 次</span>，间隔固定 2 秒）。
        </span>
        <button
          type="button"
          onClick={onSave}
          disabled={!hasUnsavedChanges || isSaving}
          style={{
            ...BP,
            padding: '5px 12px',
            opacity: !hasUnsavedChanges || isSaving ? 0.6 : 1,
            cursor: !hasUnsavedChanges || isSaving ? 'not-allowed' : 'pointer',
          }}
        >
          {isSaving ? '保存中…' : hasUnsavedChanges ? '应用策略' : '已应用'}
        </button>
      </div>
    </section>
  );
}
