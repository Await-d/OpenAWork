/**
 * 子调用全文（`run_code` / `batch` 的 spill 落盘）的读取面。
 *
 * ```
 * GET /sessions/:sessionId/sub-call-outputs/:toolCallId/:index
 * ```
 *
 * ## 为什么需要这条路由
 *
 * `run_code` 的子调用只把 300 字符**预览**回传模型（`tool_result.calls[].preview`），
 * 全文由 `tools/sandbox/sub-call-output-spill.ts` 落到
 * `<dataDir>/tool-outputs/<sessionId>/` 下。此前那份全文只有网关内部能读（`run_code`
 * 重放时自己取回），**前端拿不到** —— 于是卡片上永远只能显示被截断的头部，
 * 用户看不到自己刚跑的那条 `bash` / `read` 到底输出了什么。
 *
 * 这条路由把「落盘全文」暴露成一个只读 HTTP 面。它**不是**新的存储：数据仍由既有的
 * `tool-output-spill` 生命周期管理（会话删除时清理、启动时清 7 天过期）。
 *
 * ## 契约
 *
 * - `200 { kind: 'string' | 'json', text }`：`text` 是序列化后的正文，
 *   `kind === 'json'` 时为 `JSON.stringify(原始值)`，客户端可据 `kind` 决定是否
 *   `JSON.parse` —— 只给字符串会让调用方永远拿到文本，丢掉「原值是对象」这个事实。
 * - `400`：`index` 不是非负整数。
 * - `404 { error }`：会话不属于调用者，**或**该子调用没有落盘。
 *
 * ## 为什么「没有落盘」用 404，而不是 500 / 204
 *
 * spill 是**可丢弃的加速层**（写失败只告警、7 天过期、会话删除即清），所以
 * 「文件不在」是完全正常的状态，不是错误：
 *   - 500 会让「这份数据本来就没有」被 UI 当成后端故障，触发重试与错误提示；
 *   - 204 是「成功但没有内容」，与 200 的形态差异会让客户端要写两条解析分支，
 *     而语义上「没有这条全文」与「没有这个资源」是同一件事；
 *   - 404 是客户端已有认知的「查不到」，客户端只需回退到 preview 即可。
 *
 * ## 为什么归属不符必须与「不存在」不可区分
 *
 * 若「不是你的会话」返回 403 而「没有落盘」返回 404，攻击者就能用同一个
 * `(sessionId, toolCallId, index)` 组合做**存在性探测**：403 说明会话 id 真实存在，
 * 404 说明不存在，据此可以枚举别人的会话 id 与它们跑过哪些工具调用。因此两者
 * 必须折叠成**同一个** 404 + 同一段文案 —— 响应里任何差异（状态码、文案、耗时特征）
 * 都是泄漏面。这也是 `routes/artifacts.ts` 的产物下载路由的既有口径。
 */

import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { getSessionOwnerUserId } from '../tools/sandbox/session-context.js';
import { readSubCallOutput } from '../tools/sandbox/sub-call-output-spill.js';

/**
 * 对外错误文案。
 *
 * 归属不符与全文缺失**共用同一条消息**（见文件头「为什么归属不符必须与不存在不可区分」），
 * 所以这里刻意只有一个键：让「加一条更精确的消息」这件事在代码层面就不顺手。
 */
const SUB_CALL_OUTPUT_NOT_FOUND = '目标子调用结果不存在。';
const SUB_CALL_OUTPUT_INDEX_INVALID = '子调用序号必须是非负整数。';

/**
 * 解析路径里的序号。
 *
 * 只接受纯十进制数字（`/^\d+$/`）：`Number.parseInt('1.5')` 会得到 `1`、
 * `Number(' 1')` 会得到 `1`、`Number('-1')` 是负数 —— 都指向**另一条** spill 文件，
 * 等于让客户端用非法输入读到了一条它没请求的结果。宁可 400。
 *
 * 上界用 `Number.isSafeInteger`：spill 键是 `<id>__c<index>` 的字符串拼接，
 * 超出安全整数范围时格式化结果会出现指数形式（`1e+21`），永远命中不了真实文件，
 * 却会白白多一次磁盘 stat。
 */
function parseSubCallIndex(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 把落盘记录还原成传输用的文本。
 *
 * `kind === 'json'` 时重新序列化一次：spill 文件里存的是「原文 + 类型标记」，
 * 直接回传 raw 文本也行，但那样 `text` 的形态会随写入方的序列化选项漂移
 * （缩进、键序）。统一走一次 `JSON.stringify` 让出口形态稳定。
 *
 * `JSON.stringify` 的返回类型包含 `undefined`（值为 `undefined` / 函数时），
 * 而这里不可能出现 —— `readSubCallOutput` 的 `value` 来自 `JSON.parse`。
 * 仍然显式兜底成 `'null'`：路由层不依赖「上游一定不会返回 undefined」这种隐式前提。
 */
function serializeRecordText(record: { kind: 'string' | 'json'; value: unknown }): string {
  if (record.kind === 'string') return String(record.value);
  return JSON.stringify(record.value) ?? 'null';
}

export async function subCallOutputRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { sessionId: string; toolCallId: string; index: string } }>(
    '/sessions/:sessionId/sub-call-outputs/:toolCallId/:index',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = request.user as JwtPayload;
      const { index: rawIndex, sessionId, toolCallId } = request.params;

      const index = parseSubCallIndex(rawIndex);
      if (index === null) {
        return reply.status(400).send({ error: SUB_CALL_OUTPUT_INDEX_INVALID });
      }

      // 归属判定先于读取：先读文件再判归属会让「别人的会话」也走到磁盘 IO，
      // 既浪费又给未授权请求留了一条可测量的时间侧信道。
      const ownerUserId = getSessionOwnerUserId(sessionId);
      if (ownerUserId === null || ownerUserId !== user.sub) {
        return reply.status(404).send({ error: SUB_CALL_OUTPUT_NOT_FOUND });
      }

      // `readSubCallOutput` 对「文件不存在 / 内容不完整 / 格式不认识」一律返回 null，
      // 从不抛错（它是可丢弃数据，抛错会把「回退到 preview」升级成「整个请求失败」）。
      // 因此这里不需要 try/catch —— 任何异常形态都已被上游折叠成同一个 404。
      const record = readSubCallOutput({ index, sessionId, toolCallId });
      if (record === null) {
        return reply.status(404).send({ error: SUB_CALL_OUTPUT_NOT_FOUND });
      }

      return reply.send({ kind: record.kind, text: serializeRecordText(record) });
    },
  );
}
