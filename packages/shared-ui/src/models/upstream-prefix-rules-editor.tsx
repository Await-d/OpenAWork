import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { isImeComposingKeyboardEvent } from '../utils/ime-composition.js';
import type {
  AIProviderRef,
  UpstreamPrefixRuleRef,
  UpstreamProtocolRef,
} from './provider-settings.types.js';

export type UpstreamPrefixRulePresetId = 'recommended' | 'current' | 'empty';

export interface UpstreamPrefixRulePreset {
  id: UpstreamPrefixRulePresetId;
  label: string;
  description: string;
  rules: readonly UpstreamPrefixRuleRef[];
}

/**
 * 预设规则集（与网关 `@openAwork/agent-core` 的推荐 / 保守预设保持同口径）。
 * shared-ui 不依赖 agent-core，因此这里保留一份 UI 预设；网关默认全局规则以
 * agent-core 常量为准，用户在设置页保存后以保存值为准。
 */
export const UPSTREAM_PREFIX_RULE_PRESETS: readonly UpstreamPrefixRulePreset[] = [
  {
    id: 'recommended',
    label: '推荐 · 厂商前缀映射',
    description: '含 OpenAI 前缀 → Responses；新用户默认使用这套全局规则。',
    rules: [
      { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
      { prefix: 'gpt-', protocol: 'responses', enabled: true },
      { prefix: 'o1', protocol: 'responses', enabled: true },
      { prefix: 'o3', protocol: 'responses', enabled: true },
      { prefix: 'o4', protocol: 'responses', enabled: true },
      { prefix: 'codex', protocol: 'responses', enabled: true },
      { prefix: 'gpt-5.6-luna', protocol: 'responses', enabled: true },
      { prefix: 'muse-spark-', protocol: 'responses', enabled: true },
      { prefix: 'grok-', protocol: 'responses', enabled: true },
      { prefix: 'minimax-', protocol: 'anthropic_messages', enabled: true },
      { prefix: 'qwen3.', protocol: 'anthropic_messages', enabled: true },
    ],
  },
  {
    id: 'current',
    label: '跟随现有代码（保守）',
    description: '尽量贴近改造前各插件 / 启发式的前缀映射，不主动切换 OpenAI 平台的 gpt-*。',
    rules: [
      { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
      { prefix: 'gpt-5.6-luna', protocol: 'responses', enabled: true },
      { prefix: 'muse-spark-', protocol: 'responses', enabled: true },
      { prefix: 'grok-', protocol: 'responses', enabled: true },
      { prefix: 'minimax-', protocol: 'anthropic_messages', enabled: true },
      { prefix: 'qwen3.', protocol: 'anthropic_messages', enabled: true },
    ],
  },
  {
    id: 'empty',
    label: '空白规则',
    description: '关闭全局前缀路由，全部回退到内置映射 / 默认 Chat Completions。',
    rules: [],
  },
];

const PROTOCOL_OPTIONS: readonly { value: UpstreamProtocolRef; label: string }[] = [
  { value: 'chat_completions', label: 'Chat Completions' },
  { value: 'responses', label: 'Responses' },
  { value: 'anthropic_messages', label: 'Anthropic Messages' },
];

const PROTOCOL_LABELS: Readonly<Record<UpstreamProtocolRef, string>> = {
  chat_completions: 'Chat Completions',
  responses: 'Responses',
  anthropic_messages: 'Anthropic Messages',
};

const PROTOCOL_ENDPOINTS: Readonly<Record<UpstreamProtocolRef, string>> = {
  chat_completions: '/v1/chat/completions',
  responses: '/v1/responses',
  anthropic_messages: '/v1/messages',
};

function cloneRules(rules: readonly UpstreamPrefixRuleRef[]): UpstreamPrefixRuleRef[] {
  return rules.map((rule) => ({
    prefix: rule.prefix,
    protocol: rule.protocol,
    enabled: rule.enabled,
  }));
}

function normalizePrefix(value: string): string {
  return value.trim().toLowerCase();
}

/** 与网关 `findBestUpstreamPrefixRule` 同语义：最长前缀优先，同长度按顺序。 */
export function findBestPrefixRule(
  modelId: string,
  rules: readonly UpstreamPrefixRuleRef[] | undefined,
): UpstreamPrefixRuleRef | null {
  const normalizedModelId = modelId.trim().toLowerCase();
  if (!normalizedModelId || !rules || rules.length === 0) return null;
  let best: UpstreamPrefixRuleRef | null = null;
  let bestLength = 0;
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    const prefix = normalizePrefix(rule.prefix);
    if (!prefix) continue;
    if (!normalizedModelId.startsWith(prefix)) continue;
    if (!best || prefix.length > bestLength) {
      best = rule;
      bestLength = prefix.length;
    }
  }
  return best;
}

export type UpstreamPrefixResolutionVia = 'explicit' | 'provider' | 'global' | 'fallback';

export interface UpstreamPrefixResolutionPreview {
  protocol: UpstreamProtocolRef | null;
  via: UpstreamPrefixResolutionVia;
  matchedPrefix?: string;
}

export function resolveUpstreamPrefixPreview(input: {
  modelId: string;
  provider?: AIProviderRef;
  globalRules?: readonly UpstreamPrefixRuleRef[];
}): UpstreamPrefixResolutionPreview {
  const provider = input.provider;
  if (provider?.upstreamProtocol) {
    return { protocol: provider.upstreamProtocol, via: 'explicit' };
  }
  const providerMatch = findBestPrefixRule(input.modelId, provider?.upstreamPrefixRules);
  if (providerMatch) {
    return {
      protocol: providerMatch.protocol,
      via: 'provider',
      matchedPrefix: providerMatch.prefix,
    };
  }
  const globalMatch = findBestPrefixRule(input.modelId, input.globalRules);
  if (globalMatch) {
    return {
      protocol: globalMatch.protocol,
      via: 'global',
      matchedPrefix: globalMatch.prefix,
    };
  }
  return { protocol: null, via: 'fallback' };
}

const controlStyle: CSSProperties = {
  background: 'var(--bg-raised)',
  border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
  borderRadius: 6,
  color: 'var(--fg-default)',
  fontSize: 11,
  padding: '0.32rem 0.55rem',
  boxSizing: 'border-box',
  minWidth: 0,
};

const ghostButtonStyle: CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
  borderRadius: 6,
  color: 'var(--fg-default)',
  padding: '0.28rem 0.55rem',
  fontSize: 11,
  cursor: 'pointer',
  flexShrink: 0,
};

