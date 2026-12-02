/**
 * 任务图（`.agentdocs/tasks/<graphSessionId>.json`）的进程内互斥。
 *
 * ## 为什么需要
 *
 * `AgentTaskStoreImpl` 的形态是「整份 JSON 覆写」：`load()` 每次从磁盘读全量并返回
 * 一份独立对象，`save()` 把内存里的整张图序列化后原子覆写文件。`enqueueWrite` 只保证
 * 两次写不会撕裂文件，**完全阻止不了后写者覆盖先写者**——因为调用方一律是
 * 「load 出整张图 → 在内存里改 → save 写回」，两次 load 之间没有任何互斥。
 *
 * 现场（2026-11-30）：模型用 `batch` 并行派发两个 `subagent`。两个子调用都读到同一份
 * 旧图，各自 `addTask` 后 `save`，后写的那份把先写的那条 task 整条抹掉；先派发的子任务
 * 随后在 `runChildTaskSessionInBackground` 里查不到自己（`graph.tasks[id]` 为
 * `undefined`），于是静默放弃——子会话永久停在 0 消息，只有最后 save 的那个真的跑起来。
 * 表现为「batch 并行起多个子代理，只有一个会被启动」。
 *
 * 顶层工具调用是**串行**的（`routes/stream.ts` 的 `for` + `await sandbox.execute`），
 * 所以同一轮里多条顶层 `subagent` 不会交错；只有 `batch` 的 `Promise.all` 会并发进入
 * 同一张任务图。但「并发」不止这一条路径：子代理结算（`finalizeChildTaskRun`）、取消、
 * 会话删除、命令路由都可能与派发同时发生，因此互斥必须覆盖全部「load → 改 → save」。
 *
 * ## 用法
 *
 * 把**整段**「load → 修改 → save」放进 `withTaskGraphMutex(graphSessionId, ...)`：
 *
 * ```ts
 * const plan = await withTaskGraphMutex(sessionId, async () => {
 *   const graph = await loadTaskGraphForSession(taskManager, sessionId);
 *   // ... 判定与修改 ...
 *   await taskManager.save(graph);
 *   return plan;
 * });
 * ```
 *
 * ## 两条硬约束
 *
 * 1. **锁只覆盖图读写（毫秒级），绝不覆盖子代理执行**。把 `runChildTaskSessionInBackground`
 *    （前台模式下会跑完整个子代理，数分钟）放进来，并行派发就会退化成一串行——那等于用
 *    「功能消失」换「不覆盖」，是最糟的修法。同理，唤醒父会话（`deliverTaskCompletion`）、
 *    等待用户交互都不要持锁。
 * 2. **锁是进程内的**。网关（含桌面 sidecar）是单进程，因此足够；若将来多实例共享同一
 *    工作区目录，需要换成文件锁，而不是在这里加内存计数。
 */

/** 每个任务图一条队列：前一次 `save` 完成后才允许下一次 `load`。 */
const GRAPH_QUEUES = new Map<string, Promise<void>>();

/**
 * 串行化同一任务图上的「读-改-写」段。
 *
 * `graphSessionId` 必须是**任务图主键**（即 `loadTaskGraphForSession` 的第二个参数 /
 * 任务图文件名），不是子会话 id——同一张图上的所有写入方必须用同一个 key，否则互斥失效。
 *
 * 前一次段的失败不会卡死队列：用 `then(run, run)` 让后续段照常执行。这也是必要的——
 * 一次派发失败（例如限额拒绝）不该让这张图上的其它写入永久挂住。
 */
export async function withTaskGraphMutex<T>(
  graphSessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = GRAPH_QUEUES.get(graphSessionId) ?? Promise.resolve();
  const current = previous.then(
    () => run(),
    () => run(),
  );
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  GRAPH_QUEUES.set(graphSessionId, tail);
  try {
    return await current;
  } finally {
    // 只清理自己的尾巴：若后面已经排了新段，队列必须保留。
    if (GRAPH_QUEUES.get(graphSessionId) === tail) {
      GRAPH_QUEUES.delete(graphSessionId);
    }
  }
}

/** 仅供测试：清空队列，避免用例之间互相影响。 */
export function resetTaskGraphMutexForTest(): void {
  GRAPH_QUEUES.clear();
}
