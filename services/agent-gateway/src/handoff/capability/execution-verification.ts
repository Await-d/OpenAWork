import { posix } from 'node:path';
import { sqliteGet } from '../../infra/db.js';
import { checklistItemSchema, type ChecklistItem } from './completion-protocol-contract.js';
import { normalizeComparablePath } from './dispatch-package.js';
import { getSessionToolResultByCallId } from '../../message/message-v2-adapter.js';
import { getSessionWorkingDirectory } from '../../workspace/workspace-safety.js';

export interface ExecutionVerificationContext {
  userId: string;
  sessionId: string;
  handoffId: string;
}

export function executionAttemptRequestId(
  handoffId: string,
  retryCount: number,
  failedRetryCount = 0,
): string {
  return `handoff:${handoffId}${retryCount > 0 ? `:r${retryCount}` : ''}${failedRetryCount > 0 ? `:f${failedRetryCount}` : ''}`;
}

/**
 * read 工具结果 part 所属消息的 `clientRequestId` 是否属于本次 handoff 尝试。
 *
 * `tool_result` 会原地更新已有 `tool_call` 所在的 part，因此该 part 挂在中间轮
 * assistant 消息上，消息的 `clientRequestId` 是
 * `${attemptRequestId}:assistant:<round>`；只有找不到已有 part 的兜底路径才会
 * 落在 `${attemptRequestId}:tool:<toolCallId>` 的 tool 消息上。旧查询只按
 * `${attemptRequestId}` / `${attemptRequestId}:retry` 精确匹配，所有合法的 docs
 * read 证据都会被判成未核验（2026-12-29 排障包：同一会话连续 10 次提交都因
 * execution-evidence-required 被拒）。
 */
function isAttemptToolResultMessage(
  clientRequestId: unknown,
  requestId: string,
  toolCallId: string,
): boolean {
  if (typeof clientRequestId !== 'string') return false;
  return [requestId, `${requestId}:retry`].some(
    (base) =>
      clientRequestId === base ||
      clientRequestId === `${base}:tool:${toolCallId}` ||
      clientRequestId.startsWith(`${base}:assistant:`),
  );
}

/**
 * 把相对路径按会话工作目录补全后再比较：`read` 工具输出里的 `path` 是解析后的
 * 绝对路径，而模型在 `verificationRefs.path` 里常填任务上下文中的相对路径
 * （`docs/playtest-status.md`）。直接比较会把同一文件的两种写法判成不匹配。
 */
function isAbsoluteComparablePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value);
}

function comparableVerificationPath(value: string, workspaceRoot: string | null): string {
  const normalized = normalizeComparablePath(value);
  if (!workspaceRoot || isAbsoluteComparablePath(normalized)) return normalized;
  return normalizeComparablePath(posix.join(normalizeComparablePath(workspaceRoot), normalized));
}

export function verifyExecutionChecklist(
  context: ExecutionVerificationContext,
  checklist: ChecklistItem[],
): ChecklistItem[] {
  const handoff = sqliteGet<{
    retry_count: number;
    failed_retry_count: number;
    payload_json: string | null;
  }>(
    `SELECT retry_count, failed_retry_count, payload_json FROM handoff_records
     WHERE id = ? AND user_id = ? AND to_session_id = ? AND to_role_layer = 'executor'`,
    [context.handoffId, context.userId, context.sessionId],
  );
  const requestId = handoff
    ? executionAttemptRequestId(context.handoffId, handoff.retry_count, handoff.failed_retry_count)
    : null;
  const workspaceRoot = getSessionWorkingDirectory(context.sessionId);
  let docs = false;
  try {
    docs = JSON.parse(handoff?.payload_json ?? '{}')?.taskProfile?.kind === 'docs';
  } catch {
    /* 无效派发信息不能豁免 */
  }
  return checklist.map((item) => {
    const refs = item.verificationRefs ?? [];
    const verified =
      item.status === 'pass' &&
      requestId !== null &&
      refs.length > 0 &&
      refs.every((ref) => {
        if (ref.toolCallId && ref.path && docs) {
          const row = sqliteGet<{ data: string; message_data: string }>(
            `SELECT p.data AS data, m.data AS message_data
               FROM part_v2 p JOIN message_v2 m ON m.id = p.message_id
              WHERE p.session_id = ? AND p.user_id = ? AND p.tool_call_id = ?
              ORDER BY p.time_created DESC LIMIT 1`,
            [context.sessionId, context.userId, ref.toolCallId],
          );
          if (!row) return false;
          try {
            const messageData = JSON.parse(row.message_data) as { clientRequestId?: unknown };
            if (
              !isAttemptToolResultMessage(messageData.clientRequestId, requestId, ref.toolCallId)
            ) {
              return false;
            }
            if (JSON.parse(row.data)?.state?.status !== 'completed') return false;
          } catch {
            return false;
          }
          const result = getSessionToolResultByCallId({
            sessionId: context.sessionId,
            userId: context.userId,
            toolCallId: ref.toolCallId,
          });
          if (!result || result.toolName !== 'read' || result.isError) return false;
          let output = result.output;
          if (typeof output === 'string') {
            try {
              output = JSON.parse(output);
            } catch {
              return false;
            }
          }
          if (typeof output !== 'object' || output === null) return false;
          const read = output as Record<string, unknown>;
          return (
            typeof read['path'] === 'string' &&
            typeof read['content'] === 'string' &&
            read['truncated'] === false &&
            read['byteLimitReached'] !== true &&
            comparableVerificationPath(read['path'], workspaceRoot) ===
              comparableVerificationPath(ref.path, workspaceRoot)
          );
        }
        if (!ref.terminalId || !ref.command) return false;
        const terminal = sqliteGet<{
          command: string;
          status: string;
          exit_code: number | null;
          ended_at_ms: number | null;
        }>(
          `SELECT command, status, exit_code, ended_at_ms FROM session_terminals
         WHERE terminal_id = ? AND session_id = ? AND user_id = ?
           AND client_request_id IN (?, ?) AND tool_name IN ('bash', 'run_bash_in_background')`,
          [ref.terminalId, context.sessionId, context.userId, requestId, `${requestId}:retry`],
        );
        return (
          terminal?.command === ref.command &&
          terminal.status === 'exited' &&
          terminal.exit_code === 0 &&
          terminal.ended_at_ms !== null &&
          terminal.ended_at_ms <= Date.now()
        );
      });
    return { ...item, verified };
  });
}

export function executionVerificationCoverage(
  context: ExecutionVerificationContext,
  result: unknown,
): { total: number; verified: number } {
  if (typeof result !== 'object' || result === null) return { total: 0, verified: 0 };
  const raw = (result as Record<string, unknown>)['checklist'];
  if (!Array.isArray(raw) || raw.length > 100) return { total: 0, verified: 0 };
  const checklist: ChecklistItem[] = raw.map((item) => {
    const parsed = checklistItemSchema.safeParse(item);
    return parsed.success
      ? parsed.data
      : { id: 'invalid', status: 'blocked', evidence: '无效检查项' };
  });
  return {
    total: checklist.length,
    verified: verifyExecutionChecklist(context, checklist).filter((item) => item.verified).length,
  };
}
