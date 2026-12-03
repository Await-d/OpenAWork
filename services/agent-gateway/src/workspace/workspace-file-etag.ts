/**
 * 工作区文件预览的条件请求（`ETag` / `If-None-Match`）。
 *
 * ## 为什么要做
 *
 * `GET /workspace/file` 与 `GET /workspace/file/binary` 原先对**每一次**请求都完整
 * 读取并下发整份文件。聊天页的悬浮预览、右侧编辑器、HTML 预览的资源内联都会在
 * 「同一个文件」上反复请求：切回标签页、hover 复现、面板重开、索引版本变化后刷新。
 * 这些请求的响应体几乎总是与上次逐字节相同，却每次都要重传一遍。
 *
 * 实测（本机 → 公网 NAT 回流链路，553 B 文件）：单次往返 89 ms，其中网关处理只有
 * 1.0 ms。也就是说重复请求的成本几乎全在**传输**上；7 MB 文件走同一条链路要
 * 3.8 s。命中 304 之后响应体为 0 字节，只剩一个头部往返。
 *
 * ## ETag 怎么算，为什么用弱校验
 *
 * 只用 `stat` 的 `size` + `mtimeMs`，**不读文件内容**。这是本方案的关键：命中 304
 * 时整条读路径（`open` → `read` → `toString('utf8')` → `JSON.stringify` → gzip）都
 * 被跳过，304 的成本等价于一次 `stat`。若改成内容哈希，为了算 ETag 仍要把文件读
 * 一遍，收益只剩传输那一段。
 *
 * 用弱校验前缀 `W/`：标签来自元数据而非内容，理论上存在「同 size 同 mtime 但内容
 * 不同」的窗口（需要刻意用 `touch -r` 复刻时间戳，正常编辑与 `cp` / `mv` 覆盖都会
 * 推进 mtime）。弱校验的语义正是「语义等价即可」，命中 304 的最坏后果是客户端多
 * 用一次旧内容，而不会出现「内容已变却被告知没变」的强断言。`mtimeMs` 取到微秒
 * 整数，避免同一毫秒内两次写入被合并成同一个标签。
 *
 * ## 两个端点的 `Cache-Control` 刻意不同
 *
 * - 文本端点：`private, no-cache` —— 允许缓存但**每次使用前必须回源验证**。
 *   文本是用户可能正在编辑的内容，「agent 刚写完却看到旧内容」会让人基于旧版本
 *   再保存一次（数据损坏级后果），新鲜度优先于少一次往返。
 * - 二进制端点：保持既有的 `private, max-age=30` —— 图片 / PDF / 字体几乎只读，
 *   30 s 内连请求都不发是最快的路径，30 s 后才走条件请求拿 304。
 *
 * `no-cache` **不等于**不缓存（那是 `no-store`）：浏览器仍会存下响应体，304 时直接
 * 复用，省掉的正是响应体传输。
 *
 * ## 已知边界
 *
 * 客户端若在 DevTools 勾了 "Disable cache"，浏览器**不会**发送 `If-None-Match`，
 * 这里永远走完整 200。那不是实现问题，而是「禁用缓存」这个开关的语义——排查时
 * 必须先确认它没被勾上，否则会得出「ETag 没生效」的错误结论。
 */

import type { Stats } from 'node:fs';
import { matchesIfNoneMatch } from '../infra/http-etag.js';

/** ETag 只需要这两个字段，便于单测直接构造，不必伪造整个 `Stats`。 */
export type WorkspaceFileStat = Pick<Stats, 'size' | 'mtimeMs'>;

/**
 * 由 `stat` 元数据构造弱 ETag，形如 `W/"f-<size>-<mtimeMicros>"`。
 *
 * `f-` 前缀把「文件」这一类实体标签与其他资源（如会话列表的 `sessions-...`）区分开，
 * 避免两类标签在同一个客户端缓存里长得一样却语义无关。
 *
 * `mtimeMs` 是带亚毫秒小数的浮点数，这里换算成**微秒整数**再转字符串：直接
 * `String(mtimeMs)` 会让标签随浮点表示形式变化（不同 Node / 平台可能给出
 * `1796194339123.456` 与 `1796194339123.4561`），而微秒整数在 2^53 内是精确的
 * （`1e15` 量级，安全整数上限约 `9e15`）。非有限值退化成 0，不抛错——ETag 算错
 * 只会多传一次响应体，不该让预览直接失败。
 */
export function buildWorkspaceFileEtag(stat: WorkspaceFileStat): string {
  const size = Number.isFinite(stat.size) ? Math.trunc(stat.size) : 0;
  const mtimeMicros = Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs * 1000) : 0;
  return `W/"f-${size}-${mtimeMicros}"`;
}

/**
 * 判定一次文件预览请求是否可以直接回 304。
 *
 * 纯函数：入参只有 `If-None-Match` 头与 `stat`，不碰 `reply` / 文件系统，便于把
 * 「命中 / 不命中 / 没有条件头 / 弱标签回传」这些分支逐条锁死。
 *
 * 调用方必须**先**完成体积上限（413）与「是不是普通文件」（400）的判定再调这里：
 * 一个从未成功拿到过内容的客户端不该因为带了条件头就收到 304——它手里根本没有
 * 可复用的响应体。
 */
export function evaluateFileConditionalRequest(input: {
  ifNoneMatch: string | undefined;
  stat: WorkspaceFileStat;
}): { etag: string; notModified: boolean } {
  const etag = buildWorkspaceFileEtag(input.stat);
  return {
    etag,
    notModified: matchesIfNoneMatch(input.ifNoneMatch, etag),
  };
}
