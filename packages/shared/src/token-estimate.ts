/**
 * 「字符 / 媒体 → token」的**计价常量**，网关与客户端共用同一份。
 *
 * 为什么必须同源：同一个数字被两侧当成不同决策的输入——
 * - **网关**用它判定**压缩阈值**（低估 = 压得太晚 = 撞上游 413）；
 * - **客户端**用它渲染「* 估算」的上下文占用（低估 = 用户误判还剩多少空间）。
 *
 * 两侧各写一个数字、靠注释对齐，是这类常量最典型的漂移方式。
 * `services/agent-gateway/src/compaction/media-payload-estimate.ts` 的注释记录了
 * 历史上的一次真实事故：把 1.5 MiB PNG 的 base64 按编码长度计费，算出 ~548K token，
 * 于是**第一轮就误触发自动压缩**。
 */

/**
 * 非 CJK 文本的字符 / token 比。
 *
 * CJK 字符按「1 字符 = 1 token」单独计价（见网关 `estimateTokensWithCjkWeight`），
 * 本常量只适用于剩余的 Latin / 数字 / 标点部分。
 */
export const TEXT_CHARS_PER_TOKEN = 4;

/**
 * 单张内联图片的**计价上限**，与编码后的字节长度无关。
 *
 * 上游按 part 计价而非按 base64 长度计价，这里取各家 per-part 上限的较大者：
 * OpenAI `detail:high` ≈ 1100，Anthropic ≈ 1600。
 *
 * 取大是**刻意的保守方向**：低估会让压缩压得太晚（有 413 风险），高估只是让
 * 「* 估算」的数字偏大一点。
 *
 * 已知边界：不区分 `detail: 'low'`（OpenAI 约 85 token），因此小图会被高估——
 * 与「宁可高估」的取向一致，不做区分。
 */
export const ESTIMATED_IMAGE_TOKENS = 1_600;
