import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetTaskGraphMutexForTest, withTaskGraphMutex } from '../../task/task-graph-mutex.js';

/**
 * 任务图并发的回归。
 *
 * 现场（2026-11-30）：模型用 `batch` 并行派发两个 `subagent`。两个子调用都读到同一份
 * 旧图、各自 `addTask` 后 `save`，后写者把先派发的那条 task 整条覆盖掉；先派发的子代理
 * 随后在 `runChildTaskSessionInBackground` 里查不到自己而静默放弃——子会话永久停在
 * 0 消息，只有最后 save 的那个真的跑起来。表现为「batch 并行起多个子代理，只有一个
 * 会被启动」。
 *
 * 这里用「并发 addTask」把同一个失效链压成最小复现：`withTaskGraphMutex` 包裹的
 * 「load → 改 → save」必须串行，两条 task 都要留在图里。
 */

const GRAPH_ID = 'graph-concurrency-test';
let projectRoot = '';

beforeEach(async () => {
  resetTaskGraphMutexForTest();
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'openawork-task-graph-'));
});

afterEach(async () => {
  resetTaskGraphMutexForTest();
  await fs.rm(projectRoot, { recursive: true, force: true });
});

/** 在锁内完成一次「load → addTask → save」，中间刻意让出事件循环放大竞态窗口。 */
async function addTaskUnderLock(title: string): Promise<void> {
  await withTaskGraphMutex(GRAPH_ID, async () => {
    const manager = new AgentTaskManagerImpl();
    const graph = await manager.loadOrCreate(projectRoot, GRAPH_ID);
    // 让出若干轮事件循环：没有互斥时，并发的另一段会在这里读到同一份旧图。
    await new Promise((resolve) => setTimeout(resolve, 10));
    manager.addTask(graph, {
      title,
      description: title,
      status: 'pending',
      blockedBy: [],
      priority: 'medium',
      tags: ['test'],
    });
    await manager.save(graph);
  });
}

/** 不加锁的同款写入，用于证明「锁是这条缺陷的唯一分界」。 */
async function addTaskWithoutLock(title: string): Promise<void> {
  const manager = new AgentTaskManagerImpl();
  const graph = await manager.loadOrCreate(projectRoot, GRAPH_ID);
  await new Promise((resolve) => setTimeout(resolve, 10));
  manager.addTask(graph, {
    title,
    description: title,
    status: 'pending',
    blockedBy: [],
    priority: 'medium',
    tags: ['test'],
  });
  await manager.save(graph);
}

describe('任务图互斥', () => {
  it('并发派发两条任务时两条都必须留在图里', async () => {
    await Promise.all([addTaskUnderLock('任务 A'), addTaskUnderLock('任务 B')]);

    const manager = new AgentTaskManagerImpl();
    const graph = await manager.loadOrCreate(projectRoot, GRAPH_ID);
    const titles = Object.values(graph.tasks).map((task) => task.title);
    expect(titles.sort()).toEqual(['任务 A', '任务 B']);
  });

  it('不加锁的并发写入会互相覆盖（根因说明；store 若改合并写需同步调整本用例）', async () => {
    await Promise.all([addTaskWithoutLock('任务 A'), addTaskWithoutLock('任务 B')]);

    const manager = new AgentTaskManagerImpl();
    const graph = await manager.loadOrCreate(projectRoot, GRAPH_ID);
    // 后写者整份覆写：只剩一条。这条断言是「为什么必须加锁」的证据，
    // 而不是期望行为——一旦 store 改成逐条 upsert / 合并写，请删掉本用例。
    expect(Object.keys(graph.tasks)).toHaveLength(1);
  });

  it('同一张图的写入段严格串行，不交错', async () => {
    const trace: string[] = [];
    const run = (label: string) =>
      withTaskGraphMutex(GRAPH_ID, async () => {
        trace.push(`${label}:enter`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        trace.push(`${label}:exit`);
      });

    await Promise.all([run('A'), run('B')]);

    expect(trace).toEqual(['A:enter', 'A:exit', 'B:enter', 'B:exit']);
  });

  it('前一段抛错不会卡死后续写入', async () => {
    await expect(
      withTaskGraphMutex(GRAPH_ID, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await addTaskUnderLock('失败之后的写入');

    const manager = new AgentTaskManagerImpl();
    const graph = await manager.loadOrCreate(projectRoot, GRAPH_ID);
    expect(Object.values(graph.tasks).map((task) => task.title)).toEqual(['失败之后的写入']);
  });

  it('不同任务图之间互不阻塞', async () => {
    const started: string[] = [];
    const runOn = (graphId: string) =>
      withTaskGraphMutex(graphId, async () => {
        started.push(graphId);
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

    await Promise.all([runOn('graph-1'), runOn('graph-2')]);
    // 两个不同的 key 同时进入，说明锁的粒度是任务图而不是全局。
    expect(started).toEqual(['graph-1', 'graph-2']);
  });
});
