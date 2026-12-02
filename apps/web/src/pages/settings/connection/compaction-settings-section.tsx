import type { CSSProperties } from 'react';
import type { SettingsCompactionPolicy } from '@openAwork/web-client';
import { BP, IS, SS } from '../shared/settings-section-styles.js';

const FIELD: CSSProperties = {
  display: 'grid',
  gap: 6,
  color: 'var(--fg-default)',
  fontSize: 12,
  minWidth: 0,
};

interface CompactionSettingsSectionProps {
  readonly settings: SettingsCompactionPolicy;
  readonly savedSettings: SettingsCompactionPolicy;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly loadError: string | null;
  readonly saveError: string | null;
  readonly onChange: (settings: SettingsCompactionPolicy) => void;
  readonly onSave: () => void;
}

export function CompactionSettingsSection({
  settings,
  savedSettings,
  loading,
  saving,
  loadError,
  saveError,
  onChange,
  onSave,
}: CompactionSettingsSectionProps) {
  const dirty =
    settings.auto !== savedSettings.auto ||
    settings.prune !== savedSettings.prune ||
    settings.recentMessagesKept !== savedSettings.recentMessagesKept ||
    settings.buffer !== savedSettings.buffer;
  const bufferInput =
    typeof settings.buffer === 'number' ? String(settings.buffer) : (settings.buffer ?? '');
  const bufferPercent = /^(\d{1,3}(?:\.\d+)?)%$/.exec(bufferInput);
  const bufferValid =
    bufferInput === '' ||
    (typeof settings.buffer === 'number'
      ? Number.isInteger(settings.buffer) && settings.buffer > 0
      : bufferPercent !== null && Number(bufferPercent[1]) > 0 && Number(bufferPercent[1]) < 100);

  return (
    <section style={{ ...SS, display: 'grid', gap: 14 }} aria-busy={loading || saving}>
      <p style={{ margin: 0, color: 'var(--fg-muted)', fontSize: 12, lineHeight: 1.5 }}>
        预留余量决定自动压缩触发点：窗口减去余量后触发。留空使用默认值 max(15%,
        16K)，并至少保留模型输出空间。
      </p>

      {loadError ? (
        <p role="alert" style={{ margin: 0, color: 'var(--complement)', fontSize: 12 }}>
          压缩设置加载失败：{loadError}
        </p>
      ) : null}
      {saveError ? (
        <p role="alert" style={{ margin: 0, color: 'var(--complement)', fontSize: 12 }}>
          压缩设置保存失败：{saveError}
        </p>
      ) : null}

      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, ...FIELD }}>
        <input
          type="checkbox"
          checked={settings.auto}
          disabled={loading || saving}
          onChange={(event) => onChange({ ...settings, auto: event.currentTarget.checked })}
        />
        <span>
          <strong>自动压缩</strong>
          <span
            style={{ display: 'block', marginTop: 3, color: 'var(--fg-muted)', fontWeight: 400 }}
          >
            达到触发阈值时先生成摘要，保留近期原文继续执行。
          </span>
        </span>
      </label>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 12,
        }}
      >
        <label style={FIELD}>
          预留余量
          <input
            aria-label="压缩预留余量"
            style={IS}
            value={bufferInput}
            disabled={loading || saving}
            placeholder="默认 15% / 16K"
            inputMode="decimal"
            onChange={(event) => {
              const raw = event.currentTarget.value.trim();
              if (raw === '') {
                const { buffer: _buffer, ...rest } = settings;
                onChange(rest);
              } else if (/^\d+(?:\.\d+)?%$/.test(raw)) {
                onChange({ ...settings, buffer: raw });
              } else if (/^\d+$/.test(raw)) {
                onChange({ ...settings, buffer: Number(raw) });
              } else {
                onChange({ ...settings, buffer: raw });
              }
            }}
          />
          <span style={{ color: 'var(--fg-muted)', fontWeight: 400 }}>
            输入百分比（如 20%）或 token 数；必须小于上下文窗口。
          </span>
        </label>

        <label style={FIELD}>
          近期原文保留条数
          <input
            aria-label="近期原文保留条数"
            style={IS}
            type="number"
            min={0}
            step={1}
            value={settings.recentMessagesKept}
            disabled={loading || saving}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isInteger(value) && value >= 0) {
                onChange({ ...settings, recentMessagesKept: value });
              }
            }}
          />
        </label>
      </div>

      {!bufferValid ? (
        <p role="alert" style={{ margin: 0, color: 'var(--complement)', fontSize: 12 }}>
          余量须为正整数 token 数，或 0 到 100% 之间的百分比。
        </p>
      ) : null}

      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, ...FIELD }}>
        <input
          type="checkbox"
          checked={settings.prune}
          disabled={loading || saving}
          onChange={(event) => onChange({ ...settings, prune: event.currentTarget.checked })}
        />
        <span>
          <strong>裁剪较早的工具输出</strong>
          <span
            style={{ display: 'block', marginTop: 3, color: 'var(--fg-muted)', fontWeight: 400 }}
          >
            摘要前缩短历史工具结果；最近的工具结果仍会保留。
          </span>
        </span>
      </label>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          style={BP}
          disabled={!dirty || !bufferValid || loading || saving}
          onClick={onSave}
        >
          {saving ? '保存中…' : '保存压缩设置'}
        </button>
      </div>
    </section>
  );
}
