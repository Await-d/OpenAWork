/**
 * 上下文压缩记录（审计视图）的 REST 入口。
 *
 * ```
 * GET /sessions/:sessionId/compaction-transcript?format=json|markdown
 * ```
 *
 * ## 为什么要有这个入口
 *
 * 压缩在用户眼里是个黑盒：界面只显示「已压缩上下文」，而「压掉了哪些轮次、摘要说了
 * 什么、为什么触发」全在一条 JSON marker 里。排障时（「为什么模型忘了我刚说的话」）
 * 唯一的办法是去库里翻 `message_v2`——而这恰恰是最该有入口的地方。
 *
 * ## 必须读**未过滤**的原始历史
 *
 * 被压缩掉的消息正是要展示的对象。任何走 `filterCompacted` 的投影都看不到它们，因此
 * 这里调 `listSessionMessagesV2` 且**不传 `statuses`**（传了会把 `error` 等终态过滤掉，
 * 而那些正是最该被审计的内容）。
 *
 * 也**不传 `limit`**：`listMessagesWithParts` 的默认是 `-1`（全量），传 limit 只会留下
 * 最近 N 条——而被压缩的部分恰恰在更早的位置。这与既有的 `GET /sessions/:id/messages`
 * 同口径，内存风险也同一量级。
 *
 * ## markdown 出口必须 `attachment`
 *
 * 摘要正文是**模型生成的任意文本**。浏览器内联渲染 markdown 时，`<script>` / `<iframe>`
 * 之类的注入在部分查看器里会执行。审计视图是给人看和下载的，不是给浏览器当页面跑的。
 *
 * ## JSON 出口的 `summary` 是**不可信文本**
 *
 * 同一条摘要在 JSON 里是原样字符串（`segments[].summary` 与整个 `markdown`）。任何前端
 * 消费方都**不得**把它塞进 `dangerouslySetInnerHTML` / `innerHTML` / `v-html`：内容完全
 * 由模型生成，等价于让模型直接写页面。要渲染就用文本节点（React 默认行为），或先走
 * 既有的 markdown 渲染器（它对 HTML 块做转义）。
 *
 * 这条约束写在数据出口而不是等前端踩到，是因为它**不会在本仓库里报错**——只有第三方
 * 客户端（脚本 / 插件）照着响应字段直接渲染时才会变成 XSS。
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  collectCompactionSegments,
  renderCompactionTranscriptMarkdown,
} from '../compaction/compaction-transcript.js';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { sqliteGet } from '../infra/db.js';
import { parseParams, parseQuery } from '../infra/parse-request.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';

/**
 * 压缩标记的编解码参数。
 *
 * **必须与写入侧逐字一致**（`message-v2-adapter.ts` 的 `appendCompactionMarkerMessageV2`）：
 * 差一个字就解析不出任何 marker，审计视图会静默返回「该会话没有发生过上下文压缩」——
 * 而这个结论看起来完全正常，不会有人去怀疑是参数写错了。
 */
const COMPACTION_MARKER_OPTIONS = { markerType: 'compaction_marker', source: 'openAwork' } as const;

const paramsSchema = z.object({ sessionId: z.string().min(1) });

const querySchema = z.object({
  format: z.enum(['json', 'markdown']).optional(),
});

/** 归属校验：未拥有该会话一律 404 而非 403，避免会话 id 可探测。 */
function assertSessionOwnership(sessionId: string, userId: string): void {
  const session = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw ApiError.notFound(`会话不存在：${sessionId}`);
  }
}

interface CompactionTranscriptQuery {
  format?: 'json' | 'markdown';
}

export async function sessionCompactionTranscriptRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { sessionId: string }; Querystring: CompactionTranscriptQuery }>(
    '/sessions/:sessionId/compaction-transcript',
    { onRequest: [requireAuth] },
    async (request, reply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(paramsSchema, request.params);
      const query = parseQuery(querySchema, request.query);
      const { step } = startRequestWorkflow(request, 'session.compaction_transcript', undefined, {
        sessionId,
      });

      assertSessionOwnership(sessionId, user.sub);

      // 全量、未过滤：被压缩掉的消息正是要审计的对象。
      const messages = listSessionMessagesV2({ sessionId, userId: user.sub });
      const segments = collectCompactionSegments(messages, COMPACTION_MARKER_OPTIONS);
      const markdown = renderCompactionTranscriptMarkdown({
        segments,
        sessionLabel: sessionId,
      });

      if (query.format === 'markdown') {
        step.succeed(undefined, { format: 'markdown', segmentCount: segments.length });
        return (
          reply
            .header('content-type', 'text/markdown; charset=utf-8')
            // 摘要是模型生成的任意文本，不能当页面渲染。
            .header(
              'content-disposition',
              `attachment; filename="compaction-transcript-${sessionId}.md"`,
            )
            .send(markdown)
        );
      }

      step.succeed(undefined, { format: 'json', segmentCount: segments.length });
      return {
        markdown,
        messagesScanned: messages.length,
        segmentCount: segments.length,
        segments: segments.map((segment) => ({
          coveredMessages: segment.stats.totalMessages,
          ...(segment.stats.endedAt !== undefined ? { endedAt: segment.stats.endedAt } : {}),
          index: segment.index,
          markerMessageId: segment.markerMessageId,
          ...(segment.marker.omittedMessages !== undefined
            ? { omittedMessages: segment.marker.omittedMessages }
            : {}),
          ...(segment.stats.startedAt !== undefined ? { startedAt: segment.stats.startedAt } : {}),
          summary: segment.marker.summary,
          ...(segment.marker.tailStartMessageId !== undefined
            ? { tailStartMessageId: segment.marker.tailStartMessageId }
            : {}),
          toolCalls: segment.stats.toolCalls,
          trigger: segment.marker.trigger,
        })),
        sessionId,
      };
    },
  );
}
