import type { DispatchDetail, DispatchStatus } from '@openAwork/shared';
import { createDispatchesClient, HttpError } from '@openAwork/web-client';
import { useEffect, useState } from 'react';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { DispatchPlanCard } from './dispatch-plan-card.js';

/**
 * 派工锚点在会话时间线里的挂载点。
 *
 * 消息只承担「位置 + 身份」（一条 `role: 'synthetic'` 的锚点，`metadata` 带
 * `dispatchId`），**状态一律由本组件轮询获取**。这是刻意设计：`synthetic` 消息
 * 下发上游时会降级成 `user` 角色，若按状态迁移写消息，模型会在历史里读到一串
 * 「用户说：第 2 项完成了」并可能把它当指令执行。
 *
 * 因此不变量是：同一 dispatch 的锚点消息恒为 1 条，卡片内容全部来自
 * `GET /dispatch-assistant/:id`。
 */

/** 终态之外的都会继续轮询。 */
const ACTIVE_STATUSES: ReadonlySet<DispatchStatus> = new Set<DispatchStatus>([
  'draft',
  'queued',
  'running',
  'partial',
]);

/**
 * 轮询间隔。与网关调度器的 `wake()` 周期（2s）同频——比它更快只会重复读到同一份
 * 快照，并不会更早看到状态迁移。
 */
const POLL_INTERVAL_MS = 2000;

/**
 * 卡片高度的估算值。
 *
 * 只用于虚拟化层的首帧占位；挂载后由 `ResizeObserver` 实测覆盖。估偏的代价是
 * 一次滚动位置微调，不会留下永久错位——因此这里宁可粗一点，不要引入逐像素模型。
 */
export function estimateDispatchCardHeight(itemCount: number): number {
  const rows = Math.max(1, Math.min(itemCount, 20));
  // 头部（标题 + 状态胶囊）≈ 56，每个事项行 ≈ 44，卡片内边距 ≈ 24。
  return 56 + rows * 44 + 24;
}

export interface DispatchAnchorCardProps {
  dispatchId: string;
  /** 锚点生成时的事项数，仅用于首帧高度占位。 */
  itemCount: number;
}

export function DispatchAnchorCard({ dispatchId, itemCount }: DispatchAnchorCardProps) {
  const [detail, setDetail] = useState<DispatchDetail | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const auth = useAuthStore.getState();
    const token = auth.accessToken;
    // 未登录时不发请求也不报错：锚点仍然占位，等登录态就绪后本 effect 依赖不会触发，
    // 因此这里只做静默跳过（重挂载时会重新尝试）。
    if (!token) return;

    const client = createDispatchesClient(auth.gatewayUrl);
    const controller = new AbortController();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async (): Promise<void> => {
      try {
        const next = await client.detail(token, dispatchId, controller.signal);
        if (disposed) return;
        setDetail(next);
        setUnavailable(false);
        if (ACTIVE_STATUSES.has(next.status)) {
          timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
        }
      } catch (error) {
        if (disposed) return;
        // 401（登录失效）/ 404（记录被删或派工被停用）都是不可自愈的，停止轮询，
        // 否则会每 2s 打一次必然失败的请求，且用户看不到任何原因。
        if (error instanceof HttpError && (error.status === 401 || error.status === 404)) {
          setUnavailable(true);
          return;
        }
        // 其余（网络抖动 / 5xx）继续重试：状态迁移是后台发生的，短时读失败不该
        // 让卡片永久停在旧快照上。
        timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
      }
    };

    void tick();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    };
  }, [dispatchId]);

  if (unavailable) {
    return (
      <div
        className="dispatch-anchor"
        data-component="dispatch-anchor"
        data-state="unavailable"
        style={{ minHeight: estimateDispatchCardHeight(itemCount) }}
      >
        <p className="dispatch-anchor__hint">这条派工已不可读取，可能已被删除或网关未启用派工。</p>
      </div>
    );
  }

  if (!detail) {
    return (
      <div
        className="dispatch-anchor"
        data-component="dispatch-anchor"
        data-state="loading"
        aria-busy="true"
        style={{ minHeight: estimateDispatchCardHeight(itemCount) }}
      >
        <p className="dispatch-anchor__hint">正在读取派工进度…</p>
      </div>
    );
  }

  return (
    <div className="dispatch-anchor" data-component="dispatch-anchor" data-state="ready">
      <DispatchPlanCard detail={detail} />
    </div>
  );
}
