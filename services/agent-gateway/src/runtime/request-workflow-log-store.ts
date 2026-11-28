import type { RequestContext, WorkflowStep } from '@openAwork/logger';
import type { ToolCallObservabilityAnnotation } from '@openAwork/shared';
import { sqliteAll, sqliteRun } from '../infra/db.js';
import { isSqliteConstraintError, isSqliteMalformedError } from '../infra/sqlite-error-utils.js';
import { deleteRowsBeyondMostRecent } from '../infra/sqlite-retention.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

interface RequestWorkflowLogRow {
  id: number;
  request_id: string;
  user_id: string | null;
  session_id: string | null;
  method: string;
  path: string;
  status_code: number;
  ip: string | null;
  user_agent: string | null;
  workflow_json: string;
  created_at: string;
}

export interface RequestWorkflowToolCallRef {
  toolCallId: string;
  clientRequestId?: string;
  observability?: ToolCallObservabilityAnnotation;
}

let requestWorkflowLogStoreDisabled = false;

/**
 * request_workflow_logs 是网关最高频的只增表：每个请求结束（onResponse / onError /
 * onTimeout / onRequestAbort 四个钩子之一）都会落一行，此前从无裁剪。长时间运行的
 * 网关会让它无界膨胀，吃满磁盘并拖慢 `/settings` 诊断查询。这里按「全局保留最近 N 行」
 * 做有界裁剪。
 *
 * 与 team_audit_logs（按用户裁剪）不同：request_workflow_logs.user_id 可为 NULL
 * （未认证请求、健康检查、登录前流量），因此按全局总行数上限裁剪，而非按用户。
 *
 * 裁剪摊销执行：每累计 REQUEST_WORKFLOW_LOG_PRUNE_CHECK_INTERVAL 次插入才跑一次
 * DELETE，避免每次写入都触发 DELETE 造成写放大；实际行数最多比上限多出一个检查间隔的
 * 过冲。裁剪失败只告警、绝不影响请求日志写入或主请求流程；遇到库损坏与写入侧一致地
 * 禁用整个 store。
 */
const DEFAULT_REQUEST_WORKFLOW_LOG_MAX_ROWS = 5000;
export const REQUEST_WORKFLOW_LOG_PRUNE_CHECK_INTERVAL = 100;

let requestWorkflowLogRetentionOverride: number | null = null;
let insertsSincePrune = 0;

function resolveRequestWorkflowLogRetention(): number {
  if (requestWorkflowLogRetentionOverride !== null) {
    return requestWorkflowLogRetentionOverride;
  }
  const raw = globalThis.process?.env['OPENAWORK_REQUEST_WORKFLOW_LOG_MAX_ROWS'];
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_REQUEST_WORKFLOW_LOG_MAX_ROWS;
  }
  const parsed = Number(raw);
  // 非正数 / NaN 视为「关闭裁剪」，与其它 env 死线开关语义一致。
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

function pruneRequestWorkflowLogs(limit: number): void {
  // 用自增主键 id 排序：created_at 是 datetime('now') 秒级精度，同秒内多条会并列；
  // id 单调唯一，能稳定区分「最近 N 行」。走主键边界删除，避免全表物化。
  deleteRowsBeyondMostRecent({ table: 'request_workflow_logs', idColumn: 'id', limit });
}

