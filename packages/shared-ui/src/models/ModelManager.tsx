import type { CSSProperties, ChangeEvent, KeyboardEvent } from 'react';
import { useEffect, useState } from 'react';
import { tokens, color } from '../tokens.js';
import { compareModelsByName } from './model-picker-search.js';
import { UpstreamModelsPanel } from './UpstreamModelsPanel.js';
import type { UpstreamModelItem, UpstreamModelsResult } from './UpstreamModelsPanel.js';
import {
  BatchReasoningLevelPanel,
  ModelReasoningLevelCell,
  buildReasoningOptions,
  readDeclaredReasoningLevels,
} from './reasoning-level-picker.js';
import type { BatchReasoningTarget } from './reasoning-level-picker.js';

export interface AIModelConfigItem {
  id: string;
  label: string;
  enabled: boolean;
  autoCompactTargetRatio?: number;
  autoCompactThresholdRatio?: number;
  contextWindow?: number;
  contextWindowOverride?: number;
  inputPricePerMillion?: number;
  maxOutputTokens?: number;
  outputPricePerMillion?: number;
  supportsImageGeneration?: boolean;
  supportsImageGeneration4K?: boolean;
  supportsThinking?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  reasoningOptions?: { type: string; values?: string[] }[];
}

export interface AIProviderItem {
  id: string;
  name: string;
  defaultModels: AIModelConfigItem[];
}

export interface ProviderModelTestResult {
  ok: boolean;
  status: 'ok' | 'auth_error' | 'rate_limited' | 'timeout' | 'not_found' | 'error';
  message: string;
  latencyMs?: number;
}

export interface ModelManagerProps {
  provider: AIProviderItem;
  onToggleModel?: (providerId: string, modelId: string) => void;
  onAddModel?: (providerId: string, model: AIModelConfigItem) => void;
  onRemoveModel?: (providerId: string, modelId: string) => void;
  onUpdateModel?: (
    providerId: string,
    modelId: string,
    updates: Partial<AIModelConfigItem>,
  ) => void;
  /**
   * 连通性自检：对指定模型发起一次最小化上游调用，返回结构化结果。
   * 由消费方注入(走 web-client 的 `settings.testProvider`)。
   */
  onTestModel?: (providerId: string, modelId: string) => Promise<ProviderModelTestResult>;
  /**
   * 手动从 models.dev 同步内置模型目录。返回结构化结果用于按钮状态展示。
   * 由消费方注入（走 web-client 的 `settings.syncModelsCatalog`）。同步成功后
   * 通常还会触发一次 provider 列表重载，使新模型即时出现在表格里。
   */
  onSyncCatalog?: () => Promise<{
    ok: boolean;
    providerCount?: number;
    modelCount?: number;
    message?: string;
  }>;
  /**
   * 拉取「当前接口上游」实际暴露的模型列表(走 web-client 的 `settings.fetchUpstreamModels`)。
   * 返回结构化结果,由 ModelManager 渲染上游模型面板供勾选导入。
   */
  onFetchUpstreamModels?: (providerId: string) => Promise<UpstreamModelsResult>;
  /**
   * 把选中的上游模型批量加入当前 provider 的模型列表(走 provider 变更 + 保存链路)。
   */
  onImportUpstreamModels?: (providerId: string, models: UpstreamModelItem[]) => void;
  /**
   * 批量更新多个模型的字段(如「批量设置思考档位」),合并为**一次**保存。
   */
  onBatchUpdateModels?: (
    providerId: string,
    updates: Array<{ modelId: string; updates: Partial<AIModelConfigItem> }>,
  ) => void;
  style?: CSSProperties;
}

const MAX_COMPACTION_OUTPUT_RESERVE_TOKENS = 20_000;
const DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS = 13_000;
const MIN_AUTOMATIC_PRESERVE_RECENT_TOKENS = 10_000;
const MAX_AUTOMATIC_PRESERVE_RECENT_TOKENS = 40_000;
const CONTEXT_WINDOW_PRESETS = [
  { value: '', label: '自动（模型预设）' },
  { value: '272000', label: '272K' },
  { value: '400000', label: '400K' },
  { value: '1000000', label: '1M' },
] as const;

const cellStyle: CSSProperties = {
  padding: '0.6rem 0.75rem',
  fontSize: 12,
  color: 'var(--fg-default)',
  verticalAlign: 'middle',
};

const mutedStyle: CSSProperties = {
  ...cellStyle,
  color: 'var(--fg-muted)',
};

