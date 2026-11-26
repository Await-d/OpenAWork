import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DialogueMode } from '@openAwork/shared';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody } from '../infra/parse-request.js';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../infra/db.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { formatAnsweredQuestionOutput, type QuestionToolInput } from '../tools/question-tools.js';
import {
  applyAnswer,
  buildConfirmNode,
  CONFIRM_NODE_ID,
  createGrillState,
  isConfirmAffirmative,
  parseGrillState,
  serializeGrillState,
} from '@openAwork/agent-core';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { switchSessionDialogueModeToCoding } from '../session/dialogue-mode-switch.js';
import { createQuestionRepliedEvent } from '../session/session-question-events.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { shouldExitPlanModeFromAnswers } from '../tools/plan-mode-tools.js';
import { setPersistedSessionStateStatus, type ApprovedPermissionResumePayload } from './stream.js';
import { resumeAnsweredQuestionRequest } from './stream-runtime.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { parseApprovedPermissionResumePayload } from '../permission/permission-contract.js';
import { markQuestionNotificationsActedByRequestIds } from '../session/notification-store.js';
import { scheduleComposerQueueAutoRun } from '../session/composer-queue-auto-run.js';

const replyQuestionSchema = z.object({
  requestId: z.string().min(1),
  status: z.enum(['answered', 'dismissed']),
  answers: z.array(z.array(z.string())).optional().default([]),
});

interface SessionOwnershipRow {
  id: string;
  user_id: string;
}

interface QuestionRequestRow {
  id: string;
  session_id: string;
  user_id: string;
  tool_name: string;
  title: string;
  questions_json: string;
  answer_json: string | null;
  request_payload_json: string | null;
  expires_at: number | null;
  status: 'pending' | 'answered' | 'dismissed';
  created_at: string;
}

export function expirePendingQuestionRequests(input: {
  nowMs?: number;
  sessionId: string;
}): number {
  const nowMs = input.nowMs ?? Date.now();
  const requests = sqliteAll<QuestionRequestRow>(
    `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
     FROM question_requests
     WHERE session_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
     ORDER BY created_at ASC`,
    [input.sessionId, nowMs],
  );

  for (const request of requests) {
    sqliteRun(
      `UPDATE question_requests
       SET status = 'dismissed', updated_at = datetime('now')
       WHERE id = ? AND session_id = ? AND status = 'pending'`,
      [request.id, input.sessionId],
    );
    const requestClientRequestId = parseQuestionRequestClientRequestId(
      request.request_payload_json,
    );
    publishSessionRunEvent(
      input.sessionId,
      createQuestionRepliedEvent({ requestId: request.id, status: 'dismissed' }),
      requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
    );
  }

  return requests.length;
}

/**
 * 按回合键把 pending 提问请求置为终态（dismissed）——回合回退专用原语。
 *
 * 与 `expirePendingQuestionRequests` 的区别（因此不可复用）：
 *   - 只匹配 `request_payload_json.clientRequestId === clientRequestId` 的行，
 *     不会误伤同会话其它回合的 pending 提问；
 *   - 不依赖 `expires_at`，回退发生时立即置终态；
 *   - 不做 session 全量级联（回退语义是「只作废被回退回合」）。
 *
 * 返回被置终态的请求数；无匹配行时返回 0（重复调用幂等）。
 */
export function cancelPendingQuestionRequestsByClientRequest(input: {
  sessionId: string;
  userId: string;
  clientRequestId: string;
}): number {
  const requests = sqliteAll<QuestionRequestRow>(
    `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
     FROM question_requests
     WHERE session_id = ? AND user_id = ? AND status = 'pending'
     ORDER BY created_at ASC`,
    [input.sessionId, input.userId],
  ).filter(
    (request) =>
      parseQuestionRequestClientRequestId(request.request_payload_json) === input.clientRequestId,
  );

  for (const request of requests) {
    sqliteRun(
      `UPDATE question_requests
       SET status = 'dismissed', updated_at = datetime('now')
       WHERE id = ? AND session_id = ? AND status = 'pending'`,
      [request.id, input.sessionId],
    );
    publishSessionRunEvent(
      input.sessionId,
      createQuestionRepliedEvent({ requestId: request.id, status: 'dismissed' }),
      { clientRequestId: input.clientRequestId },
    );
  }

  return requests.length;
}

