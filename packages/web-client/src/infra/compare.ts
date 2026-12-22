/**
 * 只读多模型对比客户端：`GET /compare/models`、`POST /compare/run`、`POST /compare/runs/:runId/cancel`。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  type JsonErrorData,
} from '../gateway/http.js';

export interface CompareCandidateInput {
  providerId: string;
  modelId: string;
}

export interface CompareModelOptionView extends CompareCandidateInput {
  providerName: string;
  providerType: string;
  modelLabel: string;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
}

export interface CompareLimitsView {
  maxCandidates: number;
  maxOutputTokens: number;
  maxTimeoutMs: number;
  defaultMaxCostUsd: number;
  competitionMaxCandidates: number;
  competitionDefaultTimeoutMs: number;
  competitionMaxTimeoutMs: number;
  competitionMaxActivePerUser: number;
}

export interface CompareCandidateResultView extends CompareCandidateInput {
  status: 'ok' | 'error' | 'timeout' | 'cancelled';
  modelLabel: string | null;
  providerName: string | null;
  text: string | null;
  error: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensEstimated: boolean;
  costUsd: number | null;
  estimatedCostUsd: number | null;
}

export interface CompareRunView {
  runId: string;
  readonly: true;
  prompt: string;
  system: string | null;
  startedAt: string;
  completedAt: string;
  totalDurationMs: number;
  temperature: number;
  maxOutputTokens: number;
  timeoutMs: number;
  maxCostUsd: number;
  costEstimateComplete: boolean;
  estimatedTotalCostUsd: number | null;
  actualTotalCostUsd: number | null;
  candidates: CompareCandidateResultView[];
  note: string;
}

export interface CompareRunInput {
  runId?: string;
  prompt: string;
  system?: string;
  candidates: CompareCandidateInput[];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  maxCostUsd?: number;
}

export type CompetitionStatusView = 'running' | 'completed' | 'failed' | 'cancelled';
export type CompetitionCandidateStatusView =
  'pending' | 'creating_worktree' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled';
export type CompetitionPermissionModeView = 'ask' | 'auto-edit' | 'yolo';

export interface CompetitionDiffFileView {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface CompetitionDiffSummaryView {
  files: CompetitionDiffFileView[];
  filesChanged: number;
  filesTruncated: boolean;
  additions: number;
  deletions: number;
  patch: string;
  patchTruncated: boolean;
}

export interface CompetitionCandidateStateView extends CompareCandidateInput {
  id: string;
  modelLabel: string | null;
  providerName: string | null;
  status: CompetitionCandidateStatusView;
  sessionId: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseRef: string | null;
  baseCommit: string | null;
  resultText: string | null;
  error: string | null;
  durationMs: number;
  costUsd: number | null;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  diff: CompetitionDiffSummaryView | null;
  startedAt: string | null;
  completedAt: string | null;
  worktreeCleanedAt: string | null;
  cleanupError: string | null;
}

export interface CompetitionRecordView {
  id: string;
  userId: string;
  repoRoot: string;
  baseRef: string | null;
  prompt: string;
  system: string | null;
  permissionMode: CompetitionPermissionModeView;
  timeoutMs: number;
  maxCostUsd: number | null;
  totalCostUsd: number;
  cleanupOnCancel: boolean;
  status: CompetitionStatusView;
  error: string | null;
  cancelRequested: boolean;
  chosenCandidateId: string | null;
  mergedAt: string | null;
  mergeCommit: string | null;
  mergeStatus: 'merged' | 'no_changes' | null;
  mergeNote: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  candidates: CompetitionCandidateStateView[];
}

export interface StartCompetitionInput {
  repoRoot: string;
  prompt: string;
  system?: string;
  candidates: CompareCandidateInput[];
  baseRef?: string;
  timeoutMs?: number;
  permissionMode?: CompetitionPermissionModeView;
  maxCostUsd?: number;
  cleanupOnCancel?: boolean;
}

export interface CompetitionCleanupResultView {
  competition: CompetitionRecordView;
  removedCandidateIds: string[];
  keptCandidateIds: string[];
  errors: Array<{ candidateId: string; error: string }>;
}

export interface CompetitionChooseResultView extends CompetitionCleanupResultView {
  merged: boolean;
}

export interface CompareClient {
  listModels(
    token: string,
    options?: { signal?: AbortSignal },
  ): Promise<{
    models: CompareModelOptionView[];
    limits: CompareLimitsView;
  }>;
  run(
    token: string,
    input: CompareRunInput,
    options?: { signal?: AbortSignal },
  ): Promise<CompareRunView>;
  cancel(token: string, runId: string): Promise<{ cancelled: boolean }>;
  startCompetition(
    token: string,
    input: StartCompetitionInput,
    options?: { signal?: AbortSignal },
  ): Promise<CompetitionRecordView>;
  listCompetitions(
    token: string,
    limit?: number,
    options?: { signal?: AbortSignal },
  ): Promise<CompetitionRecordView[]>;
  getCompetition(
    token: string,
    competitionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<CompetitionRecordView>;
  cancelCompetition(
    token: string,
    competitionId: string,
  ): Promise<{ cancelled: boolean; competition: CompetitionRecordView }>;
  chooseCompetition(
    token: string,
    competitionId: string,
    input: { candidateId: string; cleanupUnselected?: boolean; commitMessage?: string },
  ): Promise<CompetitionChooseResultView>;
  cleanupCompetition(
    token: string,
    competitionId: string,
    input?: { keepCandidateId?: string; includeChosen?: boolean },
  ): Promise<CompetitionCleanupResultView>;
}

function buildCompareErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) return extracted;
  if (status === 401 || status === 403) return `认证失效或当前账号无权${actionLabel}。`;
  return `${actionLabel}失败（HTTP ${status}）。`;
}

async function performCompareRequest<T>(
  actionLabel: string,
  request: () => Promise<Response>,
): Promise<T> {
  try {
    const response = await request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildCompareErrorMessage(actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && isGenericFetchErrorMessage(error.message)) {
      throw new HttpError(`${actionLabel}失败：网络异常，请检查网关连接。`, 0);
    }
    throw error;
  }
}

export function createCompareClient(baseUrl: string): CompareClient {
  return {
    async listModels(token, options) {
      const data = await performCompareRequest<{
        ok?: boolean;
        models?: CompareModelOptionView[];
        limits?: Partial<CompareLimitsView>;
      }>('读取对比模型', () =>
        fetchWithTimeout(`${baseUrl}/compare/models`, {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
      return {
        models: Array.isArray(data.models) ? data.models : [],
        limits: {
          maxCandidates: data.limits?.maxCandidates ?? 4,
          maxOutputTokens: data.limits?.maxOutputTokens ?? 4096,
          maxTimeoutMs: data.limits?.maxTimeoutMs ?? 120000,
          defaultMaxCostUsd: data.limits?.defaultMaxCostUsd ?? 2,
          competitionMaxCandidates: data.limits?.competitionMaxCandidates ?? 4,
          competitionDefaultTimeoutMs: data.limits?.competitionDefaultTimeoutMs ?? 600_000,
          competitionMaxTimeoutMs: data.limits?.competitionMaxTimeoutMs ?? 3_600_000,
          competitionMaxActivePerUser: data.limits?.competitionMaxActivePerUser ?? 2,
        },
      };
    },

    async run(token, input, options) {
      const data = await performCompareRequest<{ ok?: boolean; run?: CompareRunView }>(
        '运行模型对比',
        () =>
          fetchWithTimeout(`${baseUrl}/compare/run`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
            signal: options?.signal,
          }),
      );
      if (!data.run) {
        throw new HttpError('模型对比响应缺少 run。', 200);
      }
      return data.run;
    },

    async cancel(token, runId) {
      const data = await performCompareRequest<{ ok?: boolean; cancelled?: boolean }>(
        '取消模型对比',
        () =>
          fetchWithTimeout(`${baseUrl}/compare/runs/${encodeURIComponent(runId)}/cancel`, {
            method: 'POST',
            headers: authHeader(token),
          }),
      );
      return { cancelled: data.cancelled === true };
    },

    async startCompetition(token, input, options) {
      const data = await performCompareRequest<{
        ok?: boolean;
        competition?: CompetitionRecordView;
      }>('启动隔离竞赛', () =>
        fetchWithTimeout(`${baseUrl}/compare/competitions`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify(input),
          signal: options?.signal,
        }),
      );
      if (!data.competition) {
        throw new HttpError('隔离竞赛响应缺少 competition。', 200);
      }
      return data.competition;
    },

    async listCompetitions(token, limit, options) {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set('limit', String(limit));
      const suffix = params.size > 0 ? `?${params.toString()}` : '';
      const data = await performCompareRequest<{
        ok?: boolean;
        competitions?: CompetitionRecordView[];
      }>('读取隔离竞赛列表', () =>
        fetchWithTimeout(`${baseUrl}/compare/competitions${suffix}`, {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
      return Array.isArray(data.competitions) ? data.competitions : [];
    },

    async getCompetition(token, competitionId, options) {
      const data = await performCompareRequest<{
        ok?: boolean;
        competition?: CompetitionRecordView;
      }>('读取隔离竞赛', () =>
        fetchWithTimeout(`${baseUrl}/compare/competitions/${encodeURIComponent(competitionId)}`, {
          headers: authHeader(token),
          signal: options?.signal,
        }),
      );
      if (!data.competition) {
        throw new HttpError('隔离竞赛响应缺少 competition。', 200);
      }
      return data.competition;
    },

    async cancelCompetition(token, competitionId) {
      const data = await performCompareRequest<{
        ok?: boolean;
        cancelled?: boolean;
        competition?: CompetitionRecordView;
      }>('取消隔离竞赛', () =>
        fetchWithTimeout(
          `${baseUrl}/compare/competitions/${encodeURIComponent(competitionId)}/cancel`,
          { method: 'POST', headers: authHeader(token) },
        ),
      );
      if (!data.competition) {
        throw new HttpError('取消隔离竞赛响应缺少 competition。', 200);
      }
      return { cancelled: data.cancelled === true, competition: data.competition };
    },

    async chooseCompetition(token, competitionId, input) {
      const data = await performCompareRequest<{
        ok?: boolean;
        merged?: boolean;
        competition?: CompetitionRecordView;
        removedCandidateIds?: string[];
        keptCandidateIds?: string[];
        errors?: Array<{ candidateId: string; error: string }>;
      }>('选优合并隔离竞赛', () =>
        fetchWithTimeout(
          `${baseUrl}/compare/competitions/${encodeURIComponent(competitionId)}/choose`,
          {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
          },
        ),
      );
      if (!data.competition) {
        throw new HttpError('选优合并响应缺少 competition。', 200);
      }
      return {
        merged: data.merged === true,
        competition: data.competition,
        removedCandidateIds: Array.isArray(data.removedCandidateIds)
          ? data.removedCandidateIds
          : [],
        keptCandidateIds: Array.isArray(data.keptCandidateIds) ? data.keptCandidateIds : [],
        errors: Array.isArray(data.errors) ? data.errors : [],
      };
    },

    async cleanupCompetition(token, competitionId, input) {
      const data = await performCompareRequest<{
        ok?: boolean;
        competition?: CompetitionRecordView;
        removedCandidateIds?: string[];
        keptCandidateIds?: string[];
        errors?: Array<{ candidateId: string; error: string }>;
      }>('清理隔离竞赛 worktree', () =>
        fetchWithTimeout(
          `${baseUrl}/compare/competitions/${encodeURIComponent(competitionId)}/cleanup`,
          {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input ?? {}),
          },
        ),
      );
      if (!data.competition) {
        throw new HttpError('清理隔离竞赛响应缺少 competition。', 200);
      }
      return {
        competition: data.competition,
        removedCandidateIds: Array.isArray(data.removedCandidateIds)
          ? data.removedCandidateIds
          : [],
        keptCandidateIds: Array.isArray(data.keptCandidateIds) ? data.keptCandidateIds : [],
        errors: Array.isArray(data.errors) ? data.errors : [],
      };
    },
  };
}
