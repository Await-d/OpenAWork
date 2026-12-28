import type { SessionStateStatus } from '../../../components/conversation-runtime/session/session-runtime.js';
import type { TeamRoleLayer } from '../../../stores/team/team-events.js';
import {
  computeExponentialRetryDelay,
  formatRecoverableLoadError,
} from '../hooks/recoverable-read-model.js';

const TEAM_CONVERSATION_RECOVERY_RETRY_BASE_MS = 2_000;
const TEAM_CONVERSATION_RECOVERY_RETRY_MAX_MS = 30_000;
const TEAM_CONVERSATION_PROVIDERS_RETRY_BASE_MS = 2_000;
const TEAM_CONVERSATION_PROVIDERS_RETRY_MAX_MS = 30_000;
/** 默认加载最近 50 轮（与 MultiLayerFeed / LayerChat 窗口一致）。 */
export const TEAM_CONVERSATION_INITIAL_TURN_LIMIT = 50;
/** 上滑无感加载：每次再扩 50 轮。 */
export const TEAM_CONVERSATION_LOAD_MORE_TURN_INCREMENT = 50;

/**
 * **每个子会话**回多少轮消息（`/recovery` 的 `childTurnLimit`）。
 *
 * team 与 chat 的差别：层级卡片墙 / 合并 feed 真的会渲染子会话正文（折叠态看最新
 * 一条、展开态看最近若干条），所以不能像 chat 那样置 0。但也没有理由跟随主会话的
 * 50 轮——实测每个子会话 10 轮就可能到 1~3 MiB，8 个子会话就把响应推到 20 MiB 量级，
 * 而卡片能呈现的只是末尾几条。完整转录属于「打开该层会话」的场景，走
 * `GET /sessions/:id`（`LayerConversationDrawer`），不从快照里拿。
 */
export const TEAM_CONVERSATION_CHILD_TURN_LIMIT = 10;
/**
 * 团队会话快照轮询时，向 `/recovery` 索取的活跃 run events 条数上限。
 *
 * 该 hook 的 runEvents 只喂 `TeamRunEventsPreview`：先把连续 `text_delta` 合并成条目，
 * 再 `slice(-8)` 取最后 8 条渲染。原始 delta 的条数远多于条目数，200 条原始事件已经
 * 覆盖远超 8 条合并后条目所需的窗口，同时把单次响应钉在常数体积。
 *
 * 取有界窗口是**必需**的而非优化：活跃 scope（clientRequestId）的 run event 行数随这一
 * 轮 run 的时长只增不减（每个 delta chunk 一行，retention 只按 scope 保留、在飞 scope
 * 永不清理），而本 hook 在 `sessionStateStatus === 'running'` 期间每 2.5s 轮询一次。
 * 不设上限时单次请求要全量读 + 逐行 JSON.parse + 整包回传，轮询越久越慢。
 */
export const TEAM_RECOVERY_RUN_EVENT_LIMIT = 200;

/** 团队会话快照的常规轮询间隔（会话 running / paused、本端没有在收当前会话 token 时）。 */
export const TEAM_CONVERSATION_POLL_INTERVAL_MS = 2_500;

/**
 * 「本端正在收当前会话的 SSE token」期间使用的降频间隔。
 *
 * 为什么不能像历史实现那样直接跳过轮询：multi-attach / startStream 只把当前会话的
 * `text_delta` 逐 token 交给流层，**子会话（各层级角色）的工具调用、消息边界、终态
 * 都不走那条通道**。一旦跳过轮询，只要当前会话还在流式（团队协作里几乎全程），
 * 各层级卡片的数据就停在最后一次快照上 —— 现象是「主对话在动、层级卡片不动」，
 * 用户只能刷新页面。降频而不停摆，是两条数据源之间的最小妥协。
 */
export const TEAM_CONVERSATION_ACTIVE_POLL_INTERVAL_MS = 5_000;

