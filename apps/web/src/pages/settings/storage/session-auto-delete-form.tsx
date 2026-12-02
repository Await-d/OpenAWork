import type { SessionAutoDeleteBounds, SessionAutoDeleteSettings } from '@openAwork/web-client';
import {
  ADVANCED_FIELDS,
  PRIMARY_FIELD,
  isDraftDirty,
  resolveDisplayBounds,
  toDisplayValue,
  toStoredValue,
  validateDraft,
  type SessionAutoDeleteFieldSpec,
  type SessionAutoDeleteNumericKey,
} from './session-auto-delete-form-model.js';

interface NumberFieldProps {
  spec: SessionAutoDeleteFieldSpec;
  draft: SessionAutoDeleteSettings;
  bounds: SessionAutoDeleteBounds;
  disabled: boolean;
  error: string | undefined;
  onChange: (key: SessionAutoDeleteNumericKey, storedValue: number) => void;
}

function NumberField({ spec, draft, bounds, disabled, error, onChange }: NumberFieldProps) {
  const id = `session-auto-delete-${spec.key}`;
  const range = resolveDisplayBounds(spec, bounds);
  const hintId = `${id}-hint`;
  return (
    <div className="session-auto-delete__field">
      <label htmlFor={id}>
        {spec.label}
        <span className="session-auto-delete__unit">（{spec.unit}）</span>
      </label>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        step={1}
        min={range.min}
        max={range.max}
        value={toDisplayValue(spec, draft[spec.key])}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={hintId}
        onChange={(event) => {
          const next = Number(event.target.value);
          // 清空输入框时 `Number('')` 是 0 —— 让它留在 0，由校验报错，
          // 而不是悄悄替换成某个「看起来合理」的默认值。
          if (!Number.isFinite(next)) return;
          onChange(spec.key, toStoredValue(spec, Math.trunc(next)));
        }}
      />
      <p id={hintId} className="session-auto-delete__hint">
        {spec.hint}
        {error ? <span className="session-auto-delete__field-error">{error}</span> : null}
      </p>
    </div>
  );
}

interface SessionAutoDeleteFormProps {
  draft: SessionAutoDeleteSettings;
  saved: SessionAutoDeleteSettings;
  bounds: SessionAutoDeleteBounds;
  canEdit: boolean;
  busy: boolean;
  onChange: (patch: Partial<SessionAutoDeleteSettings>) => void;
  onSave: () => void;
}

/**
 * 配置表单。
 *
 * 三个区块：启用开关 → 保留天数 → 高级参数（折叠）。
 * 保留天数单独提出来是因为它是**唯一**真正决定「删多少」的旋钮；其余都是
 * 「怎么删」的工程参数，收进 `<details>` 才不会让主界面看起来像个调参面板。
 */
export function SessionAutoDeleteForm({
  draft,
  saved,
  bounds,
  canEdit,
  busy,
  onChange,
  onSave,
}: SessionAutoDeleteFormProps) {
  const errors = validateDraft(draft, bounds);
  const hasError = Object.keys(errors).length > 0;
  const dirty = isDraftDirty(draft, saved);
  const disabled = !canEdit || busy;
  return (
    <form
      className="session-auto-delete__form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (hasError || !dirty) return;
        onSave();
      }}
    >
      <label className="session-auto-delete__toggle">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={disabled}
          onChange={(event) => onChange({ enabled: event.target.checked })}
        />
        <span>
          启用自动清理
          <span className="session-auto-delete__hint">
            关闭后不再有任何定时清理，已保存的参数保留。
          </span>
        </span>
      </label>

      <NumberField
        spec={PRIMARY_FIELD}
        draft={draft}
        bounds={bounds}
        disabled={disabled}
        error={errors[PRIMARY_FIELD.key]}
        onChange={(key, value) => onChange({ [key]: value })}
      />

      <label className="session-auto-delete__toggle">
        <input
          type="checkbox"
          checked={draft.dryRun}
          disabled={disabled}
          onChange={(event) => onChange({ dryRun: event.target.checked })}
        />
        <span>
          观察模式（只统计不删除）
          <span className="session-auto-delete__hint">
            打开后每轮只写日志统计「将会删除多少」，不删除任何数据。确认无误后再关闭。
          </span>
        </span>
      </label>

      <details className="session-auto-delete__advanced">
        <summary>高级参数</summary>
        <div className="session-auto-delete__grid">
          {ADVANCED_FIELDS.map((spec) => (
            <NumberField
              key={spec.key}
              spec={spec}
              draft={draft}
              bounds={bounds}
              disabled={disabled}
              error={errors[spec.key]}
              onChange={(key, value) => onChange({ [key]: value })}
            />
          ))}
        </div>
      </details>

      {canEdit ? (
        <div className="session-auto-delete__submit">
          <button
            type="submit"
            className="session-auto-delete__primary"
            disabled={disabled || hasError || !dirty}
          >
            {busy ? '保存中…' : dirty ? '保存配置' : '已保存'}
          </button>
          {!dirty ? <span className="session-auto-delete__hint">修改后即可保存。</span> : null}
        </div>
      ) : (
        <p className="session-auto-delete__hint">当前账号仅可查看，请联系管理员修改。</p>
      )}
    </form>
  );
}
