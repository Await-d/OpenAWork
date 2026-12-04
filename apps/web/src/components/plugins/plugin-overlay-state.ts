/**
 * 插件挂件的**标准状态判定**（纯函数，零 DOM、零 React）。
 *
 * 契约：插件只声明「状态 → 素材」映射（`openawork.ui.overlays[].states`），
 * 状态语义完全由宿主决定。这里就是那份语义的唯一实现。
 *
 * 优先级（从高到低）：
 *   `waiting`  > `thinking` > `error` > `idle`
 *
 * 已知限制：`tool` 态**本期不产出**。细分「正在跑工具」需要一条全局 run-event
 * 总线，而当前前端只有会话级运行态（`session-list-events`）与待处理交互快照。
 * 契约里保留该状态名，插件可以提前声明素材，等宿主具备判定能力后自动生效。
 */

/** 与 `openawork.ui.overlays[].states` 的键一一对应。 */
export type PluginOverlayPhase = 'idle' | 'thinking' | 'tool' | 'waiting' | 'error';

/** 宿主对单个会话掌握的运行事实。 */
export interface OverlaySessionFacts {
  readonly state: 'idle' | 'running' | 'paused';
  readonly lastTurnStatus?: 'completed' | 'cancelled' | 'error' | null;
}

export interface OverlayStateInput {
  readonly sessions: ReadonlyMap<string, OverlaySessionFacts>;
  /** 是否存在待审批 / 待回答（来自 `getSessionPendingInteractionSnapshot`）。 */
  readonly hasPendingInteraction: boolean;
}

/**
 * 解析当前应展示的状态。
 *
 * `waiting` 覆盖 `paused` 会话：暂停的真实语义就是「在等审批 / 等回答」，
 * 把它归到 `thinking` 会让宠物一直做思考动作，用户看不出自己在被等待。
 */
export function resolveOverlayPhase(input: OverlayStateInput): PluginOverlayPhase {
  let running = 0;
  let paused = 0;
  let failed = 0;

  for (const facts of input.sessions.values()) {
    if (facts.state === 'running') {
      running += 1;
      continue;
    }
    if (facts.state === 'paused') {
      paused += 1;
      continue;
    }
    if (facts.lastTurnStatus === 'error') {
      failed += 1;
    }
  }

  if (paused > 0 || input.hasPendingInteraction) return 'waiting';
  if (running > 0) return 'thinking';
  if (failed > 0) return 'error';
  return 'idle';
}

/**
 * 选出当前该用哪个状态的素材。
 *
 * 三级回落，**缺一档就会让挂件整块消失**：
 *   1. 目标状态有素材 → 用它；
 *   2. 否则 `idle` 有素材 → 用 `idle`（最常见的声明方式：只画一个静态形象）；
 *   3. 否则取**任意**已加载状态 → 只用 `thinking` / `waiting` 而不声明 `idle`
 *      是合法写法，此时若返回 `'idle'`，调用方查表拿到 `undefined` 会渲染成空白。
 *
 * 一个状态都没加载成功时返回空串，调用方据此跳过渲染（素材全 404 的插件
 * 不该在页面上留下一个不可见的空盒子）。
 */
export function pickStateAssetKey(phase: PluginOverlayPhase, available: readonly string[]): string {
  if (available.includes(phase)) return phase;
  if (available.includes('idle')) return 'idle';
  return available[0] ?? '';
}
