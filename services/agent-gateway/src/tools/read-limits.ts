/**
 * `read` 的行窗口契约（单一来源）。
 *
 * 三条互相独立的限制，各有各的用途，**不要合并成一个数字**：
 *
 * - `DEFAULT_READ_LINE_LIMIT` / `MAX_READ_LINE_LIMIT`（都是 2000）是**模型视图**预算：
 *   默认只回 2000 行、schema 也只允许 2000，目的是提示模型用 `offset` 分页
 *   （与 `tool-output-truncator` 的 2000 行 / 50 KiB 同口径）。
 * - `MAX_READ_LINE_CHARS`（2000）限制单行长度：一行 100 KB 的 minified JSON 会独自
 *   吃光整个预算，把「文件有多少内容」这件事彻底掩盖掉。
 *
 * **要读全文请传 `full: true`，不要靠加大 `limit`。** 两个理由：
 * ① `limit` 是分页参数，加大它只是把「截断点」往后挪，永远存在读不全的文件；
 * ② 单行截断由 `MAX_READ_LINE_CHARS` 独立控制，加 `limit` 根本管不到它 ——
 *    实测现场就是「行数读全了、但某一行被切成两半」，写回后该行损坏。
 *
 * `sandbox/handlers/code.ts` 的 `withRunCodeReadDefaults` 会在调用方未显式指定
 * `limit` / `full` 时注入 `full: true`：run_code 的子结果**不进模型上下文**
 * （只有 `CODE_RUN_CALL_PREVIEW_CHARS` 字符的 preview 回传），在那里按模型视图
 * 预算截断纯属误伤（现场：读 3019 行文档只拿到前 2000 行，`tools.write` 写回时
 * 后 1019 行整段消失）。
 *
 * 三处引用必须共用本文件，**不要各写一份字面量**：`workspace-tools.ts`（zod 校验 +
 * 默认值）、`tool-parameters/filesystem.ts`（模型可见的 JSON Schema）、
 * `sandbox/handlers/code.ts`（run_code 注入值）。
 */
export const DEFAULT_READ_LINE_LIMIT = 2000;

/** 单次 `read` 允许声明的 `limit` 上限（模型可见）。读全文请用 `full`。 */
export const MAX_READ_LINE_LIMIT = 2000;

/**
 * 单行字符上限：超过就截断并追加 `...[line truncated]`。
 *
 * **`full: true` 时不生效** —— 那正是它的用途：整篇读回、原样写回。
 */
export const MAX_READ_LINE_CHARS = 2000;
