import type { MemoryLoadStatus, MemorySettings } from './memory-types.js';
import { SettingsListRow } from '../shared/settings-row.js';
import { SettingsToggle } from '../shared/settings-toggle.js';
import { IS } from '../shared/settings-section-styles.js';

function ToggleRow({
  title,
  description,
  checked,
  ariaLabel,
  onToggle,
  last = false,
}: {
  title: string;
  description: string;
  checked: boolean;
  ariaLabel: string;
  onToggle: () => void;
  last?: boolean;
}) {
  return (
    <SettingsListRow title={title} description={description} divider={!last}>
      <SettingsToggle checked={checked} onChange={onToggle} ariaLabel={ariaLabel} />
    </SettingsListRow>
  );
}

function parseSettingNumber(value: string, min: number, max: number): number | null {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function NumberSetting({
  label,
  hint,
  value,
  min,
  max,
  step,
  ariaLabel,
  onChange,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  ariaLabel: string;
  onChange: (value: number) => void;
}) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 160 }}>
      <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--fg-default)' }}>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => {
          const next = parseSettingNumber(event.target.value, min, max);
          if (next !== null) {
            onChange(next);
          }
        }}
        style={{ ...IS, width: '100%' }}
        aria-label={ariaLabel}
      />
      <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>{hint}</span>
    </label>
  );
}

export function MemorySettingsPanel({
  settings,
  settingsStatus,
  updateSettings,
}: {
  settings: MemorySettings;
  settingsStatus: MemoryLoadStatus;
  updateSettings: (patch: Partial<MemorySettings>) => Promise<void>;
}) {
  if (settingsStatus === 'loading') {
    return <div style={{ fontSize: 11, color: 'var(--fg-muted)', padding: 8 }}>设置加载中…</div>;
  }

  if (settingsStatus === 'error') {
    return (
      <div style={{ fontSize: 11, color: 'var(--danger)', padding: 8 }}>
        设置加载失败，请稍后重试。
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
        <ToggleRow
          title="启用记忆系统"
          description="关闭后不会在 system prompt 注入记忆，也不会自动提取。"
          checked={settings.enabled}
          ariaLabel="切换记忆系统"
          onToggle={() => void updateSettings({ enabled: !settings.enabled })}
        />
        <ToggleRow
          title="自动提取"
          description="请求完成后只提取长期有用、可复用的候选记忆。"
          checked={settings.autoExtract}
          ariaLabel="切换自动提取"
          onToggle={() => void updateSettings({ autoExtract: !settings.autoExtract })}
        />
        <ToggleRow
          title="模型语义整理"
          description="将当前范围的记忆交给已配置的辅助模型分析，可能产生 API 费用。每人每天最多 3 次；只生成待确认建议，不自动修改记忆。"
          checked={settings.semanticMaintenance === true}
          ariaLabel="切换模型语义整理"
          onToggle={() =>
            void updateSettings({ semanticMaintenance: !settings.semanticMaintenance })
          }
        />
        <ToggleRow
          title="低风险整理自动应用"
          description="完全重复的合并、过期/临时条目的归档会直接生效（可回滚）；冲突与删除仍需你确认。"
          checked={settings.autoApplySafeMaintenance === true}
          ariaLabel="切换低风险整理自动应用"
          onToggle={() =>
            void updateSettings({ autoApplySafeMaintenance: !settings.autoApplySafeMaintenance })
          }
        />
        <ToggleRow
          title="低置信仍进确认队列"
          description="关闭时，低于阈值的候选直接丢弃。"
          checked={settings.reviewLowConfidence}
          ariaLabel="切换低置信仍进确认队列"
          onToggle={() =>
            void updateSettings({ reviewLowConfidence: !settings.reviewLowConfidence })
          }
          last
        />
      </div>

      <div style={{ height: 1, background: 'var(--border-subtle)', margin: '12px 0' }} />

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <NumberSetting
          label="最大注入预算"
          hint="100 – 10000 tokens"
          min={100}
          max={10000}
          value={settings.maxTokenBudget}
          ariaLabel="最大注入预算"
          onChange={(value) => void updateSettings({ maxTokenBudget: Math.round(value) })}
        />
        <NumberSetting
          label="注入最低置信度"
          hint="低于该值的记忆不会注入 prompt"
          min={0}
          max={1}
          step={0.05}
          value={settings.minConfidence}
          ariaLabel="注入最低置信度"
          onChange={(value) => void updateSettings({ minConfidence: value })}
        />
        <NumberSetting
          label="候选入队阈值"
          hint="低于该值的候选不会被自动写入（现在没有自动写入）；开启「低置信仍进确认队列」时仍会生成待确认提议，否则直接丢弃。"
          min={0}
          max={1}
          step={0.05}
          value={settings.autoWriteMinConfidence}
          ariaLabel="候选入队阈值"
          onChange={(value) => void updateSettings({ autoWriteMinConfidence: value })}
        />
      </div>
    </div>
  );
}
