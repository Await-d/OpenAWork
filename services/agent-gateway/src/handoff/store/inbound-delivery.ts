import type { InputImageContent, MessageContent } from '@openAwork/shared';
import { sqliteRun, sqliteTransaction } from '../../infra/db.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import { buildUserInputContent } from '../../message/input-image-content.js';
import {
  findUserInputFileMeta,
  maybeOffloadUserInputContent,
} from '../../session/user-input-file-offload.js';
import { submitInboundMessage, type SubmitInboundInput } from './inbound-store.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function submitInboundWithHistory(
  input: SubmitInboundInput & { requestId: string | null; roleLayer: string | null },
) {
  // 用户长输入自动落盘（与普通会话 `persistStreamUserMessage` 同一机制）：
  // 原文写进工作区 `.openAwork/user-input/`，text part 挂 `metadata.userInputFile`，
  // 模型视图换成文件索引；`part.text` 仍是原文供 UI / 编辑重发使用。
  //
  // 文件 I/O 必须在 `sqliteTransaction` 之外做（同步 bun:sqlite 抢锁期间整个事件
  // 循环停摆）；写盘失败 / SSH 远端工作区时 `maybeOffloadUserInputContent` 原样
  // 返回，后续行为与未接入前一致。
  let preparedPayload: unknown = input.payload;
  let userInputContent: MessageContent[] | null = null;
  if (isRecord(input.payload)) {
    const sanitizedPayload = { ...input.payload };
    // `userInputFile` 只能由网关落盘后写入，禁止客户端伪造后透传给编排层。
    delete sanitizedPayload['userInputFile'];
    preparedPayload = sanitizedPayload;
    if (input.messageType === 'user_input') {
      const text = typeof sanitizedPayload['text'] === 'string' ? sanitizedPayload['text'] : '';
      const inputParts = Array.isArray(sanitizedPayload['inputParts'])
        ? (sanitizedPayload['inputParts'] as InputImageContent[])
        : undefined;
      const content = buildUserInputContent(text, inputParts);
      if (content.length > 0) {
        const offloaded = maybeOffloadUserInputContent({
          sessionId: input.toSessionId,
          userId: input.userId,
          content,
        });
        const meta = findUserInputFileMeta(offloaded);
        if (meta) {
          preparedPayload = { ...sanitizedPayload, userInputFile: meta };
        }
        userInputContent = offloaded;
      }
    }
  }

  return sqliteTransaction(() => {
    const result = submitInboundMessage({ ...input, payload: preparedPayload });
    if (input.messageType !== 'user_input') return result;
    if (!result.reused && userInputContent && userInputContent.length > 0) {
      appendSessionMessageV2({
        sessionId: input.toSessionId,
        userId: input.userId,
        role: 'user',
        content: userInputContent,
        clientRequestId: input.requestId,
      });
    }
    if (input.roleLayer === 'reception')
      sqliteRun(
        `INSERT OR IGNORE INTO team_inbound_outbox (inbound_id, request_id) VALUES (?, ?)`,
        [result.record.id, input.requestId ?? `team-inbound:${result.record.id}`],
      );
    return result;
  });
}

export function recordInboundOutcome(sessionId: string, requestId: string, outcome: unknown): void {
  sqliteRun(
    `UPDATE team_inbound_outbox SET outcome_json = ?, updated_at = datetime('now')
    WHERE request_id = ? AND inbound_id IN (SELECT id FROM session_inbound_messages WHERE to_session_id = ?)`,
    [JSON.stringify(outcome), requestId, sessionId],
  );
}