/**
 * 按会话把 pending/deciding 提问请求置为终态（dismissed）——快速停止子代理专用原语。
 *
 * 与 `cancelPendingQuestionRequestsByClientRequest` 的区别（因此不可复用）：
 *   - 不做回合筛选，直接清扫该会话全部待处理提问请求；
 *   - `deciding`（父代理自动决策进行中）也必须一并作废，否则被停止的子会话会永远停在 paused；
 *   - 不触动 team resume 注册（停止子代理不等价于回退回合）。
 *
 * 返回被置终态的请求数；无匹配行时返回 0（重复调用幂等）。
 */
export function cancelPendingQuestionRequestsForSession(input: {
  sessionId: string;
  userId: string;
}): number {
  const requests = sqliteAll<QuestionRequestRow>(
    `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
     FROM question_requests
     WHERE session_id = ? AND user_id = ? AND status IN ('pending', 'deciding')
     ORDER BY created_at ASC`,
    [input.sessionId, input.userId],
  );

  let transitionedCount = 0;
  for (const request of requests) {
    const changes = sqliteRunWithChanges(
      `UPDATE question_requests
       SET status = 'dismissed', updated_at = datetime('now')
       WHERE id = ? AND session_id = ? AND status IN ('pending', 'deciding')`,
      [request.id, input.sessionId],
    );
    if (changes === 0) {
      continue;
    }

    transitionedCount += changes;
    const requestClientRequestId = parseQuestionRequestClientRequestId(
      request.request_payload_json,
    );
    publishSessionRunEvent(
      input.sessionId,
      createQuestionRepliedEvent({ requestId: request.id, status: 'dismissed' }),
      requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
    );
  }

  return transitionedCount;
}