function formatContext(count: number | undefined): string {
  if (!count) return '—';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(0)}K`;
  return String(count);
}

function resolveEffectiveContextWindow(model: AIModelConfigItem): number | undefined {
  // 挡位是权威值：配置后直接生效（可高于模型预设），与网关解析口径一致。
  const override = model.contextWindowOverride;
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  return model.contextWindow;
}

function formatPrice(price: number | undefined): string {
  if (price === undefined) return '—';
  return `$${price.toFixed(2)}`;
}

function isCompactionRatio(value: number | undefined): value is number {
  return value !== undefined && value > 0 && value < 1;
}

function positiveTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined;
}

function formatCompactionTokens(value: number): string {
  return `${value.toLocaleString('zh-CN')} tokens`;
}

function buildAutoCompactEstimate(model: AIModelConfigItem) {
  const contextWindow = positiveTokenCount(resolveEffectiveContextWindow(model));
  const outputReserve = Math.min(
    positiveTokenCount(model.maxOutputTokens) ?? MAX_COMPACTION_OUTPUT_RESERVE_TOKENS,
    MAX_COMPACTION_OUTPUT_RESERVE_TOKENS,
  );
  const thresholdRatio = model.autoCompactThresholdRatio;
  const targetRatio = model.autoCompactTargetRatio;
  const unknown = '模型窗口未知，无法估算';
  // 与网关 `resolveCompactionThreshold` 同口径：触发点 = 窗口 − 预留余量，
  // 余量默认 `max(15%, 16K)`，且不小于输出预留。shared-ui 不依赖网关包，
  // 因此这几个常量在此内联；改动时必须与 `compaction-parity-contract.ts` 同步。
  const defaultBuffer =
    contextWindow === undefined
      ? undefined
      : Math.max(
          Math.max(Math.floor(contextWindow * 0.15), contextWindow >= 32_000 ? 16_000 : 0),
          outputReserve,
        );
  // 必须与网关 `resolveCompactionThreshold` **同构**：倍率乘在「可用请求预算」
  // （窗口 − 输出预留）上，再与「窗口 − 预留余量」取 min。把倍率直接乘在
  // 「窗口 − 余量」上会让展示值偏低（272K / 8K 输出 / 0.8 倍率下差 26K），
  // 用户会以为压缩比实际更早发生。
  const referenceThreshold =
    contextWindow === undefined || defaultBuffer === undefined
      ? undefined
      : Math.max(0, contextWindow - defaultBuffer);
  const trigger =
    contextWindow === undefined || referenceThreshold === undefined || defaultBuffer === undefined
      ? unknown
      : formatCompactionTokens(
          isCompactionRatio(thresholdRatio)
            ? Math.min(
                referenceThreshold,
                Math.floor(Math.max(0, contextWindow - outputReserve) * thresholdRatio),
              )
            : referenceThreshold,
        );
  const recentBudget = !isCompactionRatio(targetRatio)
    ? `${formatCompactionTokens(DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS)}（默认）`
    : contextWindow === undefined
      ? unknown
      : formatCompactionTokens(
          Math.max(
            MIN_AUTOMATIC_PRESERVE_RECENT_TOKENS,
            Math.min(MAX_AUTOMATIC_PRESERVE_RECENT_TOKENS, Math.floor(contextWindow * targetRatio)),
          ),
        );
  return { trigger, recentBudget };
}

function parseRatioInput(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
    return null;
  }

  return parsed;
}

function ContextWindowOverrideControl({
  model,
  onCommit,
}: {
  model: AIModelConfigItem;
  onCommit?: (value: number | undefined) => void;
}) {
  const override = model.contextWindowOverride;
  const presetValue = CONTEXT_WINDOW_PRESETS.some(
    ({ value }) => value !== '' && Number(value) === override,
  )
    ? String(override)
    : override === undefined
      ? ''
      : 'custom';
  const [customMode, setCustomMode] = useState(presetValue === 'custom');
  const [customDraft, setCustomDraft] = useState(override === undefined ? '' : String(override));

  useEffect(() => {
    setCustomMode(presetValue === 'custom');
    setCustomDraft(override === undefined ? '' : String(override));
  }, [override, presetValue]);

  return (
    <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
      <label style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
        快捷挡位
        <select
          aria-label={`${model.label} 上下文挡位`}
          value={customMode ? 'custom' : presetValue}
          disabled={!onCommit}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'custom') {
              setCustomMode(true);
              return;
            }
            setCustomMode(false);
            onCommit?.(value === '' ? undefined : Number(value));
          }}
          style={{
            display: 'block',
            marginTop: 4,
            width: '100%',
            background: 'var(--bg-raised)',
            border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
            borderRadius: 6,
            color: 'var(--fg-default)',
            fontSize: 11,
            padding: '0.3rem 0.4rem',
          }}
        >
          {CONTEXT_WINDOW_PRESETS.map((preset) => (
            <option key={preset.value || 'auto'} value={preset.value}>
              {preset.label}
            </option>
          ))}
          <option value="custom">自定义</option>
        </select>
      </label>
      {customMode ? (
        <input
          aria-label={`${model.label} 自定义上下文 token`}
          type="number"
          min={1024}
          step={1024}
          value={customDraft}
          onChange={(event) => setCustomDraft(event.target.value)}
          onBlur={() => {
            const value = Number(customDraft);
            if (Number.isFinite(value) && value >= 1024) {
              onCommit?.(Math.round(value));
            }
          }}
          placeholder="token 数"
          style={{
            width: '100%',
            boxSizing: 'border-box',
            background: 'var(--bg-raised)',
            border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
            borderRadius: 6,
            color: 'var(--fg-default)',
            fontSize: 11,
            padding: '0.3rem 0.4rem',
          }}
        />
      ) : null}
    </div>
  );
}

function CapabilityDot({ label }: { label: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        height: 18,
        padding: '0 6px',
        borderRadius: 999,
        border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        background: 'var(--bg-raised)',
        color: 'var(--fg-muted)',
        fontSize: 10,
        fontWeight: 600,
      }}
    >
      {label}
    </span>
  );
}

function ModelRatioInput({
  ariaLabel,
  onCommit,
  value,
}: {
  ariaLabel: string;
  onCommit?: (next: number | undefined) => void;
  value?: number;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));

  useEffect(() => {
    setDraft(value === undefined ? '' : String(value));
  }, [value]);

  const commit = () => {
    const parsed = parseRatioInput(draft);
    if (parsed === null) {
      setDraft(value === undefined ? '' : String(value));
      return;
    }

    const normalizedDraft = parsed === undefined ? '' : String(parsed);
    setDraft(normalizedDraft);
    if (parsed !== value) {
      onCommit?.(parsed);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.currentTarget.blur();
    }

    if (event.key === 'Escape') {
      setDraft(value === undefined ? '' : String(value));
      event.currentTarget.blur();
    }
  };

  return (
    <label
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        minWidth: 92,
      }}
    >
      <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>阈值倍率</span>
      <input
        aria-label={ariaLabel}
        type="number"
        inputMode="decimal"
        min={0.01}
        max={0.99}
        step={0.01}
        placeholder="不乘倍率"
        readOnly={!onCommit}
        value={draft}
        onBlur={commit}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        style={{
          background: 'var(--bg-raised)',
          border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
          borderRadius: 6,
          color: 'var(--fg-default)',
          fontSize: 12,
          padding: '0.35rem 0.55rem',
          width: '100%',
          boxSizing: 'border-box',
        }}
      />
    </label>
  );
}

function Toggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      title={enabled ? '禁用模型' : '启用模型'}
      style={{
        background: enabled ? 'var(--accent)' : 'var(--border-default, hsla(215, 18%, 50%, 0.12))',
        border: 'none',
        borderRadius: 12,
        width: 40,
        height: 22,
        cursor: 'pointer',
        position: 'relative',
        flexShrink: 0,
        transition: 'background 0.2s',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 3,
          left: enabled ? 21 : 3,
          width: 16,
          height: 16,
          borderRadius: '50%',
          background: color.fgOnAccent,
          transition: 'left 0.2s',
        }}
      />
    </button>
  );
}

export function ModelManager({
  provider,
  onToggleModel,
  onAddModel,
  onRemoveModel,
  onUpdateModel,
  onTestModel,
  onSyncCatalog,
  onFetchUpstreamModels,
  onImportUpstreamModels,
  onBatchUpdateModels,
  style,
}: ModelManagerProps) {
  const [newLabel, setNewLabel] = useState('');
  const [newId, setNewId] = useState('');
  // 自定义模型能力开关：自定义渠道/代理常需用户显式声明是否支持工具/视觉/思考。
  const [newSupportsTools, setNewSupportsTools] = useState(true);
  const [newSupportsVision, setNewSupportsVision] = useState(false);
  const [newSupportsThinking, setNewSupportsThinking] = useState(false);
  // 每个模型独立的自检状态：testing(进行中) / 结果(成功或失败原因)。
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, ProviderModelTestResult>>({});
  // 模型目录同步状态：进行中 / 结果提示（成功统计或失败原因）。
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ ok: boolean; message: string } | null>(null);
  // 上游模型列表拉取状态:进行中 + 结果(失败也以结构化结果交给面板渲染)。
  const [fetchingUpstream, setFetchingUpstream] = useState(false);
  const [upstreamResult, setUpstreamResult] = useState<UpstreamModelsResult | null>(null);
  // 模型搜索 + 折叠——模型数量多时仅渲染匹配项且默认折叠到前 N 个
  const [modelSearch, setModelSearch] = useState('');
  const [showAllModels, setShowAllModels] = useState(false);
  const COLLAPSE_THRESHOLD = 15;
  // 批量思考档位面板的展开状态。
  const [batchReasoningOpen, setBatchReasoningOpen] = useState(false);

  async function handleSyncCatalog() {
    if (!onSyncCatalog || syncing) return;
    setSyncing(true);
    setSyncNotice(null);
    try {
      const result = await onSyncCatalog();
      setSyncNotice(
        result.ok
          ? {
              ok: true,
              message: `已同步 ${result.providerCount ?? 0} 个提供商 · ${
                result.modelCount ?? 0
              } 个模型`,
            }
          : { ok: false, message: result.message ?? '同步失败' },
      );
    } catch (error) {
      setSyncNotice({
        ok: false,
        message: error instanceof Error ? error.message : '同步请求失败',
      });
    } finally {
      setSyncing(false);
    }
  }

  // 拉取当前接口的上游模型清单,结果交给面板渲染(失败也以结构化结果呈现)。
  async function handleFetchUpstreamModels() {
    if (!onFetchUpstreamModels || fetchingUpstream) return;
    setFetchingUpstream(true);
    setUpstreamResult(null);
    try {
      const result = await onFetchUpstreamModels(provider.id);
      setUpstreamResult(result);
    } catch (error) {
      setUpstreamResult({
        ok: false,
        status: 'error',
        message: error instanceof Error ? error.message : '拉取上游模型列表失败',
        models: [],
      });
    } finally {
      setFetchingUpstream(false);
    }
  }

  // 把面板里勾选的上游模型批量并入当前 provider,成功后收起面板。
  function handleImportUpstreamModels(models: UpstreamModelItem[]) {
    if (!onImportUpstreamModels || models.length === 0) return;
    onImportUpstreamModels(provider.id, models);
    setUpstreamResult(null);
  }

  // 批量应用思考档位:把目标模型列表合并为一次保存(复用 onBatchUpdateModels)。
  function handleBatchApplyReasoning(targets: BatchReasoningTarget[]) {
    if (!onBatchUpdateModels || targets.length === 0) return;
    onBatchUpdateModels(
      provider.id,
      targets.map((target) => ({
        modelId: target.modelId,
        updates: target.reasoningOptions
          ? { reasoningOptions: target.reasoningOptions }
          : { reasoningOptions: undefined },
      })),
    );
    setBatchReasoningOpen(false);
  }

  async function handleTestModel(modelId: string) {
    if (!onTestModel) return;
    setTesting((prev) => ({ ...prev, [modelId]: true }));
    setTestResults((prev) => {
      const next = { ...prev };
      delete next[modelId];
      return next;
    });
    try {
      const result = await onTestModel(provider.id, modelId);
      setTestResults((prev) => ({ ...prev, [modelId]: result }));
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [modelId]: {
          ok: false,
          status: 'error',
          message: error instanceof Error ? error.message : '自检请求失败',
        },
      }));
    } finally {
      setTesting((prev) => ({ ...prev, [modelId]: false }));
    }
  }

  function handleAddModel() {
    const trimmedId = newId.trim();
    const trimmedLabel = newLabel.trim();
    if (!trimmedId || !trimmedLabel) return;
    onAddModel?.(provider.id, {
      id: trimmedId,
      label: trimmedLabel,
      enabled: true,
      supportsTools: newSupportsTools,
      supportsVision: newSupportsVision,
      supportsThinking: newSupportsThinking,
    });
    setNewId('');
    setNewLabel('');
    setNewSupportsTools(true);
    setNewSupportsVision(false);
    setNewSupportsThinking(false);
  }

  const inputBase: CSSProperties = {
    background: 'var(--bg-overlay)',
    border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
    borderRadius: 6,
    color: 'var(--fg-default)',
    fontSize: 12,
    padding: '0.35rem 0.6rem',
    outline: 'none',
  };

  return (
    <div
      style={{
        background: 'var(--bg-overlay)',
        border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        borderRadius: 12,
        overflow: 'hidden',
        fontFamily: 'system-ui, sans-serif',
        ...style,
      }}
    >
      <div
        style={{
          padding: '1rem 1.5rem',
          borderBottom: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <h2 style={{ margin: 0, fontSize: 12, fontWeight: 600, color: 'var(--fg-default)' }}>
            {provider.name} — 模型
          </h2>
          {onSyncCatalog ||
          onFetchUpstreamModels ||
          (onUpdateModel && provider.defaultModels.length > 0) ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {onUpdateModel && provider.defaultModels.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setBatchReasoningOpen((value) => !value)}
                  title="批量为多个模型声明思考档位(一次保存生效)"
                  style={{
                    background: 'transparent',
                    border: batchReasoningOpen
                      ? '1px solid var(--accent)'
                      : '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                    borderRadius: 6,
                    color: batchReasoningOpen ? 'var(--accent)' : 'var(--fg-default)',
                    padding: '0.25rem 0.75rem',
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {batchReasoningOpen ? '收起批量档位' : '批量设置思考档位'}
                </button>
              ) : null}
              {onFetchUpstreamModels ? (
                <button
                  type="button"
                  onClick={() => void handleFetchUpstreamModels()}
                  disabled={fetchingUpstream}
                  title="拉取当前接口上游实际可用的模型列表,勾选后同步到当前提供商的模型配置"
                  style={{
                    background: 'transparent',
                    border: '1px solid var(--accent)',
                    borderRadius: 6,
                    color: 'var(--accent)',
                    padding: '0.25rem 0.75rem',
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: fetchingUpstream ? 'not-allowed' : 'pointer',
                    opacity: fetchingUpstream ? 0.6 : 1,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {fetchingUpstream ? '拉取中...' : '拉取上游模型'}
                </button>
              ) : null}
              {onSyncCatalog && syncNotice ? (
                <span
                  style={{
                    fontSize: 10,
                    lineHeight: 1.4,
                    color: syncNotice.ok ? 'var(--success)' : 'var(--danger)',
                  }}
                  title={syncNotice.message}
                >
                  {syncNotice.ok ? '✓ ' : '✕ '}
                  {syncNotice.message}
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void handleSyncCatalog()}
                disabled={syncing}
                title="从 models.dev 重新拉取内置模型目录（上下文长度、价格、能力等）并刷新列表"
                style={{
                  background: 'transparent',
                  border: '1px solid var(--accent)',
                  borderRadius: 6,
                  color: 'var(--accent)',
                  padding: '0.25rem 0.75rem',
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: syncing ? 'not-allowed' : 'pointer',
                  opacity: syncing ? 0.6 : 1,
                  whiteSpace: 'nowrap',
                }}
              >
                {syncing ? '同步中…' : '同步模型目录'}
              </button>
            </div>
          ) : null}
        </div>
        <div
          style={{
            marginTop: tokens.spacing.sm,
            padding: `${tokens.spacing.sm}px ${tokens.spacing.md}px`,
            borderRadius: tokens.radius.md,
            border: `1px solid ${tokens.color.borderSubtle}`,
            background: tokens.color.surface2,
            display: 'grid',
            gap: tokens.spacing.xs,
          }}
        >
          <div
            style={{
              fontSize: 12,
              fontWeight: 500,
              color: tokens.color.text,
            }}
          >
            自动压缩会按模型上下文预算判断，而不是按固定消息条数触发。
          </div>
          <div style={{ fontSize: 11, color: tokens.color.muted, lineHeight: 1.5 }}>
            估算阈值为模型窗口减去预留余量（默认 max(15%, 16K)，且不小于输出预留），再乘以已设置的
            阈值倍率。服务端「压缩预留余量」设置、运行时发现的窗口上限或覆盖配置可能改变实际触发阈值。
          </div>
        </div>
      </div>

      {upstreamResult ? (
        <div style={{ padding: `0 ${tokens.spacing.xl}px ${tokens.spacing.lg}px` }}>
          <UpstreamModelsPanel
            result={upstreamResult}
            existingModels={provider.defaultModels}
            importing={false}
            onImport={handleImportUpstreamModels}
            onClose={() => setUpstreamResult(null)}
          />
        </div>
      ) : null}

      {onBatchUpdateModels && batchReasoningOpen && provider.defaultModels.length > 0 ? (
        <div style={{ padding: `0 ${tokens.spacing.xl}px` }}>
          <BatchReasoningLevelPanel
            models={provider.defaultModels.map((model) => ({
              id: model.id,
              label: model.label,
              supportsThinking: model.supportsThinking === true,
              levels: readDeclaredReasoningLevels(model.reasoningOptions),
            }))}
            onApply={(targets) => {
              handleBatchApplyReasoning(targets);
            }}
            onClose={() => setBatchReasoningOpen(false)}
          />
        </div>
      ) : null}

      {provider.defaultModels.length === 0 ? (
        <div
          style={{
            padding: '2rem',
            textAlign: 'center',
            color: 'var(--fg-muted)',
            fontSize: 12,
          }}
        >
          暂无模型配置。
        </div>
      ) : (
        (() => {
          // 表格行按模型名称统一降序展示（与聊天选择器 / 设置下拉一致）。
          const sortedModels = provider.defaultModels.toSorted(compareModelsByName);
          // 搜索过滤
          const search = modelSearch.trim().toLowerCase();
          const filteredModels = search
            ? sortedModels.filter(
                (model) =>
                  model.label.toLowerCase().includes(search) ||
                  model.id.toLowerCase().includes(search),
              )
            : sortedModels;
          // 折叠逻辑：超过阈值时默认仅显示前 COLLAPSE_THRESHOLD 个
          const shouldCollapse =
            !showAllModels && !search && filteredModels.length > COLLAPSE_THRESHOLD;
          const visibleModels = shouldCollapse
            ? filteredModels.slice(0, COLLAPSE_THRESHOLD)
            : filteredModels;
          return (
            <>
              {/* 搜索栏——仅当模型总数超过阈值时显示 */}
              {sortedModels.length > COLLAPSE_THRESHOLD ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    height: 30,
                    margin: '0 1.5rem',
                    marginTop: 10,
                    borderRadius: 8,
                    border:
                      '1px solid var(--border-subtle, var(--border-default, hsla(215, 18%, 50%, 0.12)))',
                    background: 'var(--bg-raised)',
                    padding: '0 9px',
                  }}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    style={{ color: 'var(--fg-muted)', flexShrink: 0 }}
                  >
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.3-4.3" />
                  </svg>
                  <input
                    value={modelSearch}
                    onChange={(event) => {
                      setModelSearch(event.target.value);
                      setShowAllModels(false);
                    }}
                    placeholder={`搜索 ${sortedModels.length} 个模型…`}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      color: 'var(--fg-default)',
                      fontSize: 11,
                    }}
                  />
                  {modelSearch ? (
                    <button
                      type="button"
                      onClick={() => setModelSearch('')}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--fg-muted)',
                        cursor: 'pointer',
                        fontSize: 11,
                        padding: 0,
                      }}
                    >
                      清除
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div style={{ overflowX: 'auto', marginTop: 10 }}>
                <table style={{ width: '100%', minWidth: 1020, borderCollapse: 'collapse' }}>
                  <thead>
                    <tr
                      style={{
                        borderBottom: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                      }}
                    >
                      {[
                        '模型',
                        '上下文',
                        '输出',
                        '输入 $/M',
                        '输出 $/M',
                        '自动压缩',
                        '思考档位',
                        '4K',
                        '已启用',
                        '检测',
                        '',
                      ].map((h) => (
                        <th
                          key={h}
                          style={{
                            ...mutedStyle,
                            fontWeight: 500,
                            textAlign: 'left',
                            fontSize: 12,
                          }}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleModels.map((model, idx) => (
                      <tr
                        key={model.id}
                        style={{
                          borderBottom:
                            idx < visibleModels.length - 1
                              ? '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))'
                              : 'none',
                          opacity: model.enabled ? 1 : 0.5,
                        }}
                      >
                        <td style={cellStyle}>
                          <div style={{ fontWeight: 500 }}>{model.label}</div>
                          <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 1 }}>
                            {model.id}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                            {model.supportsImageGeneration &&
                            model.supportsImageGeneration4K === true ? (
                              <CapabilityDot label="4K" />
                            ) : null}
                            {onUpdateModel ? (
                              <>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 10,
                                    color: 'var(--fg-muted)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={model.supportsTools === true}
                                    onChange={(event) =>
                                      onUpdateModel(provider.id, model.id, {
                                        supportsTools: event.target.checked,
                                      })
                                    }
                                  />
                                  工具
                                </label>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 10,
                                    color: 'var(--fg-muted)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={model.supportsVision === true}
                                    onChange={(event) =>
                                      onUpdateModel(provider.id, model.id, {
                                        supportsVision: event.target.checked,
                                      })
                                    }
                                  />
                                  视觉
                                </label>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 10,
                                    color: 'var(--fg-muted)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={model.supportsThinking === true}
                                    onChange={(event) =>
                                      onUpdateModel(provider.id, model.id, {
                                        supportsThinking: event.target.checked,
                                      })
                                    }
                                  />
                                  思考
                                </label>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 10,
                                    color: 'var(--fg-muted)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={model.supportsImageGeneration === true}
                                    onChange={(event) => {
                                      const enabled = event.target.checked;
                                      onUpdateModel(provider.id, model.id, {
                                        supportsImageGeneration: enabled,
                                        // 关闭生图时一并清掉 4K 子能力，避免残留无效状态。
                                        ...(enabled ? {} : { supportsImageGeneration4K: false }),
                                      });
                                    }}
                                  />
                                  生图
                                </label>
                              </>
                            ) : (
                              <>
                                {model.supportsImageGeneration ? (
                                  <CapabilityDot label="生图" />
                                ) : null}
                                {model.supportsTools ? <CapabilityDot label="工具" /> : null}
                                {model.supportsVision ? <CapabilityDot label="视觉" /> : null}
                                {model.supportsThinking ? <CapabilityDot label="思考" /> : null}
                              </>
                            )}
                          </div>
                        </td>
                        <td style={cellStyle}>
                          <div style={mutedStyle}>
                            {formatContext(resolveEffectiveContextWindow(model))}
                          </div>
                          {model.contextWindowOverride !== undefined &&
                          model.contextWindow !== undefined ? (
                            <div style={{ fontSize: 10, color: 'var(--fg-subtle)' }}>
                              模型预设 {formatContext(model.contextWindow)}
                            </div>
                          ) : null}
                          <ContextWindowOverrideControl
                            model={model}
                            onCommit={
                              onUpdateModel
                                ? (value) =>
                                    onUpdateModel(provider.id, model.id, {
                                      contextWindowOverride: value,
                                    })
                                : undefined
                            }
                          />
                        </td>
                        <td style={mutedStyle}>{formatContext(model.maxOutputTokens)}</td>
                        <td style={mutedStyle}>{formatPrice(model.inputPricePerMillion)}</td>
                        <td style={mutedStyle}>{formatPrice(model.outputPricePerMillion)}</td>
                        <td style={cellStyle}>
                          {(() => {
                            const { trigger, recentBudget } = buildAutoCompactEstimate(model);

                            return (
                              <>
                                <div
                                  style={{
                                    display: 'flex',
                                    gap: 8,
                                    flexWrap: 'wrap',
                                    alignItems: 'flex-end',
                                  }}
                                >
                                  <ModelRatioInput
                                    ariaLabel={`${model.label} 自动压缩阈值倍率`}
                                    value={model.autoCompactThresholdRatio}
                                    onCommit={
                                      onUpdateModel
                                        ? (nextValue) => {
                                            onUpdateModel(provider.id, model.id, {
                                              autoCompactThresholdRatio: nextValue,
                                            });
                                          }
                                        : undefined
                                    }
                                  />
                                </div>
                                <div
                                  style={{
                                    marginTop: tokens.spacing.xs,
                                    fontSize: 10,
                                    color: tokens.color.muted,
                                    lineHeight: 1.45,
                                  }}
                                >
                                  <div>估算触发阈值：{trigger}</div>
                                  <div>近期原文保留预算：{recentBudget}</div>
                                </div>
                              </>
                            );
                          })()}
                        </td>
                        <td style={cellStyle}>
                          {onUpdateModel ? (
                            <ModelReasoningLevelCell
                              levels={readDeclaredReasoningLevels(model.reasoningOptions)}
                              supportsThinking={model.supportsThinking}
                              disabled={!onUpdateModel}
                              onChange={(nextLevels) =>
                                onUpdateModel(provider.id, model.id, {
                                  reasoningOptions: buildReasoningOptions(nextLevels),
                                })
                              }
                            />
                          ) : (
                            <span style={{ ...mutedStyle, fontSize: 11 }}>
                              {(() => {
                                const levels = readDeclaredReasoningLevels(model.reasoningOptions);
                                return model.supportsThinking
                                  ? `思考 · ${levels.length === 0 ? '自动' : levels.join('/')}`
                                  : '—';
                              })()}
                            </span>
                          )}
                        </td>
                        <td style={cellStyle}>
                          {model.supportsImageGeneration ? (
                            <label
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                fontSize: 11,
                                color: 'var(--fg-muted)',
                                cursor: onUpdateModel ? 'pointer' : 'default',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={model.supportsImageGeneration4K === true}
                                disabled={!onUpdateModel}
                                onChange={(event) =>
                                  onUpdateModel?.(provider.id, model.id, {
                                    supportsImageGeneration4K: event.target.checked,
                                  })
                                }
                              />
                              <span>支持 4K</span>
                            </label>
                          ) : null}
                        </td>
                        <td style={cellStyle}>
                          <Toggle
                            enabled={model.enabled}
                            onToggle={() => onToggleModel?.(provider.id, model.id)}
                          />
                        </td>
                        <td style={cellStyle}>
                          {(() => {
                            const isTesting = testing[model.id] === true;
                            const result = testResults[model.id];
                            const statusColor = result
                              ? result.ok
                                ? 'var(--success)'
                                : result.status === 'rate_limited'
                                  ? 'var(--warning)'
                                  : 'var(--danger)'
                              : 'var(--fg-muted)';
                            return (
                              <div
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                  minWidth: 132,
                                }}
                              >
                                <button
                                  type="button"
                                  onClick={() => void handleTestModel(model.id)}
                                  disabled={!onTestModel || isTesting}
                                  title="对该模型发起一次最小化上游调用，检查是否配置正确且可用"
                                  style={{
                                    background: 'transparent',
                                    border: '1px solid var(--accent)',
                                    borderRadius: 6,
                                    color: 'var(--accent)',
                                    padding: '0.2rem 0.6rem',
                                    fontSize: 12,
                                    cursor: !onTestModel || isTesting ? 'not-allowed' : 'pointer',
                                    opacity: !onTestModel || isTesting ? 0.6 : 1,
                                    fontWeight: 500,
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {isTesting ? '检测中…' : '检测连接'}
                                </button>
                                {result ? (
                                  <span
                                    style={{
                                      fontSize: 10,
                                      lineHeight: 1.4,
                                      color: statusColor,
                                    }}
                                    title={result.message}
                                  >
                                    {result.ok ? '✓ ' : '✕ '}
                                    {result.message.length > 28
                                      ? `${result.message.slice(0, 28)}…`
                                      : result.message}
                                  </span>
                                ) : null}
                              </div>
                            );
                          })()}
                        </td>
                        <td style={cellStyle}>
                          <button
                            type="button"
                            onClick={() => onRemoveModel?.(provider.id, model.id)}
                            disabled={!onRemoveModel}
                            style={{
                              background: 'transparent',
                              border: '1px solid var(--fg-subtle)',
                              borderRadius: 6,
                              color: color.danger,
                              padding: '0.2rem 0.5rem',
                              fontSize: 12,
                              cursor: onRemoveModel ? 'pointer' : 'not-allowed',
                              opacity: onRemoveModel ? 1 : 0.5,
                            }}
                          >
                            移除
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {shouldCollapse ? (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      padding: '0.75rem 1.5rem',
                      borderTop: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                    }}
                  >
                    <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                      已显示前 {COLLAPSE_THRESHOLD} 个，还有{' '}
                      {filteredModels.length - COLLAPSE_THRESHOLD} 个模型被折叠
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowAllModels(true)}
                      style={{
                        background: 'transparent',
                        border: '1px solid var(--accent)',
                        borderRadius: 6,
                        color: 'var(--accent)',
                        padding: '0.25rem 0.75rem',
                        fontSize: 11,
                        fontWeight: 500,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      展开全部
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          );
        })()
      )}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '1rem 1.5rem',
          borderTop: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        }}
      >
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.45 }}>
          添加模型：填写上游 model id
          与显示名。自定义渠道/中转请按实际上游能力勾选工具、视觉、思考。
        </div>
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            flexWrap: 'wrap',
          }}
        >
          <input
            type="text"
            placeholder="模型 ID（如 gpt-4o / claude-sonnet-4-0）"
            value={newId}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setNewId(e.target.value)}
            style={{ ...inputBase, width: 220 }}
          />
          <input
            type="text"
            placeholder="显示名称"
            value={newLabel}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setNewLabel(e.target.value)}
            style={{ ...inputBase, flex: 1, minWidth: 120 }}
          />
          <button
            type="button"
            onClick={handleAddModel}
            disabled={!onAddModel || !newId.trim() || !newLabel.trim()}
            style={{
              background:
                onAddModel && newId.trim() && newLabel.trim()
                  ? 'var(--accent)'
                  : 'var(--border-default, hsla(215, 18%, 50%, 0.12))',
              color: color.fgOnAccent,
              border: 'none',
              borderRadius: 6,
              padding: '0.35rem 0.9rem',
              fontSize: 12,
              cursor: onAddModel && newId.trim() && newLabel.trim() ? 'pointer' : 'not-allowed',
              fontWeight: 500,
            }}
          >
            + 添加模型
          </button>
        </div>
        <div
          style={{
            display: 'flex',
            gap: 14,
            alignItems: 'center',
            flexWrap: 'wrap',
            fontSize: 11,
            color: 'var(--fg-muted)',
          }}
        >
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={newSupportsTools}
              onChange={(e) => setNewSupportsTools(e.target.checked)}
            />
            工具调用
          </label>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={newSupportsVision}
              onChange={(e) => setNewSupportsVision(e.target.checked)}
            />
            视觉
          </label>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={newSupportsThinking}
              onChange={(e) => setNewSupportsThinking(e.target.checked)}
            />
            思考
          </label>
        </div>
      </div>
    </div>
  );
}
