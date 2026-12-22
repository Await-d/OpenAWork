import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { confirmAction } from '@openAwork/shared-ui';
import {
  createCompareClient,
  createRandomUuid,
  type CompareCandidateResultView,
  type CompareLimitsView,
  type CompareModelOptionView,
  type CompareRunView,
  type CompetitionPermissionModeView,
  type CompetitionRecordView,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import { CompetitionPanel } from './CompetitionPanel.js';
import {
  COMPETITION_DEFAULT_TIMEOUT_MS,
  COMPETITION_PERMISSION_LABELS,
} from './competition-page-model.js';
import { compareCandidateKey, diffCompareTextLines } from './compare-diff.js';
import './compare-page.css';

const DEFAULT_LIMITS: CompareLimitsView = {
  maxCandidates: 4,
  maxOutputTokens: 4096,
  maxTimeoutMs: 120000,
  defaultMaxCostUsd: 2,
  competitionMaxCandidates: 4,
  competitionDefaultTimeoutMs: COMPETITION_DEFAULT_TIMEOUT_MS,
  competitionMaxTimeoutMs: 3_600_000,
  competitionMaxActivePerUser: 2,
};

const STATUS_LABELS: Record<CompareCandidateResultView['status'], string> = {
  ok: '完成',
  error: '失败',
  timeout: '超时',
  cancelled: '已取消',
};

function formatUsd(value: number | null): string {
  if (value === null) return '未知';
  return `$${value.toFixed(4)}`;
}

function upsertCompetitionHistory(
  previous: CompetitionRecordView[],
  next: CompetitionRecordView,
): CompetitionRecordView[] {
  return [next, ...previous.filter((item) => item.id !== next.id)].slice(0, 10);
}

async function runCompareAction(ctx: {
  setRunning: (running: boolean) => void;
  setError: (message: string | null) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setRunning(true);
  ctx.setError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.setError(error instanceof Error ? error.message : String(error));
  } finally {
    ctx.setRunning(false);
  }
}

function CompareResultCard({
  candidate,
  referenceText,
}: {
  candidate: CompareCandidateResultView;
  referenceText: string | null;
}) {
  const isReference =
    referenceText !== null && candidate.status === 'ok' && candidate.text === referenceText;
  const diff = useMemo(() => {
    if (candidate.status !== 'ok' || candidate.text === null) return null;
    if (referenceText === null || candidate.text === referenceText) return null;
    return diffCompareTextLines(referenceText, candidate.text);
  }, [candidate.status, candidate.text, referenceText]);

  return (
    <article className="compare-card" data-status={candidate.status}>
      <header className="compare-card__head">
        <div className="compare-card__title">
          <strong>{candidate.modelLabel ?? candidate.modelId}</strong>
          <span>{candidate.providerName ?? candidate.providerId}</span>
        </div>
        <span className="compare-status" data-status={candidate.status}>
          {STATUS_LABELS[candidate.status]}
        </span>
      </header>
      <div className="compare-card__stats">
        <span>耗时 {candidate.durationMs}ms</span>
        <span>
          token {candidate.inputTokens} / {candidate.outputTokens}
          {candidate.tokensEstimated ? '（估算）' : ''}
        </span>
        <span>成本 {formatUsd(candidate.costUsd)}</span>
        {candidate.estimatedCostUsd !== null ? (
          <span>预估上限 {formatUsd(candidate.estimatedCostUsd)}</span>
        ) : null}
      </div>
      {candidate.status !== 'ok' ? (
        <p className="compare-card__error">{candidate.error ?? '调用失败'}</p>
      ) : diff ? (
        <pre className="compare-card__text compare-card__text--diff" aria-label="差异高亮">
          {diff.map((line, index) => (
            <span
              key={`${index}-${line.kind}`}
              className={`compare-diff-line compare-diff-line--${line.kind}`}
            >
              {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
              {line.text}
              {'\n'}
            </span>
          ))}
        </pre>
      ) : (
        <pre className="compare-card__text" aria-label="模型输出">
          {candidate.text ?? ''}
        </pre>
      )}
      {isReference && candidate.text !== null ? (
        <span className="compare-card__reference">基准输出</span>
      ) : null}
    </article>
  );
}

function CompareResultPanel({ run }: { run: CompareRunView }) {
  const firstOk = run.candidates.find(
    (candidate) => candidate.status === 'ok' && candidate.text !== null,
  );
  const referenceText = firstOk?.text ?? null;
  return (
    <section className="compare-results" aria-label="对比结果">
      <div className="compare-results__summary">
        <span>总耗时 {run.totalDurationMs}ms</span>
        <span>预估成本 {formatUsd(run.estimatedTotalCostUsd)}</span>
        <span>实际成本 {formatUsd(run.actualTotalCostUsd)}</span>
        <span>成本上限 {formatUsd(run.maxCostUsd)}</span>
        {!run.costEstimateComplete ? <span>部分模型缺少价格，成本预估不完整</span> : null}
      </div>
      <p className="compare-results__note">{run.note}</p>
      <div className="compare-grid">
        {run.candidates.map((candidate) => (
          <CompareResultCard
            key={`${candidate.providerId}:${candidate.modelId}`}
            candidate={candidate}
            referenceText={referenceText}
          />
        ))}
      </div>
    </section>
  );
}

export default function ComparePage() {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const accessToken = useAuthStore((state) => state.accessToken);
  const client = useMemo(() => createCompareClient(gatewayUrl), [gatewayUrl]);
  const [models, setModels] = useState<CompareModelOptionView[]>([]);
  const [limits, setLimits] = useState<CompareLimitsView>(DEFAULT_LIMITS);
  const [loadingModels, setLoadingModels] = useState(true);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [prompt, setPrompt] = useState('');
  const [system, setSystem] = useState('');
  const [maxCostUsd, setMaxCostUsd] = useState(String(DEFAULT_LIMITS.defaultMaxCostUsd));
  const [timeoutMs, setTimeoutMs] = useState('30000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('1024');
  const [temperature, setTemperature] = useState('1');
  const [running, setRunning] = useState(false);
  const [pendingRunId, setPendingRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CompareRunView | null>(null);
  const [mode, setMode] = useState<'readonly' | 'competition'>('readonly');
  const [repoRoot, setRepoRoot] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [competitionTimeoutMs, setCompetitionTimeoutMs] = useState(
    String(COMPETITION_DEFAULT_TIMEOUT_MS),
  );
  const [competitionMaxCostUsd, setCompetitionMaxCostUsd] = useState('');
  const [cleanupOnCancel, setCleanupOnCancel] = useState(true);
  const [permissionMode, setPermissionMode] = useState<CompetitionPermissionModeView>('yolo');
  const [competition, setCompetition] = useState<CompetitionRecordView | null>(null);
  const [competitionHistory, setCompetitionHistory] = useState<CompetitionRecordView[]>([]);
  const initializedSelectionRef = useRef(false);

  useEffect(() => {
    if (!accessToken) {
      setLoadingModels(false);
      setError('登录已失效，请重新登录。');
      return;
    }
    const controller = new AbortController();
    setLoadingModels(true);
    void client
      .listModels(accessToken, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setModels(data.models);
        setLimits(data.limits);
        setMaxCostUsd(String(data.limits.defaultMaxCostUsd));
        setCompetitionTimeoutMs(String(data.limits.competitionDefaultTimeoutMs));
        if (!initializedSelectionRef.current) {
          initializedSelectionRef.current = true;
          setSelectedKeys(new Set(data.models.slice(0, 2).map(compareCandidateKey)));
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '读取模型列表失败。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingModels(false);
      });
    return () => controller.abort();
  }, [accessToken, client]);

  const selectedModels = useMemo(
    () => models.filter((model) => selectedKeys.has(compareCandidateKey(model))),
    [models, selectedKeys],
  );
  const maxCandidates =
    mode === 'competition' ? limits.competitionMaxCandidates : limits.maxCandidates;
  const competitionActive = competition?.status === 'running';
  const busy = running || competitionActive;

  const toggleModel = useCallback(
    (model: CompareModelOptionView) => {
      const key = compareCandidateKey(model);
      setSelectedKeys((previous) => {
        const next = new Set(previous);
        if (next.has(key)) {
          next.delete(key);
        } else if (next.size < maxCandidates) {
          next.add(key);
        }
        return next;
      });
    },
    [maxCandidates],
  );

  useEffect(() => {
    if (!accessToken || mode !== 'competition') return;
    const controller = new AbortController();
    void client
      .listCompetitions(accessToken, 10, { signal: controller.signal })
      .then((items) => {
        if (controller.signal.aborted) return;
        setCompetitionHistory(items);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [accessToken, client, mode]);

  const activeCompetitionId = competitionActive ? competition.id : null;
  useEffect(() => {
    if (!accessToken || !activeCompetitionId) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void client
        .getCompetition(accessToken, activeCompetitionId, { signal: controller.signal })
        .then((next) => {
          if (controller.signal.aborted) return;
          setCompetition(next);
          if (next.status !== 'running') {
            setCompetitionHistory((previous) => upsertCompetitionHistory(previous, next));
          }
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : '读取隔离竞赛进度失败。');
        });
    }, 1200);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [accessToken, activeCompetitionId, client]);

  const submitRun = useCallback(async () => {
    if (!accessToken || running) return;
    if (prompt.trim().length === 0) {
      setError('请输入要对比的 prompt。');
      return;
    }
    if (selectedModels.length === 0) {
      setError('至少选择一个模型候选。');
      return;
    }
    const parsedMaxCost = Number(maxCostUsd);
    const parsedTimeout = Number(timeoutMs);
    const parsedMaxOutput = Number(maxOutputTokens);
    const parsedTemperature = Number(temperature);
    if (!Number.isFinite(parsedMaxCost) || parsedMaxCost <= 0) {
      setError('成本上限必须是正数（USD）。');
      return;
    }
    const runId = createRandomUuid();
    setPendingRunId(runId);
    setResult(null);
    await runCompareAction({
      setRunning,
      setError,
      run: async () => {
        const run = await client.run(accessToken, {
          runId,
          prompt,
          ...(system.trim().length > 0 ? { system } : {}),
          candidates: selectedModels.map((model) => ({
            providerId: model.providerId,
            modelId: model.modelId,
          })),
          ...(Number.isFinite(parsedTemperature) ? { temperature: parsedTemperature } : {}),
          ...(Number.isFinite(parsedMaxOutput) && parsedMaxOutput > 0
            ? { maxOutputTokens: Math.floor(parsedMaxOutput) }
            : {}),
          ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
            ? { timeoutMs: Math.floor(parsedTimeout) }
            : {}),
          maxCostUsd: parsedMaxCost,
        });
        setResult(run);
      },
    });
    setPendingRunId(null);
  }, [
    accessToken,
    client,
    maxCostUsd,
    maxOutputTokens,
    pendingRunId,
    prompt,
    running,
    selectedModels,
    system,
    temperature,
    timeoutMs,
  ]);

  const cancelRun = useCallback(() => {
    if (!accessToken || !pendingRunId) return;
    void client
      .cancel(accessToken, pendingRunId)
      .then((outcome) => {
        if (!outcome.cancelled) {
          setError('对比任务已结束或不存在，无需取消。');
        }
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '取消对比失败。');
      });
  }, [accessToken, client, pendingRunId]);

  const submitCompetition = useCallback(async () => {
    if (!accessToken || running || competitionActive) return;
    if (prompt.trim().length === 0) {
      setError('请输入要交给候选模型的任务描述。');
      return;
    }
    if (selectedModels.length === 0) {
      setError('至少选择一个模型候选。');
      return;
    }
    const trimmedRepoRoot = repoRoot.trim();
    if (!trimmedRepoRoot.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(trimmedRepoRoot)) {
      setError('请输入源 Git 仓库的绝对路径（repoRoot）。');
      return;
    }
    const parsedTimeout = Number(competitionTimeoutMs);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout < 1000) {
      setError('单候选超时必须是不少于 1000ms 的数字。');
      return;
    }
    const trimmedMaxCost = competitionMaxCostUsd.trim();
    const parsedMaxCost = trimmedMaxCost.length > 0 ? Number(trimmedMaxCost) : null;
    if (parsedMaxCost !== null && (!Number.isFinite(parsedMaxCost) || parsedMaxCost <= 0)) {
      setError('成本预算必须是正数（留空表示不限）。');
      return;
    }
    await runCompareAction({
      setRunning,
      setError,
      run: async () => {
        const started = await client.startCompetition(accessToken, {
          repoRoot: trimmedRepoRoot,
          prompt,
          ...(system.trim().length > 0 ? { system } : {}),
          candidates: selectedModels.map((model) => ({
            providerId: model.providerId,
            modelId: model.modelId,
          })),
          ...(baseRef.trim().length > 0 ? { baseRef: baseRef.trim() } : {}),
          timeoutMs: Math.floor(parsedTimeout),
          ...(parsedMaxCost !== null ? { maxCostUsd: parsedMaxCost } : {}),
          cleanupOnCancel,
          permissionMode,
        });
        setCompetition(started);
        setCompetitionHistory((previous) => upsertCompetitionHistory(previous, started));
      },
    });
  }, [
    accessToken,
    baseRef,
    cleanupOnCancel,
    client,
    competitionActive,
    competitionMaxCostUsd,
    competitionTimeoutMs,
    permissionMode,
    prompt,
    repoRoot,
    running,
    selectedModels,
    system,
  ]);

  const cancelCompetition = useCallback(() => {
    if (!accessToken || !competition) return;
    void client
      .cancelCompetition(accessToken, competition.id)
      .then((outcome) => {
        setCompetition(outcome.competition);
        setCompetitionHistory((previous) =>
          upsertCompetitionHistory(previous, outcome.competition),
        );
        if (!outcome.cancelled) {
          setError('隔离竞赛已结束，无需取消。');
        }
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '取消隔离竞赛失败。');
      });
  }, [accessToken, client, competition]);

  const chooseCompetition = useCallback(
    async (candidateId: string, cleanupUnselected: boolean) => {
      if (!accessToken || !competition || competition.status === 'running' || running) return;
      const candidate = competition.candidates.find((item) => item.id === candidateId);
      const confirmed = await confirmAction({
        title: '选优并合并到主仓库',
        description:
          '将把该候选的改动提交到其分支并合并回主仓库；主仓库有未提交改动或发生冲突时会被拒绝。',
        detail: `${candidate?.modelLabel ?? candidate?.modelId ?? candidateId} · ${candidate?.branch ?? ''}`,
        confirmLabel: '合并',
      });
      if (!confirmed) return;
      await runCompareAction({
        setRunning,
        setError,
        run: async () => {
          const outcome = await client.chooseCompetition(accessToken, competition.id, {
            candidateId,
            cleanupUnselected,
          });
          setCompetition(outcome.competition);
          setCompetitionHistory((previous) =>
            upsertCompetitionHistory(previous, outcome.competition),
          );
          if (outcome.errors.length > 0) {
            setError(
              `已合并，但部分 worktree 清理失败：${outcome.errors
                .map((entry) => `${entry.candidateId}: ${entry.error}`)
                .join('；')}`,
            );
          }
        },
      });
    },
    [accessToken, client, competition, running],
  );

  const cleanupCompetition = useCallback(async () => {
    if (!accessToken || !competition || competition.status === 'running' || running) return;
    const confirmed = await confirmAction({
      title: '清理未选中的 worktree',
      description:
        '将强制移除未选中候选的 worktree 并删除对应分支；已选中的候选会保留（未选优时清理全部候选）。',
      detail: competition.repoRoot,
      confirmLabel: '清理',
      tone: 'danger',
    });
    if (!confirmed) return;
    await runCompareAction({
      setRunning,
      setError,
      run: async () => {
        const outcome = await client.cleanupCompetition(accessToken, competition.id, {});
        setCompetition(outcome.competition);
        setCompetitionHistory((previous) =>
          upsertCompetitionHistory(previous, outcome.competition),
        );
        if (outcome.errors.length > 0) {
          setError(
            `部分 worktree 清理失败：${outcome.errors
              .map((entry) => `${entry.candidateId}: ${entry.error}`)
              .join('；')}`,
          );
        }
      },
    });
  }, [accessToken, client, competition, running]);

  return (
    <div className="compare-page">
      <header className="page-header">
        <div>
          <h1 className="page-title">模型对比</h1>
          <p className="compare-subtitle">
            {mode === 'readonly'
              ? '同一 prompt 并发调用多个模型并排比较；只读，不写工作区、不调用工具。'
              : '同一任务在多个独立 git worktree / 会话中并发执行，产出各自 diff；人工选优后合并回主仓库，未选中的 worktree 可一键清理。'}
          </p>
          <div className="compare-mode-tabs" role="tablist" aria-label="对比模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'readonly'}
              className="compare-mode-tab"
              data-active={mode === 'readonly'}
              onClick={() => setMode('readonly')}
              disabled={busy}
            >
              只读对比
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'competition'}
              className="compare-mode-tab"
              data-active={mode === 'competition'}
              onClick={() => setMode('competition')}
              disabled={busy}
            >
              隔离竞赛
            </button>
          </div>
        </div>
      </header>

      <section className="compare-form">
        <div className="compare-field">
          <label htmlFor="compare-prompt">Prompt</label>
          <textarea
            id="compare-prompt"
            rows={6}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={
              mode === 'competition'
                ? '输入要在各隔离 worktree 中执行的同一任务…'
                : '输入要发给所有候选模型的同一段 prompt…'
            }
            disabled={busy}
          />
        </div>

        {mode === 'competition' ? (
          <div className="compare-competition-config">
            <div className="compare-field compare-field--wide">
              <label htmlFor="compare-repo-root">源仓库路径（repoRoot）</label>
              <input
                id="compare-repo-root"
                type="text"
                value={repoRoot}
                onChange={(event) => setRepoRoot(event.target.value)}
                placeholder="/absolute/path/to/git-repo"
                spellCheck={false}
                disabled={busy}
              />
            </div>
            <div className="compare-params">
              <label>
                <span>baseRef（可选，默认 HEAD）</span>
                <input
                  type="text"
                  value={baseRef}
                  onChange={(event) => setBaseRef(event.target.value)}
                  placeholder="HEAD"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <label>
                <span>单候选超时（ms）</span>
                <input
                  type="number"
                  min="1000"
                  max={limits.competitionMaxTimeoutMs}
                  step="1000"
                  value={competitionTimeoutMs}
                  onChange={(event) => setCompetitionTimeoutMs(event.target.value)}
                  disabled={busy}
                />
              </label>
              <label>
                <span>候选权限档位</span>
                <select
                  value={permissionMode}
                  onChange={(event) =>
                    setPermissionMode(event.target.value as CompetitionPermissionModeView)
                  }
                  disabled={busy}
                >
                  {Object.entries(COMPETITION_PERMISSION_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>成本预算（USD，可选）</span>
                <input
                  type="number"
                  min="0.0001"
                  step="0.01"
                  value={competitionMaxCostUsd}
                  onChange={(event) => setCompetitionMaxCostUsd(event.target.value)}
                  placeholder="不限"
                  disabled={busy}
                />
              </label>
            </div>
            <label className="compare-competition-checkbox">
              <input
                type="checkbox"
                checked={cleanupOnCancel}
                onChange={(event) => setCleanupOnCancel(event.target.checked)}
                disabled={busy}
              />
              取消后自动清理候选 worktree
            </label>
            <p className="compare-hint">
              隔离竞赛会为每个候选创建独立 worktree 与独立会话，按候选数线性增加模型成本；
              填写成本预算后，运行中累计成本（按模型价格）超过预算会实时中止所有候选；
              同时进行中的竞赛受配额限制（每用户最多 {limits.competitionMaxActivePerUser} 个）。
              合并前主仓库必须无未提交改动。
            </p>
          </div>
        ) : null}

        <details className="compare-advanced">
          <summary>
            {mode === 'competition' ? '可选 system prompt' : '可选 system prompt 与调用参数'}
          </summary>
          <div className="compare-field">
            <label htmlFor="compare-system">System prompt（可选）</label>
            <textarea
              id="compare-system"
              rows={3}
              value={system}
              onChange={(event) => setSystem(event.target.value)}
              placeholder="所有模型共享的 system prompt（可选）"
              disabled={busy}
            />
          </div>
          {mode === 'readonly' ? (
            <div className="compare-params">
              <label>
                <span>成本上限（USD）</span>
                <input
                  type="number"
                  min="0.0001"
                  step="0.01"
                  value={maxCostUsd}
                  onChange={(event) => setMaxCostUsd(event.target.value)}
                  disabled={busy}
                />
              </label>
              <label>
                <span>单模型超时（ms）</span>
                <input
                  type="number"
                  min="1000"
                  max={limits.maxTimeoutMs}
                  step="1000"
                  value={timeoutMs}
                  onChange={(event) => setTimeoutMs(event.target.value)}
                  disabled={busy}
                />
              </label>
              <label>
                <span>最大输出 token</span>
                <input
                  type="number"
                  min="1"
                  max={limits.maxOutputTokens}
                  value={maxOutputTokens}
                  onChange={(event) => setMaxOutputTokens(event.target.value)}
                  disabled={busy}
                />
              </label>
              <label>
                <span>temperature</span>
                <input
                  type="number"
                  min="0"
                  max="2"
                  step="0.1"
                  value={temperature}
                  onChange={(event) => setTemperature(event.target.value)}
                  disabled={busy}
                />
              </label>
            </div>
          ) : null}
        </details>

        <div className="compare-field">
          <div className="compare-field__head">
            <span>候选模型（最多 {maxCandidates} 个）</span>
            <span>已选 {selectedModels.length}</span>
          </div>
          {loadingModels ? (
            <p className="compare-hint">正在加载模型列表…</p>
          ) : models.length === 0 ? (
            <p className="compare-hint">没有可用模型，请先在设置 → 提供商中配置。</p>
          ) : (
            <div className="compare-models" role="group" aria-label="候选模型">
              {models.map((model) => {
                const key = compareCandidateKey(model);
                const checked = selectedKeys.has(key);
                const disabled = busy || (!checked && selectedKeys.size >= maxCandidates);
                return (
                  <label key={key} className="compare-model" data-checked={checked}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleModel(model)}
                      disabled={disabled}
                    />
                    <span className="compare-model__name">
                      {model.modelLabel}
                      <small>
                        {model.providerName} · {model.modelId}
                      </small>
                    </span>
                    <span className="compare-model__price">
                      {model.inputPricePerMillion !== null
                        ? `$${model.inputPricePerMillion}/M in`
                        : '价格未知'}
                      {model.outputPricePerMillion !== null
                        ? ` · $${model.outputPricePerMillion}/M out`
                        : ''}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {error ? (
          <div className="compare-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="compare-actions">
          {mode === 'readonly' && running ? (
            <button type="button" className="compare-btn compare-btn--danger" onClick={cancelRun}>
              取消运行
            </button>
          ) : null}
          {mode === 'competition' && competitionActive ? (
            <button
              type="button"
              className="compare-btn compare-btn--danger"
              onClick={cancelCompetition}
            >
              取消竞赛
            </button>
          ) : null}
          <button
            type="button"
            className="compare-btn compare-btn--primary"
            onClick={() => void (mode === 'competition' ? submitCompetition() : submitRun())}
            disabled={busy || loadingModels}
          >
            {mode === 'competition'
              ? competitionActive
                ? '竞赛中…'
                : '开始隔离竞赛'
              : running
                ? '对比中…'
                : '开始只读对比'}
          </button>
        </div>
      </section>

      {mode === 'competition' && competitionHistory.length > 0 ? (
        <div className="compare-competition-history">
          <label htmlFor="compare-competition-history">最近隔离竞赛</label>
          <select
            id="compare-competition-history"
            value={competition?.id ?? ''}
            onChange={(event) => {
              const found = competitionHistory.find((item) => item.id === event.target.value);
              if (found) setCompetition(found);
            }}
            disabled={busy}
          >
            <option value="">请选择…</option>
            {competitionHistory.map((item) => (
              <option key={item.id} value={item.id}>
                {item.prompt.slice(0, 36)} · {item.status}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {mode === 'readonly' && result ? <CompareResultPanel run={result} /> : null}
      {mode === 'competition' && competition ? (
        <CompetitionPanel
          competition={competition}
          busy={busy}
          onCancel={cancelCompetition}
          onChoose={(candidateId, cleanupUnselected) =>
            void chooseCompetition(candidateId, cleanupUnselected)
          }
          onCleanup={() => void cleanupCompetition()}
        />
      ) : null}
    </div>
  );
}