const subtleButtonStyle: CSSProperties = {
  ...ghostButtonStyle,
  color: 'var(--fg-muted)',
  borderColor: 'var(--border-subtle, hsla(215, 18%, 50%, 0.12))',
};

interface RuleRowProps {
  rule: UpstreamPrefixRuleRef;
  index: number;
  total: number;
  disabled: boolean;
  scopeLabel: string;
  onChange: (next: UpstreamPrefixRuleRef) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

function RuleRow({
  rule,
  index,
  total,
  disabled,
  scopeLabel,
  onChange,
  onMove,
  onRemove,
}: RuleRowProps) {
  const [prefixDraft, setPrefixDraft] = useState(rule.prefix);

  useEffect(() => {
    setPrefixDraft(rule.prefix);
  }, [rule.prefix]);

  function commitPrefix() {
    const next = prefixDraft.trim();
    if (next !== rule.prefix) {
      onChange({ ...rule, prefix: next });
      setPrefixDraft(next);
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid var(--border-subtle, hsla(215, 18%, 50%, 0.12))',
        background: 'var(--bg-raised)',
        opacity: rule.enabled ? 1 : 0.62,
      }}
    >
      <input
        type="checkbox"
        checked={rule.enabled}
        disabled={disabled}
        onChange={(event) => onChange({ ...rule, enabled: event.target.checked })}
        aria-label={`${scopeLabel}规则 ${index + 1} 启用`}
        title={rule.enabled ? '点击禁用此规则' : '点击启用此规则'}
        style={{ width: 14, height: 14, accentColor: 'var(--accent)', flexShrink: 0 }}
      />
      <input
        type="text"
        value={prefixDraft}
        disabled={disabled}
        onChange={(event) => setPrefixDraft(event.target.value)}
        onBlur={commitPrefix}
        onKeyDown={(event) => {
          // 输入法组合态下 Enter 是「确认候选词」，不能触发提交。
          if (isImeComposingKeyboardEvent(event)) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            commitPrefix();
            event.currentTarget.blur();
          } else if (event.key === 'Escape') {
            setPrefixDraft(rule.prefix);
            event.currentTarget.blur();
          }
        }}
        placeholder="模型 ID 前缀，如 gpt-"
        aria-label={`${scopeLabel}规则 ${index + 1} 前缀`}
        spellCheck={false}
        style={{
          ...controlStyle,
          flex: '1 1 160px',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        }}
      />
      <select
        value={rule.protocol}
        disabled={disabled}
        onChange={(event) =>
          onChange({ ...rule, protocol: event.target.value as UpstreamProtocolRef })
        }
        aria-label={`${scopeLabel}规则 ${index + 1} 协议`}
        style={{ ...controlStyle, flex: '0 0 auto' }}
      >
        {PROTOCOL_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => onMove(-1)}
          disabled={disabled || index === 0}
          aria-label={`上移${scopeLabel}规则 ${index + 1}`}
          title="上移"
          style={{
            ...ghostButtonStyle,
            padding: '0.22rem 0.45rem',
            opacity: disabled || index === 0 ? 0.4 : 1,
          }}
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => onMove(1)}
          disabled={disabled || index === total - 1}
          aria-label={`下移${scopeLabel}规则 ${index + 1}`}
          title="下移"
          style={{
            ...ghostButtonStyle,
            padding: '0.22rem 0.45rem',
            opacity: disabled || index === total - 1 ? 0.4 : 1,
          }}
        >
          ↓
        </button>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          aria-label={`删除${scopeLabel}规则 ${index + 1}`}
          title="删除"
          style={{ ...subtleButtonStyle, padding: '0.22rem 0.45rem' }}
        >
          ✕
        </button>
      </div>
    </div>
  );
}

