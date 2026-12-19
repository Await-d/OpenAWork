export const MAX_AUTO_RECONNECT_ATTEMPTS = 5;

const RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 10_000, 15_000] as const;

/** 第 `attempt` 次自动重连前的等待时间（1 基，超出上限沿用最后一档）。 */
export function resolveReconnectDelayMs(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt <= 0) return RETRY_DELAYS_MS[0];
  const index = Math.min(Math.floor(attempt) - 1, RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[index]!;
}

export interface GatewayReconnectSummary {
  title: string;
  detail: string;
  attemptText: string | null;
  waitSeconds: number | null;
}

export interface GatewayReconnectInput {
  internetConnected: boolean;
  checking: boolean;
  reachable: boolean | null;
  retryAttempt: number;
  maxAttempts?: number;
  nextRetryAt: number | null;
}

export function summarizeGatewayReconnect(
  input: GatewayReconnectInput,
  now: number,
): GatewayReconnectSummary {
  const maxAttempts = input.maxAttempts ?? MAX_AUTO_RECONNECT_ATTEMPTS;
  if (!input.internetConnected) {
    return {
      title: '等待设备网络',
      detail: 'Wi-Fi 或蜂窝数据恢复后会自动重新检查 Gateway。',
      attemptText: null,
      waitSeconds: null,
    };
  }
  if (input.checking) {
    return {
      title: input.retryAttempt > 0 ? '正在自动重连' : '正在检查 Gateway',
      detail: '正在验证当前网关地址是否可达。',
      attemptText:
        input.retryAttempt > 0
          ? `第 ${Math.min(input.retryAttempt, maxAttempts)} / ${maxAttempts} 次`
          : null,
      waitSeconds: null,
    };
  }
  if (input.reachable === true) {
    return {
      title: '连接正常',
      detail: '设备网络与 Gateway 均可达，无需重连。',
      attemptText: null,
      waitSeconds: null,
    };
  }
  if (input.reachable === null) {
    return {
      title: '等待检查',
      detail: '点击「立即重试」检查 Gateway 连接。',
      attemptText: null,
      waitSeconds: null,
    };
  }
  if (input.nextRetryAt !== null) {
    const waitSeconds = Math.max(0, Math.ceil((input.nextRetryAt - now) / 1_000));
    return {
      title: '等待自动重连',
      detail: `将在 ${waitSeconds} 秒后发起第 ${Math.min(
        Math.max(input.retryAttempt, 1),
        maxAttempts,
      )} 次重试。`,
      attemptText: `第 ${Math.min(Math.max(input.retryAttempt, 1), maxAttempts)} / ${maxAttempts} 次`,
      waitSeconds,
    };
  }
  if (input.retryAttempt >= maxAttempts) {
    return {
      title: '自动重连已暂停',
      detail: `已连续尝试 ${maxAttempts} 次仍不可达，请检查 Gateway 地址或网络后手动重试。`,
      attemptText: `第 ${maxAttempts} / ${maxAttempts} 次`,
      waitSeconds: null,
    };
  }
  return {
    title: 'Gateway 不可达',
    detail: '点击「立即重试」重新检查连接。',
    attemptText: null,
    waitSeconds: null,
  };
}

export function formatNetworkTypeLabel(type: string): string {
  switch (type.toLowerCase()) {
    case 'wifi':
      return 'Wi-Fi';
    case 'cellular':
      return '蜂窝数据';
    case 'ethernet':
      return '有线网络';
    case 'none':
      return '无网络';
    case 'unknown':
      return '未知类型';
    default:
      return type || '未知类型';
  }
}
