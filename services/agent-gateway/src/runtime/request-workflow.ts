import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import {
  WorkflowLogger,
  createRequestContext,
  type RequestContext,
  type WorkflowStep,
} from '@openAwork/logger';
import { persistRequestWorkflowLog } from './request-workflow-log-store.js';
import {
  CLIENT_CLOSED_REQUEST_STATUS,
  decideRequestWorkflowLogPersistence,
  resolveRequestWorkflowLogMode,
  resolveRequestWorkflowLogSlowThresholdMs,
} from './request-workflow-log-sampling.js';
import { attachRequestDiagnostics } from '../infra/request-diagnostics.js';
import { readRequestQueryPath } from './request-query-path.js';

type WorkflowFields = Record<string, string | number | boolean>;

type WorkflowChildSuffix<TRoot extends string, TSuffix extends string> = TSuffix extends ''
  ? never
  : TSuffix extends TRoot
    ? never
    : TSuffix extends `${TRoot}.${string}`
      ? never
      : TSuffix;

type ActiveRequestWorkflow = {
  workflowLogger: WorkflowLogger;
  workflowContext: RequestContext;
  workflowRequestStep: WorkflowStep;
};

export type RequestWorkflowStep<TName extends string = string> = {
  child: <const TSuffix extends string>(
    suffix: WorkflowChildSuffix<TName, TSuffix>,
    message?: string,
    fields?: WorkflowFields,
  ) => RequestWorkflowStep<`${TName}.${TSuffix}`>;
  fail: (message?: string, fields?: WorkflowFields) => void;
  name: TName;
  step: WorkflowStep;
  succeed: (message?: string, fields?: WorkflowFields) => void;
};

export type RequestWorkflowScope<TRoot extends string> = {
  child: <const TSuffix extends string>(
    suffix: WorkflowChildSuffix<TRoot, TSuffix>,
    message?: string,
    fields?: WorkflowFields,
  ) => RequestWorkflowStep<`${TRoot}.${TSuffix}`>;
  root: TRoot;
  step: RequestWorkflowStep<TRoot>;
  succeed: (message?: string, fields?: WorkflowFields) => void;
  fail: (message?: string, fields?: WorkflowFields) => void;
  workflowLogger: WorkflowLogger;
  workflowContext: RequestContext;
  workflowRequestStep: WorkflowStep;
};

type StoredRequestWorkflow = ActiveRequestWorkflow & {
  cleanup?: () => void;
  /**
   * 请求开始时刻（`performance.now()`，单调时钟）。
   *
   * 采样判定要的是「本请求在事件循环里待了多久」，用 `Date.now()` 会被系统时间调整
   * 影响，且会消耗测试里对 `Date.now` 的 mock 队列（见 agent-gateway 的测量约定）。
   */
  startedAtPerfMs: number;
  workflowLogFlushed: boolean;
};

const requestWorkflows = new WeakMap<FastifyRequest, StoredRequestWorkflow>();

const resolveRequestPath = (url: string): string => url.split('?')[0] ?? url;

export function getRequestWorkflow(request: FastifyRequest): ActiveRequestWorkflow {
  const workflow = requestWorkflows.get(request);
  if (!workflow) {
    throw new Error('Request workflow logger not initialized');
  }

  return {
    workflowLogger: workflow.workflowLogger,
    workflowContext: workflow.workflowContext,
    workflowRequestStep: workflow.workflowRequestStep,
  };
}

export function startRequestStep(
  request: FastifyRequest,
  name: string,
  message?: string,
  fields?: WorkflowFields,
): WorkflowStep {
  const { workflowLogger, workflowRequestStep } = getRequestWorkflow(request);
  return workflowLogger.startChild(workflowRequestStep, name, message, fields);
}