function maybePruneRequestWorkflowLogs(): void {
  const limit = resolveRequestWorkflowLogRetention();
  if (limit <= 0) {
    // 裁剪关闭：重置计数，避免重新开启后立刻触发一次大裁剪。
    insertsSincePrune = 0;
    return;
  }
  insertsSincePrune += 1;
  if (insertsSincePrune < REQUEST_WORKFLOW_LOG_PRUNE_CHECK_INTERVAL) {
    return;
  }
  insertsSincePrune = 0;
  try {
    pruneRequestWorkflowLogs(limit);
  } catch (error) {
    if (isSqliteMalformedError(error)) {
      requestWorkflowLogStoreDisabled = true;
      return;
    }
    logGatewayWarn(
      `[request-workflow-log-store] 裁剪 request_workflow_logs 失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function stripPrivateWorkflowFields(step: WorkflowStep): Omit<WorkflowStep, '_startedAt'> {
  return {
    name: step.name,
    status: step.status,
    ...(step.message !== undefined ? { message: step.message } : {}),
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    ...(step.fields ? { fields: step.fields } : {}),
    ...(step.children ? { children: step.children.map(stripPrivateWorkflowFields) } : {}),
  };
}

function detectSessionId(path: string): string | null {
  const match = path.match(/\/sessions\/([^/?]+)/u);
  return match?.[1] ?? null;
}

function buildPersistedWorkflowSteps(input: {
  steps: WorkflowStep[];
  toolCallRefs?: RequestWorkflowToolCallRef[];
}): Array<Omit<WorkflowStep, '_startedAt'>> {
  const persistedSteps = input.steps.map(stripPrivateWorkflowFields);
  if (!input.toolCallRefs || input.toolCallRefs.length === 0) {
    return persistedSteps;
  }

  return [
    ...persistedSteps,
    {
      name: 'tool.call.refs',
      status: 'success',
      fields: {
        toolCallRefsCount: input.toolCallRefs.length,
        toolCallRefsJson: JSON.stringify(input.toolCallRefs),
      },
    },
  ];
}

interface RequestWorkflowLogInsert {
  requestId: string;
  userId: string | null;
  sessionId: string | null;
  method: string;
  path: string;
  statusCode: number;
  ip: string | null;
  userAgent: string | null;
  workflowJson: string;
}

function insertRequestWorkflowLogRow(row: RequestWorkflowLogInsert): void {
  sqliteRun(
    `INSERT INTO request_workflow_logs
     (request_id, user_id, session_id, method, path, status_code, ip, user_agent, workflow_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      row.requestId,
      row.userId,
      row.sessionId,
      row.method,
      row.path,
      row.statusCode,
      row.ip,
      row.userAgent,
      row.workflowJson,
    ],
  );
}

/**
 * 落库失败的去重告警签名。
 *
 * 写入侧**禁止抛错**：`persistRequestWorkflowLog` 的调用点在 HTTP 响应已结束的钩子里
 * （`request-workflow.ts` 的 onResponse / onError / onTimeout / onRequestAbort），此时
 * 没有任何调用方接得住异常，抛出必然变成 `[process-safety] uncaught exception`
 * ——现场表现是「每条响应都往错误通道里写一条与业务无关的噪音」，真正的故障会被它淹没。
 *
 * 但也不能静默：满盘这类真故障必须留痕。因此按错误文本去重（同一种失败只记一条），
 * 并在一次写入成功后清空签名，故障恢复后再次出现仍会重新记录。
 */
let lastPersistFailureSignature: string | null = null;

function describeSqliteFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warnPersistFailureOnce(message: string): void {
  if (lastPersistFailureSignature === message) {
    return;
  }
  lastPersistFailureSignature = message;
  logGatewayWarn(`[request-workflow-log-store] 写入 request_workflow_logs 失败：${message}`);
}

/**
 * 请求工作流日志落库。
 *
 * 这里落的是**诊断表**，任何写入失败都不能反过来影响请求本身，更不能变成未捕获异常。
 * 三类失败的处理口径：
 *
 * 1. **约束失败**（`FOREIGN KEY constraint failed` 是历史上的主要形态）：`user_id` /
 *    `session_id` 指向的行已不存在——用户在请求途中被删除、会话在响应前被删掉，或
 *    `detectSessionId` 从路径里解析出的 id 从未落库（例如 `/sessions/<未知 id>/...`）。
 *    整条丢掉会让「谁在什么时候调了什么」彻底消失，所以**降级重试一次**：只把那两个
 *    归属列置空，其余字段（request_id / method / path / status_code / workflow_json）
 *    全部保留，排障时仍能按路径与状态码定位。
 * 2. **库损坏**：与读取侧 / 裁剪侧一致，禁用整个 store 并静默返回。
 * 3. **其它**（满盘、库已关闭等）：只去重告警，不抛。
 */
export function persistRequestWorkflowLog(input: {
  context: RequestContext;
  steps: WorkflowStep[];
  statusCode: number;
  userId?: string | null;
  toolCallRefs?: RequestWorkflowToolCallRef[];
}): void {
  if (requestWorkflowLogStoreDisabled) {
    return;
  }

  const row: RequestWorkflowLogInsert = {
    requestId: input.context.requestId,
    userId: input.userId ?? null,
    sessionId: detectSessionId(input.context.path),
    method: input.context.method,
    path: input.context.path,
    statusCode: input.statusCode,
    ip: input.context.ip ?? null,
    userAgent: input.context.userAgent ?? null,
    workflowJson: JSON.stringify(buildPersistedWorkflowSteps(input)),
  };

  try {
    insertRequestWorkflowLogRow(row);
    lastPersistFailureSignature = null;
  } catch (error) {
    if (isSqliteMalformedError(error)) {
      requestWorkflowLogStoreDisabled = true;
      return;
    }

    if (!isSqliteConstraintError(error)) {
      warnPersistFailureOnce(describeSqliteFailure(error));
      return;
    }

    if (row.userId === null && row.sessionId === null) {
      // 归属列本来就为空，降级重试与首次写入完全等价，没有可降级的余量。
      warnPersistFailureOnce(describeSqliteFailure(error));
      return;
    }

    try {
      insertRequestWorkflowLogRow({ ...row, userId: null, sessionId: null });
      lastPersistFailureSignature = null;
    } catch (retryError) {
      if (isSqliteMalformedError(retryError)) {
        requestWorkflowLogStoreDisabled = true;
        return;
      }
      warnPersistFailureOnce(describeSqliteFailure(retryError));
      return;
    }
  }

  maybePruneRequestWorkflowLogs();
}

export function listRequestWorkflowLogs(userId: string, limit = 100): RequestWorkflowLogRow[] {
  if (requestWorkflowLogStoreDisabled) {
    return [];
  }

  try {
    return sqliteAll<RequestWorkflowLogRow>(
      `SELECT id, request_id, user_id, session_id, method, path, status_code, ip, user_agent, workflow_json, created_at
       FROM request_workflow_logs
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [userId, limit],
    );
  } catch (error) {
    if (isSqliteMalformedError(error)) {
      requestWorkflowLogStoreDisabled = true;
      return [];
    }

    throw error;
  }
}

/**
 * 清除某个用户的全部请求工作流日志(「开发者模式与日志」分区的「清除全部」)。
 *
 * 与读取侧保持一致:遇到库损坏则禁用整个 store 并静默返回,不把错误抛给清除接口,
 * 避免一次失败让调用方误以为请求整体不可用。
 */
export function clearRequestWorkflowLogs(userId: string): void {
  if (requestWorkflowLogStoreDisabled) {
    return;
  }

  try {
    sqliteRun(`DELETE FROM request_workflow_logs WHERE user_id = ?`, [userId]);
  } catch (error) {
    if (isSqliteMalformedError(error)) {
      requestWorkflowLogStoreDisabled = true;
      return;
    }

    throw error;
  }
}

export function resetRequestWorkflowLogStoreStateForTests(): void {
  requestWorkflowLogStoreDisabled = false;
  insertsSincePrune = 0;
  requestWorkflowLogRetentionOverride = null;
  lastPersistFailureSignature = null;
}

/** 测试用：覆盖全局保留上限（传 null 恢复 env / 默认值）。 */
export function __setRequestWorkflowLogRetentionForTesting(limit: number | null): void {
  requestWorkflowLogRetentionOverride = limit;
}

/** 测试用：清空摊销计数状态。 */
export function __resetRequestWorkflowLogPruneStateForTesting(): void {
  insertsSincePrune = 0;
}