// Corrupt-row tolerance (§0.89 class): `questions_json` is persisted via
// `JSON.stringify`, but a crash mid-write / disk error / hand-edited DB can
// leave it invalid. The pending-questions list does `rows.map(...)`, so a
// single corrupt row used to throw and 500 the WHOLE pending-question list for
// that session — blanking every pending question, not just the bad one. Return
// `null` + warn so the list path skips the bad row, mirroring the sibling
// `mapRecoveryQuestionRequestRow` (sessions.ts) / `mapQuestionRequestRow`
// (session-shared-read-routes.ts).
function mapPendingQuestionRequestRow(row: QuestionRequestRow) {
  let questions: QuestionToolInput['questions'];
  try {
    questions = JSON.parse(row.questions_json) as QuestionToolInput['questions'];
  } catch (error) {
    logGatewayWarn(
      `[questions] 提问请求 ${row.id} questions_json 解析失败，已跳过：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
  return {
    requestId: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    title: row.title,
    questions,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function questionsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/questions/pending',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'question.pending.list', undefined, {
        sessionId,
      });

      if (!ownsSession(sessionId, user.sub)) {
        step.fail('session not found');
        return reply.status(404).send({ error: '目标会话不存在。' });
      }

      // 同 `permissions/pending`：这里**刻意不**回收僵尸 `deciding`。释放职责归
      // reconcile 与批量路由入口，不归单条列表查询——挂到轮询路径上只会制造写事务。
      const requests = sqliteAll<QuestionRequestRow>(
        `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
         FROM question_requests
         WHERE session_id = ? AND status = 'pending'
         ORDER BY created_at ASC`,
        [sessionId],
      )
        .map(mapPendingQuestionRequestRow)
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      step.succeed(undefined, { count: requests.length });
      return reply.send({ requests });
    },
  );

  app.post(
    '/sessions/:sessionId/questions/reply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'question.request.reply', undefined, {
        sessionId,
      });
      const body = parseBody(replyQuestionSchema, request.body);

      if (!ownsSession(sessionId, user.sub)) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const questionRequest = sqliteGet<QuestionRequestRow>(
        `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
         FROM question_requests
         WHERE id = ? AND session_id = ?
         LIMIT 1`,
        [body.requestId, sessionId],
      );
      if (!questionRequest) {
        if (body.status === 'dismissed') {
          // 请求行已不在，但通知可能还挂着未读（被裁剪 / 历史脏数据）：按 requestId 收口，
          // 否则这条通知要等 24h TTL 才消失。
          markQuestionNotificationsActedByRequestIds({
            requestIds: [body.requestId],
            sessionId,
            userId: user.sub,
          });
          publishSessionRunEvent(
            sessionId,
            createQuestionRepliedEvent({
              requestId: body.requestId,
              status: 'dismissed',
            }),
          );
          step.succeed(undefined, {
            idempotent: true,
            requestId: body.requestId,
            status: body.status,
          });
          return reply.send({ ok: true, idempotent: true });
        }
        throw ApiError.notFound('目标提问请求不存在。');
      }
      if (questionRequest.status !== 'pending') {
        // 幂等收口：重复提交时仍把对应通知标为已处理，避免通知中心残留已处理完的条目。
        markQuestionNotificationsActedByRequestIds({
          requestIds: [body.requestId],
          sessionId,
          userId: user.sub,
        });
        publishSessionRunEvent(
          sessionId,
          createQuestionRepliedEvent({
            requestId: body.requestId,
            status: questionRequest.status === 'answered' ? 'answered' : 'dismissed',
          }),
        );
        step.succeed(undefined, {
          alreadyResolved: true,
          requestId: body.requestId,
          status: questionRequest.status,
        });
        return reply.send({ ok: true, alreadyResolved: true });
      }

      sqliteRun(
        `UPDATE question_requests
         SET status = ?, answer_json = ?, updated_at = datetime('now')
         WHERE id = ? AND session_id = ?`,
        [
          body.status,
          body.status === 'answered' ? JSON.stringify(body.answers) : null,
          body.requestId,
          sessionId,
        ],
      );

      const requestClientRequestId = parseQuestionRequestClientRequestId(
        questionRequest.request_payload_json,
      );
      publishSessionRunEvent(
        sessionId,
        createQuestionRepliedEvent({
          requestId: body.requestId,
          status: body.status,
        }),
        requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
      );

      const resumePayload =
        body.status === 'answered'
          ? parseQuestionResumePayload(questionRequest.request_payload_json)
          : null;

      // Synchronously transition the persisted session state BEFORE returning
      // the HTTP response. The frontend immediately re-fetches the recovery
      // snapshot after a successful reply; without this update the row still
      // says 'paused' while the question_request is no longer pending, which
      // causes reconcileSessionStateStatus to forcibly reset the session to
      // 'idle' and prevents the SSE attach loop from kicking in even when a
      // resume is on its way. Mirrors permissions.ts:366-370.
      setPersistedSessionStateStatus({
        sessionId,
        status: resumePayload ? 'running' : 'idle',
        userId: user.sub,
      });

      let autoSwitchedDialogueMode: DialogueMode | undefined;
      if (body.status === 'answered') {
        if (questionRequest.tool_name === 'ExitPlanMode') {
          const { planApproved } = updateSessionPlanModeForExitDecision({
            answers: body.answers,
            sessionId,
          });
          if (planApproved) {
            // 先同步落库，再续跑并返回新模式供 Chat 刷新。
            const autoSwitch = switchSessionDialogueModeToCoding({
              reason: 'plan_approved',
              sessionId,
            });
            autoSwitchedDialogueMode = autoSwitch.dialogueMode;
          }
        }
        const answeredQuestions = JSON.parse(
          questionRequest.questions_json,
        ) as QuestionToolInput['questions'];
        updateSessionClarificationState({
          answers: body.answers,
          questions: answeredQuestions,
          sessionId,
        });
        if (resumePayload) {
          const answerOutput = formatAnsweredQuestionOutput({
            questions: answeredQuestions,
            answers: body.answers,
          });
          void resumeAnsweredQuestionRequest({
            payload: {
              ...resumePayload,
              toolName: questionRequest.tool_name,
            },
            answerOutput,
            ...(autoSwitchedDialogueMode
              ? { dialogueModeAfterApproval: autoSwitchedDialogueMode }
              : {}),
            sessionId,
            userId: user.sub,
          }).catch((error) => {
            request.log.error(
              { err: error, requestId: body.requestId, sessionId },
              'failed to auto-resume answered question request',
            );
          });
        }
      }

      // 提问已回答 / 忽略：对应的 actionable 通知必须同步收口。这是「用户已经在会话里
      // 处理完、铃铛却一直亮着」的主因——此前这条通路完全不存在。
      // 位置放在所有会话状态写完之后：收口本身只写 notifications，不参与本回合的
      // 状态推进，避免在关键路径中间插入额外写事务。
      markQuestionNotificationsActedByRequestIds({
        requestIds: [body.requestId],
        sessionId,
        userId: user.sub,
      });

      // 交互消解后必须尝试消费待发队列。
      //
      // 会话处于 `paused` 期间用户追加的消息都留在队列里（前端在 paused 时把 Enter /
      // 发送键改成入队）。drain 的常规触发点是「回合收尾」——回答会续跑、自然有收尾；
      // 但**跳过（dismissed）与无 resume payload 的答复不会续跑**，没有收尾就没人消费
      // 队列，那些消息会一直积压到用户下次手动发送。
      //
      // 续跑分支刻意不调：`resumeAnsweredQuestionRequest` 是 void 启动的，此刻它的
      // in-flight 还没注册，drain 会把「就要继续跑」误判成「会话空闲」并抢先起一轮，
      // 与续跑撞成 SESSION_ALREADY_RUNNING（消息会被回填，但顺序被打乱）。
      const willResumeAfterAnswer = body.status === 'answered' && resumePayload !== null;
      if (!willResumeAfterAnswer) {
        scheduleComposerQueueAutoRun({ sessionId, userId: user.sub });
      }

      step.succeed(undefined, { requestId: body.requestId, status: body.status });
      return reply.send({
        ok: true,
        ...(autoSwitchedDialogueMode ? { dialogueMode: autoSwitchedDialogueMode } : {}),
      });
    },
  );
}

function updateSessionPlanModeForExitDecision(input: { answers: string[][]; sessionId: string }): {
  planApproved: boolean;
} {
  const session = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
    [input.sessionId],
  );
  if (!session) {
    return { planApproved: false };
  }

  const metadata = parseSessionMetadataJson(session.metadata_json);
  const shouldExit = shouldExitPlanModeFromAnswers(input.answers);
  const nextMetadata = { ...metadata, planMode: !shouldExit };
  sqliteRun("UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ?", [
    JSON.stringify(nextMetadata),
    input.sessionId,
  ]);
  return { planApproved: shouldExit };
}

function toGrillOptions(
  options: QuestionToolInput['questions'][number]['options'],
): Array<{ description?: string; label: string; recommended?: boolean }> {
  return options.map((option) => ({
    label: option.label,
    ...(option.description !== undefined ? { description: option.description } : {}),
    ...(option.recommended === true ? { recommended: true } : {}),
  }));
}

function updateSessionClarificationState(input: {
  answers: string[][];
  questions: QuestionToolInput['questions'];
  sessionId: string;
}): void {
  // 确认节点由引擎按依赖自动构造（`buildConfirmNode`），不接受模型自定义 id，
  // 否则会与引擎节点重名。模型提供的确认题只用于同步选项文案（见下）。
  const incomingConfirmQuestion = input.questions.find(
    (question) => question.nodeId === CONFIRM_NODE_ID,
  );
  const grillNodes = input.questions.flatMap((question) => {
    const nodeId = question.nodeId;
    if (typeof nodeId !== 'string' || nodeId.length === 0) return [];
    if (nodeId === CONFIRM_NODE_ID) return [];
    return [
      {
        id: nodeId,
        question: question.question,
        options: toGrillOptions(question.options),
        dependsOn: [],
      },
    ];
  });
  // 终局确认轮通常只带确认题（frontier 已空），不能因为没有新决策节点就提前返回。
  if (grillNodes.length === 0 && incomingConfirmQuestion === undefined) {
    return;
  }

  const session = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
    [input.sessionId],
  );
  if (!session) {
    return;
  }

  const metadata = parseSessionMetadataJson(session.metadata_json);
  const persisted =
    typeof metadata['clarificationState'] === 'string'
      ? parseGrillState(metadata['clarificationState'])
      : null;

  // 只有确认题、却没有已建立的决策树：没有可确认的共识，保持原状。
  if (grillNodes.length === 0 && persisted === null) {
    return;
  }

  let state =
    persisted ??
    createGrillState([...grillNodes, buildConfirmNode(grillNodes.map((node) => node.id))]);

  const knownIds = new Set(state.nodes.map((node) => node.id));
  const addedNodes = grillNodes.filter((node) => !knownIds.has(node.id));
  if (addedNodes.length > 0) {
    const previousConfirm = state.nodes.find((node) => node.id === CONFIRM_NODE_ID);
    const questionIds = [
      ...state.nodes.filter((node) => node.id !== CONFIRM_NODE_ID).map((node) => node.id),
      ...addedNodes.map((node) => node.id),
    ];
    const confirmNode = buildConfirmNode(questionIds);
    state = {
      ...state,
      nodes: [
        ...state.nodes.filter((node) => node.id !== CONFIRM_NODE_ID),
        ...addedNodes,
        previousConfirm?.answer !== undefined
          ? { ...confirmNode, answer: previousConfirm.answer }
          : confirmNode,
      ],
    };
  }

  input.questions.forEach((question, index) => {
    const nodeId = question.nodeId;
    if (typeof nodeId !== 'string' || nodeId.length === 0) return;
    const answer = (input.answers[index] ?? []).join(', ');
    if (answer.length === 0) return;
    if (nodeId === CONFIRM_NODE_ID) {
      // 确认节点的判定依据是「字面量 `confirmed` 或 recommended 项标签」，而模型给出的
      // 措辞与推荐标记都不可控（可能漏标 recommended，也可能把 recommended 标在"需修改"
      // 这类否定项上——后者会让驳回被当成确认）。因此：采纳模型给出的选项文案，但把
      // recommended 强制归位到"肯定"选项上；若整题都没有肯定选项，则保留引擎默认选项。
      const confirmOptions = toGrillOptions(question.options);
      const affirmativeIndex = confirmOptions.findIndex((option) =>
        isConfirmAffirmative(option.label),
      );
      if (affirmativeIndex >= 0) {
        const normalizedOptions = confirmOptions.map((option, index) => {
          const { recommended: _recommended, ...rest } = option;
          return index === affirmativeIndex ? { ...rest, recommended: true } : rest;
        });
        state = {
          ...state,
          nodes: state.nodes.map((node) =>
            node.id === CONFIRM_NODE_ID ? { ...node, options: normalizedOptions } : node,
          ),
        };
      }
    }
    state = applyAnswer(state, nodeId, answer);
  });

  sqliteRun("UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ?", [
    JSON.stringify({ ...metadata, clarificationState: serializeGrillState(state) }),
    input.sessionId,
  ]);
}

function ownsSession(sessionId: string, userId: string): boolean {
  const session = sqliteGet<SessionOwnershipRow>(
    'SELECT id, user_id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  return session !== undefined;
}

function parseQuestionResumePayload(
  payloadJson: string | null,
): Omit<ApprovedPermissionResumePayload, 'toolName'> | null {
  return parseApprovedPermissionResumePayload(payloadJson);
}

function parseQuestionRequestClientRequestId(payloadJson: string | null): string | null {
  if (!payloadJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
  } catch {
    return null;
  }
}