function assertWorkflowChildSuffix(root: string, suffix: string): void {
  if (suffix.length === 0) {
    throw new Error('Workflow child suffix must be non-empty');
  }

  if (suffix === root || suffix.startsWith(`${root}.`)) {
    throw new Error(
      `Workflow child suffix must not repeat the root prefix: root=${root} suffix=${suffix}`,
    );
  }
}

function createRequestWorkflowStep<TName extends string>(
  activeWorkflow: ActiveRequestWorkflow,
  name: TName,
  step: WorkflowStep,
): RequestWorkflowStep<TName> {
  return {
    child: <const TSuffix extends string>(
      suffix: WorkflowChildSuffix<TName, TSuffix>,
      message?: string,
      fields?: WorkflowFields,
    ): RequestWorkflowStep<`${TName}.${TSuffix}`> => {
      assertWorkflowChildSuffix(name, suffix);
      const childName = `${name}.${suffix}` as `${TName}.${TSuffix}`;
      const childStep = activeWorkflow.workflowLogger.startChild(step, childName, message, fields);
      return createRequestWorkflowStep(activeWorkflow, childName, childStep);
    },
    fail: (message?: string, fields?: WorkflowFields): void => {
      activeWorkflow.workflowLogger.fail(step, message, fields);
    },
    name,
    step,
    succeed: (message?: string, fields?: WorkflowFields): void => {
      activeWorkflow.workflowLogger.succeed(step, message, fields);
    },
  };
}

function settlePendingWorkflowStep(
  workflowLogger: WorkflowLogger,
  step: WorkflowStep,
  outcome: 'success' | 'error' | 'cancelled',
  message?: string,
  fields?: WorkflowFields,
): void {
  if (step.children) {
    for (const child of step.children) {
      settlePendingWorkflowStep(workflowLogger, child, outcome, message, fields);
    }
  }

  if (step.status !== 'pending') {
    return;
  }

  if (outcome === 'error') {
    workflowLogger.fail(step, message, fields);
    return;
  }

  if (outcome === 'cancelled') {
    workflowLogger.cancel(step, message, fields);
    return;
  }

  workflowLogger.succeed(step, message, fields);
}

/**
 * 请求收尾时该把未结算的步骤标成什么。
 *
 * 499 单独归一档：它由 `onRequestAbort` 写入，语义是「客户端不再接收响应」，
 * 不是「服务端处理失败」。归成 `error` 会把每次切会话 / 取消轮询都记成失败，
 * 而失败记录会被落库策略判为「必须留」并顶进排障面板。
 */
function resolveSettleOutcome(statusCode: number): 'success' | 'error' | 'cancelled' {
  if (statusCode === CLIENT_CLOSED_REQUEST_STATUS) {
    return 'cancelled';
  }
  return statusCode >= 400 ? 'error' : 'success';
}

export function startRequestWorkflow<const TRoot extends string>(
  request: FastifyRequest,
  root: TRoot,
  message?: string,
  fields?: WorkflowFields,
): RequestWorkflowScope<TRoot> {
  const activeWorkflow = getRequestWorkflow(request);
  const step = createRequestWorkflowStep(
    activeWorkflow,
    root,
    startRequestStep(request, root, message, fields),
  );

  return {
    child: step.child,
    fail: step.fail,
    root,
    step,
    succeed: step.succeed,
    workflowLogger: activeWorkflow.workflowLogger,
    workflowContext: activeWorkflow.workflowContext,
    workflowRequestStep: activeWorkflow.workflowRequestStep,
  };
}