/**
 * 空闲期的运行态低频探测间隔（事件通道正常时）。
 *
 * 与 chat 页 `use-session-recovery-polling` 同口径：`session.state.changed` 是亚秒级
 * 通道，但它不持久化、不重放——WS 重连窗口内（或刷新页面后快照拿到 idle、后台流稍后
 * 才注册运行线程的竞态里）本端收不到 running 事件。空闲时仍定期打一次轻量 `/status`
 * 才能在「页面先停在 idle」的情况下发现会话已经跑起来并触发自动 attach。
 */
export const TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_MS = 15_000;

/**
 * 空闲期探测间隔（`/notification-events` 事件通道未连接时）。
 *
 * 通道断开时收不到 `session.state.changed`，探测就是唯一发现后台起轮的手段，
 * 退到与忙时轮询同级的 3s 节拍；连接恢复后自动回到 15s。
 */
export const TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_DEGRADED_MS = 3_000;

/**
 * 子会话收到「内容类但非正文」事件（工具调用 / 工具结果 / 进度）后，合并刷新快照的窗口。
 *
 * 这类事件一条回合里可能上百条，逐条 `reload()` 会把 `/recovery` 打成热点；
 * 但完全不刷新又会让层级卡片停在旧内容上（工具调用与消息边界只有快照里才有）。
 */
export const TEAM_CHILD_SESSION_REFRESH_DEBOUNCE_MS = 600;

export function computeTeamConversationRecoveryRetryDelay(attempt: number): number {
  return computeExponentialRetryDelay({
    attempt,
    baseMs: TEAM_CONVERSATION_RECOVERY_RETRY_BASE_MS,
    maxMs: TEAM_CONVERSATION_RECOVERY_RETRY_MAX_MS,
  });
}

export function formatTeamConversationRecoveryLoadError(input: {
  hasCachedSnapshot: boolean;
  nextRetryAtMs?: number | null;
  result: { errorMessage?: string; retryable: boolean };
}): string {
  return formatRecoverableLoadError({
    baseMessage: input.result.errorMessage ?? '加载团队会话快照失败。',
    hasRetainedData: input.hasCachedSnapshot,
    nextRetryAtMs: input.nextRetryAtMs,
    retainedDataLabel: '会话快照',
    retryable: input.result.retryable,
  });
}

export function computeTeamConversationProvidersRetryDelay(attempt: number): number {
  return computeExponentialRetryDelay({
    attempt,
    baseMs: TEAM_CONVERSATION_PROVIDERS_RETRY_BASE_MS,
    maxMs: TEAM_CONVERSATION_PROVIDERS_RETRY_MAX_MS,
  });
}

export function formatTeamConversationProvidersLoadError(input: {
  hasCachedProviders: boolean;
  nextRetryAtMs?: number | null;
  result: { errorMessage?: string; retryable: boolean };
}): string {
  return formatRecoverableLoadError({
    baseMessage: input.result.errorMessage ?? '加载 Provider 列表失败。',
    hasRetainedData: input.hasCachedProviders,
    nextRetryAtMs: input.nextRetryAtMs,
    retainedDataLabel: 'Provider 列表',
    retryable: input.result.retryable,
  });
}

export function resolveSessionSidebarRunState(
  streaming: boolean,
  sessionStateStatus: SessionStateStatus | null,
): 'idle' | 'running' | 'paused' {
  if (streaming || sessionStateStatus === 'running') {
    return 'running';
  }
  if (sessionStateStatus === 'paused') {
    return 'paused';
  }
  return 'idle';
}

export function isSessionBusyForSidebar(
  streaming: boolean,
  sessionStateStatus: SessionStateStatus | null,
): boolean {
  return streaming || sessionStateStatus === 'running' || sessionStateStatus === 'paused';
}

export function toTeamRoleLayer(value: string | null | undefined): TeamRoleLayer | null {
  switch (value) {
    case 'user':
    case 'reception':
    case 'pm1':
    case 'pm2':
    case 'executor':
    case 'tester':
    case 'reviewer':
      return value;
    default:
      return null;
  }
}
