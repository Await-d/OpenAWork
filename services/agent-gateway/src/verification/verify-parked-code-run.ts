/**
 * verify-parked-code-run.ts — T-02 spike：parked-run 的三个技术前提。
 *
 * 背景见 `.agentdocs/workflow/261208-PTC执行模型演进方案.md` §3.2 与
 * `docs/architecture/ptc-no-replay-plan.md`。修 D1（审批重放重复副作用）的唯一正确
 * 方向是「保住执行、不重放」，而它成立需要三件事同时为真。这个脚本**只验证前提**，
 * 不含任何产品逻辑；任一条失败，parked-run 就不该实现。
 *
 * ## a. 独立 async 任务能跨两次 HTTP 请求存活
 *
 * handler 必须返回 `ToolCallResult`，所以它不能跨请求存活。正确形态是只让**执行体
 * body** 跨请求活着：请求 1 创建 body 并立即返回 pending，请求 2 投递结果并 `await body`。
 * 若运行时在请求结束后回收未被 await 的 Promise，这条路直接不通。
 *
 * ## b. `node:vm` 内的 async 函数能跨请求恢复
 *
 * 执行体跑在 vm realm 里。它 `await` 一个由宿主 resolve 的 deferred 之后，必须在
 * **后续请求**里继续跑到完成 —— 也就是说 vm realm 的微任务仍由宿主 event loop 驱动。
 * 这一条最可能失败：vm context 是独立 realm，若其 Promise 的续体依赖已结束的
 * microtask checkpoint，恢复就会静默挂死。
 *
 * ## c. `dispose()` 能打断 body
 *
 * 方案里新增的 INV-3。TTL 到期 / 会话删除时若只是「从注册表摘掉」而不打断执行体，
 * 程序会继续跑完并继续产生副作用 —— 比 D1 本身更隐蔽（D1 至少有 `calls[]` 痕迹）。
 * 判据：reject 挂起点之后，body 必须以失败结束，且**后续步骤不再执行**。
 *
 * ## 刻意不做的事
 *
 * - 不测 GC：`vm` context 在只被 Promise 链引用时会不会被回收，无法在脚本里可靠观测。
 *   该风险留在实现阶段用「注册表持有强引用」覆盖，不在这里假装验证。
 * - 不测并发上限 / 内存占用：那是 T-03 的容量问题，不是前提问题。
 * - 不接 DB / 权限：spike 只回答「运行时行不行」。
 */

import { randomUUID } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import Fastify from 'fastify';
import { assert } from './task-verification-helpers.js';

