/**
 * 通用 HTTP 条件请求（`ETag` / `If-None-Match`）工具。
 *
 * 这里只放**与具体资源无关**的判定逻辑：怎么比较实体标签。至于「某个资源怎么算
 * 自己的 ETag」由各自领域决定（会话列表用 `gateway_revisions`，工作区文件用
 * `stat` 元数据），两者口径不该混在一起。
 *
 * 之所以要单独一个模块：`session/session-list-etag.ts` 与
 * `workspace/workspace-file-etag.ts` 都需要同一份比较规则。复制两份必然漂移，
 * 而这里的漂移表现为「一端发了 ETag、另一端永远拿不到 304」——不报错，只是白传
 * 一整个响应体。
 */

/**
 * 去掉弱校验前缀 `W/`，得到用于比较的裸实体标签。
 *
 * RFC 9110 的**弱比较**（`If-None-Match` 用的就是弱比较）规定比较时忽略 `W/`
 * 前缀。我们既发强 ETag（会话列表）也发弱 ETag（工作区文件，见
 * `workspace-file-etag.ts`），两侧都必须能命中：
 *
 * - 强 ETag 被客户端降级成 `W/"..."` 回传 —— 旧实现靠拼一个 `W/${expected}`
 *   硬凑，对弱 ETag 会拼成 `W/W/"..."`，于是弱 ETag 永远拿不到 304；
 * - 弱 ETag 被客户端按原样回传 —— 归一化后两侧相同。
 *
 * 归一化对两种来源是对称的，因此不会引入「本该不同却判成相同」的情况：
 * 实体标签本身的差异（size / mtime）仍在标签体内。
 */
function normalizeEntityTag(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

/**
 * 判定 `If-None-Match` 是否命中给定 ETag。
 *
 * 按 RFC 9110 处理：逗号分隔的多值、`*` 通配、以及弱校验前缀 `W/`（见
 * {@link normalizeEntityTag}）。
 *
 * `headerValue` 为 `undefined` / 空串 / 全空白时返回 `false`——没有条件头就是
 * 一次普通请求，必须回完整响应，不能把「没带条件」误判成「条件命中」。
 */
export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (headerValue === undefined || headerValue.trim().length === 0) {
    return false;
  }
  const expected = normalizeEntityTag(etag);
  if (expected.length === 0) {
    return false;
  }
  for (const candidate of headerValue.split(',')) {
    const value = candidate.trim();
    if (value === '*') {
      return true;
    }
    if (normalizeEntityTag(value) === expected) {
      return true;
    }
  }
  return false;
}

/**
 * 从 Fastify 的请求头里读出 `if-none-match`。
 *
 * Node 会把重复的同名头用 `, ` 合并成一个字符串（`set-cookie` 除外），所以正常
 * 情况拿到的就是 `string`。这里仍显式处理数组形态：类型上是
 * `string | string[] | undefined`，直接 `as string` 会在真的拿到数组时把整个数组
 * 塞进 `matchesIfNoneMatch` 而静默不命中（表现为「一直 200」）。
 */
export function readIfNoneMatchHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): string | undefined {
  const raw = headers['if-none-match'];
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    const joined = raw.filter((value) => value.trim().length > 0).join(', ');
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}
