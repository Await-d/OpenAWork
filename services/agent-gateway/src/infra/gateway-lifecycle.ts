/**
 * 网关进程生命周期标志（关闭中）。
 *
 * 用途单一：让「写库失败」在关闭期可以被识别成**预期**而非业务错误。
 *
 * ## 为什么需要它
 *
 * `app.close()` 的 `onClose` 会调 `closeDb()`，而在飞的回合并不全都归 Fastify 的
 * in-flight 管理——`runSessionInBackground`（子代理唤醒 / cron / 待发队列自动续跑 /
 * task 父代理决策）是内存里的 fire-and-forget Promise，`app.close()` 不会等它们。
 * 于是关闭顺序一旦走到 `closeDb()`，它们下一次写库必然抛 `Database has closed`。
 *
 * 不加区分时这个错误会被包装成 `STREAM_ERROR`：
 * - 推给用户一条「这一轮业务失败」的假象（真实原因是进程在退出）；
 * - 覆盖掉调用方正在处理的**原始**错误（`persistFailedRoundMessage` 就在 catch
 *   块里落库，见 `routes/stream-model-round.ts`）；
 * - 污染排障面板（2026-11-27 现场：4 个会话在同一 2 秒窗口全部报该错误）。
 *
 * ## 不变量
 *
 * - 只有 `index.ts` 的 `onClose` 可以调用 `markGatewayShuttingDown()`；
 * - 一旦置位**永不回滚**——进程正要退出，不存在「取消关闭」这回事；
 * - 生产路径不得调用 `__resetGatewayShuttingDownForTesting()`。
 *
 * 与之配套的两处消费方：
 * - `routes/stream.ts` 的外层 catch：关闭期跳过错误落库与推送；
 * - `session/composer-queue-auto-run.ts`：关闭期不再起新的一轮。
 */
let shuttingDown = false;

/** 由 `index.ts` 的 `onClose` 在**任何清理动作之前**调用。 */
export function markGatewayShuttingDown(): void {
  shuttingDown = true;
}

/** 是否处于网关关闭流程中。写库失败可据此降级为预期行为。 */
export function isGatewayShuttingDown(): boolean {
  return shuttingDown;
}

/** 仅测试使用：复位标志（生产路径不得调用）。 */
export function __resetGatewayShuttingDownForTesting(): void {
  shuttingDown = false;
}