/** 一个可由外部 settle 的挂起点。`body` 内部 `await` 它的 `promise`。 */
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让 event loop 转几圈，确保「跨请求」不是同一 tick 的巧合。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const app = Fastify({ logger: false });

  // ── 场景 a：纯宿主 async 任务 ────────────────────────────────────────────
  interface ParkedA {
    readonly deferred: Deferred<string>;
    readonly body: Promise<string>;
  }
  const parkedA = new Map<string, ParkedA>();

  app.post('/a/start', async (request) => {
    const { key } = request.body as { key: string };
    const deferred = createDeferred<string>();
    // 关键：body **不 await**。它在 deferred 上挂起，而 start 请求照常返回。
    const body = (async (): Promise<string> => {
      const resumed = await deferred.promise;
      return `a:${resumed}`;
    })();
    parkedA.set(key, { deferred, body });
    return { parked: true };
  });

  app.post('/a/resume', async (request) => {
    const { key } = request.body as { key: string };
    const entry = parkedA.get(key);
    assert(entry !== undefined, 'a: 恢复请求未命中注册表');
    parkedA.delete(key); // INV-1：摘表即消费，一次 resume 只能用一次
    entry.deferred.resolve('from-request-2');
    return { value: await entry.body };
  });

  // ── 场景 b：vm realm 内的 async 函数 ────────────────────────────────────
  interface ParkedB {
    readonly deferred: Deferred<string>;
    readonly body: Promise<{ resumed: string; done: boolean; hostProcess: string }>;
  }
  const parkedB = new Map<string, ParkedB>();

  app.post('/b/start', async (request) => {
    const { key } = request.body as { key: string };
    const deferred = createDeferred<string>();
    // 只注入一个 `waitFor`：它返回宿主侧 Promise，vm 里的 await 就挂在这里。
    const context = createContext({ waitFor: () => deferred.promise }, { name: 'parked-b' });
    const body = runInContext(
      `(async () => {
         const resumed = await waitFor();
         // hostProcess 用来顺带证明这是独立 realm（未注入 process）。
         return { resumed, done: true, hostProcess: typeof globalThis.process };
       })()`,
      context,
      { filename: 'parked-b.js' },
    ) as Promise<{ resumed: string; done: boolean; hostProcess: string }>;
    parkedB.set(key, { deferred, body });
    return { parked: true };
  });

  app.post('/b/resume', async (request) => {
    const { key } = request.body as { key: string };
    const entry = parkedB.get(key);
    assert(entry !== undefined, 'b: 恢复请求未命中注册表');
    parkedB.delete(key);
    entry.deferred.resolve('vm-resumed');
    return { value: await entry.body };
  });

  // ── 场景 c：dispose 必须打断 body（INV-3）───────────────────────────────
  interface ParkedC {
    readonly gate: Deferred<void>;
    readonly executed: number[];
    readonly body: Promise<number[]>;
  }
  const parkedC = new Map<string, ParkedC>();

  app.post('/c/start', async (request) => {
    const { key } = request.body as { key: string };
    const gate = createDeferred<void>();
    const executed: number[] = [];
    // 模拟三次子调用：第 2 次撞审批挂起，dispose 后第 3 次不得执行。
    const body = (async (): Promise<number[]> => {
      for (let step = 1; step <= 3; step += 1) {
        if (step === 2) await gate.promise;
        executed.push(step);
      }
      return executed;
    })();
    parkedC.set(key, { gate, executed, body });
    return { parked: true };
  });

  app.post('/c/dispose', async (request) => {
    const { key } = request.body as { key: string };
    const entry = parkedC.get(key);
    assert(entry !== undefined, 'c: dispose 请求未命中注册表');
    parkedC.delete(key);
    entry.gate.reject(new Error('disposed'));
    let rejected = false;
    try {
      await entry.body;
    } catch (error) {
      rejected = String(error).includes('disposed');
    }
    return { rejected, executed: entry.executed };
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert(typeof address === 'object' && address !== null, '拿不到监听地址');
  const base = `http://127.0.0.1:${address.port}`;

  const post = async (path: string, key: string): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    assert(response.ok, `${path} 返回 ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };

  try {
    // ── a ──
    const keyA = `a-${randomUUID()}`;
    const startA = await post('/a/start', keyA);
    assert(startA['parked'] === true, `a: start 应返回 parked，实际 ${JSON.stringify(startA)}`);
    // 让 start 请求彻底结束、event loop 转几圈，再恢复。
    await delay(30);
    const resumeA = await post('/a/resume', keyA);
    assert(
      resumeA['value'] === 'a:from-request-2',
      `a: 期望跨请求恢复为 a:from-request-2，实际 ${JSON.stringify(resumeA)}`,
    );
    console.log('  a ✅ 独立 async 任务跨两次 HTTP 请求存活');

    // ── b ──
    const keyB = `b-${randomUUID()}`;
    const startB = await post('/b/start', keyB);
    assert(startB['parked'] === true, `b: start 应返回 parked，实际 ${JSON.stringify(startB)}`);
    await delay(30);
    const resumeB = await post('/b/resume', keyB);
    const valueB = resumeB['value'] as
      { resumed: string; done: boolean; hostProcess: string } | undefined;
    assert(valueB !== undefined, `b: 恢复没有拿到完成值，实际 ${JSON.stringify(resumeB)}`);
    assert(valueB.resumed === 'vm-resumed', `b: resumed 期望 vm-resumed，实际 ${valueB.resumed}`);
    assert(valueB.done === true, 'b: done 应为 true');
    assert(
      valueB.hostProcess === 'undefined',
      `b: vm 内不应看见宿主 process，实际 typeof process = ${valueB.hostProcess}`,
    );
    console.log('  b ✅ node:vm 内 async 函数跨请求恢复（且仍是独立 realm）');

    // ── c ──
    const keyC = `c-${randomUUID()}`;
    const startC = await post('/c/start', keyC);
    assert(startC['parked'] === true, `c: start 应返回 parked，实际 ${JSON.stringify(startC)}`);
    await delay(30);
    const disposeC = await post('/c/dispose', keyC);
    assert(disposeC['rejected'] === true, 'c: dispose 后 body 必须以失败结束');
    const executed = disposeC['executed'];
    assert(
      Array.isArray(executed) && executed.length === 1 && executed[0] === 1,
      `c: dispose 后不得继续执行后续步骤，实际 executed=${JSON.stringify(executed)}`,
    );
    console.log('  c ✅ dispose 打断 body（INV-3）');

    console.log('verify-parked-code-run: ok（a/b/c 三个前提全部成立）');
  } finally {
    await app.close();
  }
}

void main().catch((error: unknown) => {
  console.error('verify-parked-code-run: FAILED');
  console.error(error);
  process.exitCode = 1;
});