interface PrefixRulesListProps {
  rules: readonly UpstreamPrefixRuleRef[];
  onChange: (next: UpstreamPrefixRuleRef[]) => void;
  disabled: boolean;
  scopeLabel: string;
  emptyHint: string;
}

function PrefixRulesList({
  rules,
  onChange,
  disabled,
  scopeLabel,
  emptyHint,
}: PrefixRulesListProps) {
  function updateAt(index: number, rule: UpstreamPrefixRuleRef) {
    onChange(rules.map((item, itemIndex) => (itemIndex === index ? rule : item)));
  }

  function removeAt(index: number) {
    onChange(rules.filter((_, itemIndex) => itemIndex !== index));
  }

  function moveAt(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const current = next[index];
    const other = next[target];
    if (!current || !other) return;
    next[index] = other;
    next[target] = current;
    onChange(next);
  }

  function addRule() {
    onChange([...rules, { prefix: '', protocol: 'chat_completions', enabled: true }]);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {rules.length === 0 ? (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px dashed var(--border-default, hsla(215, 18%, 50%, 0.12))',
            color: 'var(--fg-muted)',
            fontSize: 11,
            lineHeight: 1.5,
          }}
        >
          {emptyHint}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {rules.map((rule, index) => (
            <RuleRow
              key={`${scopeLabel}-${index}`}
              rule={rule}
              index={index}
              total={rules.length}
              disabled={disabled}
              scopeLabel={scopeLabel}
              onChange={(next) => updateAt(index, next)}
              onMove={(delta) => moveAt(index, delta)}
              onRemove={() => removeAt(index)}
            />
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={addRule}
          disabled={disabled}
          style={{
            ...ghostButtonStyle,
            borderStyle: 'dashed',
            color: 'var(--accent)',
            opacity: disabled ? 0.5 : 1,
          }}
        >
          + 添加规则
        </button>
        <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
          匹配不区分大小写；同层内最长前缀优先，同长度按列表顺序；空前缀不生效。
        </span>
      </div>
    </div>
  );
}

export interface UpstreamPrefixRulesEditorProps {
  providers: AIProviderRef[];
  globalRules?: UpstreamPrefixRuleRef[];
  onUpdateGlobalRules?: (rules: UpstreamPrefixRuleRef[]) => void;
  onUpdateProviderRules?: (providerId: string, rules: UpstreamPrefixRuleRef[]) => void;
  disabled?: boolean;
  style?: CSSProperties;
}

/**
 * 方案 C：全局前缀规则 + Provider 覆盖规则编辑器。
 *
 * 优先级：显式「上游协议」> 当前 Provider 覆盖规则 > 全局规则 > 内置插件 / 启发式
 * > 默认 Chat Completions。Provider 覆盖规则整层优先于全局规则（不跨层比较前缀长度）。
 */
export function UpstreamPrefixRulesEditor({
  providers,
  globalRules,
  onUpdateGlobalRules,
  onUpdateProviderRules,
  disabled = false,
  style,
}: UpstreamPrefixRulesEditorProps) {
  const resolvedGlobalRules = useMemo(() => globalRules ?? [], [globalRules]);
  const [activeProviderId, setActiveProviderId] = useState<string>(providers[0]?.id ?? '');
  const [previewModel, setPreviewModel] = useState('gpt-5.4');

  useEffect(() => {
    if (providers.length === 0) {
      if (activeProviderId !== '') setActiveProviderId('');
      return;
    }
    if (!providers.some((provider) => provider.id === activeProviderId)) {
      setActiveProviderId(providers[0]?.id ?? '');
    }
  }, [activeProviderId, providers]);

  const activeProvider = useMemo(
    () => providers.find((provider) => provider.id === activeProviderId) ?? providers[0],
    [activeProviderId, providers],
  );
  const providerRules = activeProvider?.upstreamPrefixRules ?? [];
  const globalDisabled = disabled || !onUpdateGlobalRules;
  const providerDisabled = disabled || !activeProvider || !onUpdateProviderRules;

  const preview = useMemo(
    () =>
      resolveUpstreamPrefixPreview({
        modelId: previewModel,
        provider: activeProvider,
        globalRules: resolvedGlobalRules,
      }),
    [activeProvider, previewModel, resolvedGlobalRules],
  );

  const previewProtocolLabel = preview.protocol ? PROTOCOL_LABELS[preview.protocol] : null;
  const previewEndpoint = preview.protocol ? PROTOCOL_ENDPOINTS[preview.protocol] : null;

  function applyGlobalPreset(presetId: string) {
    const preset = UPSTREAM_PREFIX_RULE_PRESETS.find((item) => item.id === presetId);
    if (!preset || !onUpdateGlobalRules) return;
    onUpdateGlobalRules(cloneRules(preset.rules));
  }

  function copyGlobalRulesToProvider() {
    if (!activeProvider || !onUpdateProviderRules) return;
    onUpdateProviderRules(activeProvider.id, cloneRules(resolvedGlobalRules));
  }

  return (
    <section
      aria-label="模型前缀路由"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '12px 14px',
        borderRadius: 12,
        border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        background: 'var(--bg-overlay)',
        ...style,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-default)' }}>
          模型前缀路由
        </div>
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          上游协议设为「自动」时，按模型 ID 前缀选择协议。优先级：显式「上游协议」&gt; 当前 Provider
          覆盖规则 &gt; 全局规则 &gt; 内置映射 &gt; 默认 Chat Completions。
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-default)' }}>
            全局规则
            <span style={{ fontWeight: 400, color: 'var(--fg-muted)', marginLeft: 6 }}>
              {resolvedGlobalRules.length} 条
            </span>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
            <span style={{ color: 'var(--fg-muted)' }}>预设</span>
            <select
              value=""
              disabled={globalDisabled}
              onChange={(event) => applyGlobalPreset(event.target.value)}
              aria-label="载入全局规则预设"
              style={{ ...controlStyle, padding: '0.26rem 0.5rem' }}
            >
              <option value="">选择规则集…</option>
              {UPSTREAM_PREFIX_RULE_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <PrefixRulesList
          rules={resolvedGlobalRules}
          onChange={(next) => onUpdateGlobalRules?.(next)}
          disabled={globalDisabled}
          scopeLabel="全局"
          emptyHint="暂无全局规则：未命中前缀时继续使用内置映射 / 默认 Chat Completions。"
        />
      </div>

      <div
        aria-hidden="true"
        style={{ height: 1, background: 'var(--border-subtle, hsla(215, 18%, 50%, 0.12))' }}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-default)' }}>
              Provider 覆盖规则
            </span>
            <select
              value={activeProvider?.id ?? ''}
              disabled={providers.length === 0}
              onChange={(event) => setActiveProviderId(event.target.value)}
              aria-label="选择要编辑覆盖规则的 Provider"
              style={{ ...controlStyle, padding: '0.26rem 0.5rem', maxWidth: 220 }}
            >
              {providers.length === 0 ? <option value="">暂无 Provider</option> : null}
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}（{provider.type}）
                </option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={copyGlobalRulesToProvider}
              disabled={providerDisabled || resolvedGlobalRules.length === 0}
              style={{
                ...ghostButtonStyle,
                opacity: providerDisabled || resolvedGlobalRules.length === 0 ? 0.45 : 1,
              }}
            >
              复制全局规则
            </button>
            <button
              type="button"
              onClick={() => activeProvider && onUpdateProviderRules?.(activeProvider.id, [])}
              disabled={providerDisabled || providerRules.length === 0}
              style={{
                ...subtleButtonStyle,
                opacity: providerDisabled || providerRules.length === 0 ? 0.45 : 1,
              }}
            >
              清空覆盖
            </button>
          </div>
        </div>
        <div style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          覆盖规则整层优先于全局规则（不跨层比较前缀长度）；未命中覆盖规则时回退到全局规则。
        </div>
        <PrefixRulesList
          rules={providerRules}
          onChange={(next) => {
            if (activeProvider) onUpdateProviderRules?.(activeProvider.id, next);
          }}
          disabled={providerDisabled}
          scopeLabel={`${activeProvider?.name ?? 'Provider'} `}
          emptyHint="暂无覆盖规则：使用全局规则。"
        />
      </div>

      <div
        aria-hidden="true"
        style={{ height: 1, background: 'var(--border-subtle, hsla(215, 18%, 50%, 0.12))' }}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-default)' }}>解析预览</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            value={previewModel}
            onChange={(event) => setPreviewModel(event.target.value)}
            placeholder="输入模型 ID，如 claude-opus-4-0"
            aria-label="解析预览的模型 ID"
            spellCheck={false}
            style={{
              ...controlStyle,
              flex: '1 1 220px',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            }}
          />
          <div
            aria-live="polite"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              fontSize: 11,
              color: 'var(--fg-default)',
            }}
          >
            {previewProtocolLabel ? (
              <>
                <span
                  data-testid="upstream-prefix-preview-protocol"
                  style={{
                    padding: '2px 8px',
                    borderRadius: 999,
                    border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                    background: 'var(--bg-raised)',
                    fontWeight: 600,
                  }}
                >
                  {previewProtocolLabel}
                </span>
                {previewEndpoint ? (
                  <code style={{ fontSize: 10, color: 'var(--fg-muted)' }}>{previewEndpoint}</code>
                ) : null}
              </>
            ) : (
              <span style={{ color: 'var(--fg-muted)' }}>
                未命中前缀规则 → 继续使用内置映射 / 默认 Chat Completions
              </span>
            )}
          </div>
        </div>
        <div style={{ fontSize: 10, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          {preview.via === 'explicit'
            ? `显式「上游协议」最优先：${previewProtocolLabel ?? ''}`
            : preview.via === 'provider'
              ? `命中 Provider 覆盖规则「${preview.matchedPrefix ?? ''}」→ ${
                  previewProtocolLabel ?? ''
                }`
              : preview.via === 'global'
                ? `命中全局规则「${preview.matchedPrefix ?? ''}」→ ${previewProtocolLabel ?? ''}`
                : '未命中任何前缀规则；实际协议由内置插件 / 通用启发式决定。'}
          {activeProvider?.upstreamProtocol
            ? '（当前 Provider 已设置显式「上游协议」，前缀规则不会生效）'
            : ''}
        </div>
      </div>
    </section>
  );
}
