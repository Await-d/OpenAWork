/**
 * 网关探活状态（模块级单例）。
 *
 * 背景：`components/layout/app-sidebar/app-sidebar-hooks.ts` 与
 * `components/layout/nav/NavRail.tsx` 曾各自持有一份**逐字重复**的实现，而这两个
 * 组件常驻渲染 ⇒ 同一个网关被两套 30s interval 各探一次。多标签页时再翻倍
 * （5 个标签页 = 10 次探活 / 30s，全打在同一台网关上）。
 *
 * 现在收敛为一个共享外部 store：无论多少消费方，进程内同时只有**一个** interval
 * 与最多**一次**在飞请求，状态变化统一广播。
 *
 * 行为保持不变：
 * - 初始值 `online`（乐观），首次探活结果到达后纠正；
 * - 任何失败（含超时 / 网络错误）都归为 `offline`；
 * - `gatewayUrl` 为空时直接 `offline` 且不探活；
 * - 切换网关时回到初始乐观值并立刻重新探活。
 */

import { useCallback, useSyncExternalStore } from 'react';
import { createHealthClient } from '@openAwork/web-client';

export type GatewayStatus = 'online' | 'offline' | 'warning';

/** 探活周期（仅在有订阅者时运行）。 */
const PROBE_INTERVAL_MS = 30_000;
/** 单次探活超时。 */
const PROBE_TIMEOUT_MS = 4_000;

let activeGatewayUrl: string | null = null;
let activeClient: ReturnType<typeof createHealthClient> | null = null;
let status: GatewayStatus = 'online';
let intervalId: ReturnType<typeof setInterval> | null = null;
let probeInFlight = false;
/**
 * 探活轮次代号。每次发起探活 / 收摊都自增，旧轮次的结果不得回写状态、也不得
 * 复位新一轮的在飞标志（否则 StrictMode 的 mount→unmount→mount 会让旧请求的
 * 回调把新请求的标志清掉，导致同一周期内重复探活或探活停摆）。
 */
let probeGeneration = 0;

/**
 * 当前订阅者。用 Set 本身的大小判定是否还有消费方，**不额外维护计数器**：
 * 计数器与 Set 在同一 notify 被重复订阅时会分叉，分叉后要么定时器永不停止
 * （泄漏），要么提前停掉其他组件的探活。
 */
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function applyStatus(next: GatewayStatus): void {
  if (status === next) return;
  status = next;
  emit();
}

/**
 * 探活一次；任何失败都按 offline 处理。
 *
 * 必须留在模块级：try 内的 `healthy ? … : …` 是值块，会让 React Compiler 报
 * "Support value blocks … within a try/catch statement" 并放弃优化调用它的组件（实测）。
 */
async function probeClientOnce(
  client: ReturnType<typeof createHealthClient>,
): Promise<'online' | 'offline'> {
  try {
    const healthy = await client.check({ timeoutMs: PROBE_TIMEOUT_MS });
    return healthy ? 'online' : 'offline';
  } catch {
    return 'offline';
  }
}

async function runProbe(): Promise<void> {
  const client = activeClient;
  if (probeInFlight || client === null || activeGatewayUrl === null) {
    return;
  }
  probeInFlight = true;
  probeGeneration += 1;
  const generation = probeGeneration;
  const probedUrl = activeGatewayUrl;
  try {
    const next = await probeClientOnce(client);
    // 本轮已被收摊或被更新的一轮取代 ⇒ 结果不参与状态，标志交给新一轮。
    if (generation !== probeGeneration) {
      return;
    }
    probeInFlight = false;
    // 探活期间切换了网关 ⇒ 本次结果属于旧网关，丢弃。
    if (probedUrl !== activeGatewayUrl) {
      return;
    }
    applyStatus(next);
  } finally {
    // 保底：probeClientOnce 内部已吞掉异常，这里只为防未来改动漏复位标志。
    if (generation === probeGeneration) {
      probeInFlight = false;
    }
  }
}

function startProbing(gatewayUrl: string): void {
  if (activeGatewayUrl !== gatewayUrl) {
    activeGatewayUrl = gatewayUrl;
    activeClient = createHealthClient(gatewayUrl);
    // 切网关回到初始乐观值（与旧实现每实例 useState('online') 的语义一致）。
    applyStatus('online');
  }
  if (intervalId !== null) {
    return;
  }
  void runProbe();
  intervalId = setInterval(() => void runProbe(), PROBE_INTERVAL_MS);
}

function stopProbing(): void {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
  activeGatewayUrl = null;
  activeClient = null;
  // 作废在飞的一轮：它的回调不能再写状态，也不能继续占用在飞标志——
  // 否则重新订阅后的首次探活会被误判为「已有请求在飞」而跳过。
  probeGeneration += 1;
  probeInFlight = false;
}

function subscribeToStatus(gatewayUrl: string, notify: () => void): () => void {
  listeners.add(notify);
  if (gatewayUrl) {
    startProbing(gatewayUrl);
  } else {
    applyStatus('offline');
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      stopProbing();
    }
  };
}

function readStatus(gatewayUrl: string): GatewayStatus {
  return gatewayUrl ? status : 'offline';
}

/**
 * 当前网关的探活状态。多个组件调用共享同一份状态与同一个探活定时器。
 */
export function useGatewayStatus(gatewayUrl: string): GatewayStatus {
  const subscribe = useCallback(
    (notify: () => void) => subscribeToStatus(gatewayUrl, notify),
    [gatewayUrl],
  );
  const getSnapshot = useCallback(() => readStatus(gatewayUrl), [gatewayUrl]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
