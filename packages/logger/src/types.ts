export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

/**
 * 工作流步骤状态。
 *
 * `cancelled` 表示「调用方已经不再等待结果」（典型是 HTTP 499：客户端在响应写回前
 * 关掉连接）。它与 `error` **必须**分开：`error` 是服务端没把事做完，`cancelled`
 * 则常常是服务端已经做完、只是没人接收。混在同一档位会让「用户切会话」这种高频
 * 动作被统计成失败，真故障反而被淹没。
 */
export type StepStatus = 'success' | 'pending' | 'error' | 'cancelled';

export interface WorkflowStep {
  name: string;
  status: StepStatus;
  message?: string;
  durationMs?: number;
  fields?: Record<string, string | number | boolean>;
  children?: WorkflowStep[];
  _startedAt?: number;
}

export interface RequestContext {
  requestId: string;
  method: string;
  path: string;
  ip?: string;
  userAgent?: string;
  startTime: number;
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: number;
  args?: unknown[];
}

export interface LoggerOptions {
  level?: LogLevel;
  ringBufferSize?: number;
  prefix?: string;
}