function flushRequestWorkflow(request: FastifyRequest, statusCode: number, message?: string): void {
  const workflow = requestWorkflows.get(request);
  if (!workflow || workflow.workflowLogFlushed) {
    return;
  }

  workflow.cleanup?.();

  const fields = { statusCode };
  settlePendingWorkflowStep(
    workflow.workflowLogger,
    workflow.workflowRequestStep,
    resolveSettleOutcome(statusCode),
    message,
    fields,
  );

  const userId =
    typeof (request as { user?: { sub?: unknown } }).user?.sub === 'string'
      ? ((request as { user?: { sub?: string } }).user?.sub ?? null)
      : null;

  // 是否落库由采样策略决定（默认：失败 + 慢请求必须留，其余不写）。
  // 为什么不能无条件写：每个 HTTP 请求一次 INSERT，连只读轮询也各自带一次 SQLite
  // 写事务，在同步 `bun:sqlite` 下会与会话的 run-event 写抢同一把 WAL 写锁。
  const decision = decideRequestWorkflowLogPersistence({
    durationMs: Math.max(0, performance.now() - workflow.startedAtPerfMs),
    mode: resolveRequestWorkflowLogMode(),
    slowThresholdMs: resolveRequestWorkflowLogSlowThresholdMs(),
    statusCode,
  });
  if (decision.persist) {
    persistRequestWorkflowLog({
      context: workflow.workflowContext,
      steps: [workflow.workflowRequestStep],
      statusCode,
      userId,
    });
  }

  workflow.workflowLogger.flush(workflow.workflowContext, statusCode);
  workflow.workflowLogFlushed = true;
  requestWorkflows.delete(request);
}

const requestWorkflowPluginImpl: FastifyPluginAsync = async (app): Promise<void> => {
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const workflowLogger = new WorkflowLogger();
    // 先建立诊断上下文，再把其中的追踪 ID 交给 workflow 日志：这样
    // request_workflow_logs 表、workflow 头部与全局错误日志三处引用同一个 ID，
    // 客户端拿着报错里的 ID 可以直接串起整条链路。
    const diagnostics = attachRequestDiagnostics(request);
    const workflowContext = createRequestContext(
      request.method,
      request.url,
      request.headers,
      request.ip,
      diagnostics.requestId,
    );
    // 「GET /workspace/file → 404」必须能看出是哪个文件；只对文件预览端点
    // 补记 `path`（白名单，不记整串 query，避免 token / OAuth code 落库）。
    const queryPath = readRequestQueryPath(request.url);
    const workflowRequestStep = workflowLogger.start('request.handle', undefined, {
      method: request.method,
      path: resolveRequestPath(request.url),
      ...(queryPath === undefined ? {} : { queryPath }),
    });
    const socket = request.raw.socket;
    let handleSocketTimeout: (() => void) | null = null;
    if (request.ws !== true && socket) {
      handleSocketTimeout = () => {
        flushRequestWorkflow(request, 408, 'request timeout');
      };
      socket.once('timeout', handleSocketTimeout);
    }
    const cleanup = (): void => {
      if (!socket || !handleSocketTimeout) {
        return;
      }
      socket.off('timeout', handleSocketTimeout);
      handleSocketTimeout = null;
    };

    requestWorkflows.set(request, {
      cleanup,
      workflowLogger,
      workflowContext,
      workflowRequestStep,
      startedAtPerfMs: performance.now(),
      workflowLogFlushed: false,
    });

    reply.raw.once('finish', () => {
      flushRequestWorkflow(request, reply.statusCode);
    });
  });

  app.addHook(
    'onError',
    async (request: FastifyRequest, _reply: FastifyReply, error: Error): Promise<void> => {
      const workflow = requestWorkflows.get(request);
      if (!workflow) {
        return;
      }

      settlePendingWorkflowStep(
        workflow.workflowLogger,
        workflow.workflowRequestStep,
        'error',
        error.message,
      );
    },
  );

  app.addHook('onRequestAbort', async (request: FastifyRequest): Promise<void> => {
    // 文案保留 `request aborted`：排障包的「客户端主动断开」分类按 `/aborted/i`
    // 匹配 message，改措辞会让存量与新增记录分成两套判据。
    flushRequestWorkflow(request, CLIENT_CLOSED_REQUEST_STATUS, 'request aborted');
  });
};

const requestWorkflowPlugin = fp(requestWorkflowPluginImpl, { name: 'request-workflow' });

export default requestWorkflowPlugin;
