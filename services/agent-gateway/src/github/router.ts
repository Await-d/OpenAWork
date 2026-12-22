import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { extractChannelReplyText } from '../channels/channel-reply-text.js';
import {
  appendSessionMessageV2 as appendSessionMessage,
  listSessionMessagesV2 as listSessionMessages,
} from '../message/message-v2-adapter.js';
import { runSessionInBackground } from '../routes/stream-runtime.js';
import { dispatchBotGithubTrigger } from '../bot/bot-trigger-dispatch.js';
import { GitHubTriggerImpl } from './github-trigger.js';
import type { GitHubEventPayload, GitHubEventType, GitHubTriggerConfig } from './github-trigger.js';
import { GitHubActionOutput } from './github-action-output.js';
import { logGatewayError, logGatewayWarn } from '../infra/gateway-logger.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const GITHUB_TRIGGERS_SETTINGS_KEY = 'github_triggers';

/**
 * §0.154: wall-clock deadline for GitHub REST (Octokit) calls.
 *
 * `@octokit/rest` v22 is built on native `fetch` and ships NO default request
 * timeout, so a connects-but-hangs GitHub API (or a wedged proxy / TLS stall)
 * would leave any `octokit.*` await pending forever. The write-back path runs
 * inside the fire-and-forget `runSessionInBackground().then(...)`, so such a
 * hang silently strands the write-back closure (and leaks it) with no error and
 * no recovery. v22 dropped the old `request.timeout` option in favour of a
 * custom `request.fetch`, so we bound every call by merging an
 * `AbortSignal.timeout` with whatever signal Octokit itself passes (whichever
 * fires first wins). Same connects-but-hangs family as §0.149 / §0.151.
 */
export const GITHUB_API_TIMEOUT_MS = 30_000;

export function createGitHubTimeoutFetch(timeoutMs: number): typeof fetch {
  return (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const callerSignal = init?.signal ?? undefined;
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    return fetch(input, { ...init, signal });
  };
}

interface UserSettingRow {
  user_id?: string;
  value: string;
}

const trigger = new GitHubTriggerImpl();

function buildGitHubSessionMetadata(ctx: {
  agentId?: string | undefined;
  eventType: string;
  repoFullName: string;
  autoApprove: boolean;
}): string {
  return JSON.stringify({
    githubTrigger: {
      eventType: ctx.eventType,
      repoFullName: ctx.repoFullName,
    },
    // 触发器配置的 Agent 落到会话绑定：`resolveStreamModelRoute` 的会话级回退
    // 会让本会话（含后台续跑/唤醒轮）拿到该 Agent 的角色提示词。
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
    // autoApprove 必须写入会话 metadata 的规范键 `permissionMode`：工具审批的
    // 强制执行只读会话 metadata（tool-sandbox.ensurePermissionForTool →
    // resolveSessionPermissionMode），请求级 yoloMode 仅投影系统提示词、不参与
    // 放行决策。autoApprove 为 false 时不写任何档位键（permissionMode / yoloMode
    // 一并缺席），由 resolveSessionPermissionMode 兜底为保守的 `ask`——不凭空写入
    // `ask`，避免把「从未表达过档位」的会话钉死成显式档位。
    ...(ctx.autoApprove ? { permissionMode: 'yolo' } : {}),
  });
}

function persistTriggers(userId: string): void {
  const allTriggers = trigger.listAllConfigs(userId);
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, GITHUB_TRIGGERS_SETTINGS_KEY, JSON.stringify(allTriggers)],
  );
}

export function extractFinalAssistantText(sessionId: string, userId: string): string {
  const messages = listSessionMessages({ sessionId, userId });
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.role === 'assistant') {
      // 复用渠道正文提取：GitHub 回写是面向仓库协作者的外发内容，同样不得把
      // reasoning / 工具入参与输出贴到 PR 评论或 commit status 上。
      const text = extractChannelReplyText(msg);
      if (text.length > 0) {
        return text;
      }
    }
  }
  return '';
}

async function performWriteBack(input: {
  appId: string;
  privateKeyPem: string;
  eventType: GitHubEventType;
  repoFullName: string;
  payload: {
    pull_request?: { number: number; head: { sha: string } };
  };
  sessionId: string;
  userId: string;
}): Promise<void> {
  const [owner, repo] = input.repoFullName.split('/');
  if (!owner || !repo) {
    return;
  }

  const appOctokit = new Octokit({
    authStrategy: createAppAuth,
    auth: { appId: input.appId, privateKey: input.privateKeyPem },
    request: { fetch: createGitHubTimeoutFetch(GITHUB_API_TIMEOUT_MS) },
  });

  const { data: installation } = await appOctokit.apps.getRepoInstallation({ owner, repo });
  const installationOctokit = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: input.appId,
      privateKey: input.privateKeyPem,
      installationId: installation.id,
    },
    request: { fetch: createGitHubTimeoutFetch(GITHUB_API_TIMEOUT_MS) },
  });

  const output = new GitHubActionOutput(installationOctokit);
  const summaryText = extractFinalAssistantText(input.sessionId, input.userId);

  if (!summaryText) {
    return;
  }

  if (input.eventType.startsWith('pull_request.') && input.payload.pull_request) {
    await output.postComment(owner, repo, input.payload.pull_request.number, summaryText);
  } else if (input.eventType === 'push') {
    const headSha = input.payload.pull_request?.head.sha;
    if (headSha) {
      await output.setCommitStatus(
        owner,
        repo,
        headSha,
        'success',
        summaryText.slice(0, 140),
        'OpenAWork Agent',
      );
    }
  }
}

function startGitHubBackgroundExecution(input: {
  clientRequestId: string;
  prompt: string;
  autoApprove: boolean;
  sessionId: string;
  userId: string;
  appId: string;
  privateKeyPem: string;
  eventType: GitHubEventType;
  repoFullName: string;
  payload: {
    pull_request?: { number: number; head: { sha: string } };
  };
}): void {
  void runSessionInBackground({
    requestData: {
      clientRequestId: input.clientRequestId,
      displayMessage: input.prompt,
      message: input.prompt,
      yoloMode: input.autoApprove,
    },
    sessionId: input.sessionId,
    userId: input.userId,
  })
    .then(async () => {
      try {
        await performWriteBack({
          appId: input.appId,
          privateKeyPem: input.privateKeyPem,
          eventType: input.eventType,
          repoFullName: input.repoFullName,
          payload: input.payload,
          sessionId: input.sessionId,
          userId: input.userId,
        });
      } catch (writeBackError) {
        logGatewayError('GitHub write-back failed (non-fatal)', {
          sessionId: input.sessionId,
          error: writeBackError instanceof Error ? writeBackError.message : String(writeBackError),
        });
      }
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);

      sqliteRun(
        "UPDATE sessions SET state_status = 'idle', updated_at = datetime('now') WHERE id = ? AND user_id = ?",
        [input.sessionId, input.userId],
      );

      try {
        appendSessionMessage({
          sessionId: input.sessionId,
          userId: input.userId,
          role: 'assistant',
          status: 'error',
          clientRequestId: input.clientRequestId,
          content: [{ type: 'text', text: `[错误: GITHUB_TRIGGER_START_FAILED] ${message}` }],
        });
      } catch (appendError) {
        logGatewayError('Failed to persist GitHub trigger execution error', appendError);
      }

      logGatewayError('GitHub trigger background execution failed', {
        sessionId: input.sessionId,
        userId: input.userId,
        message,
      });
    });
}

trigger.setRouteHandler(async (ctx) => {
  const owner = sqliteGet<{ id: string }>('SELECT id FROM users WHERE id = ? LIMIT 1', [
    ctx.ownerUserId,
  ]);
  if (!owner) {
    throw new Error('GitHub trigger owner not found');
  }

  const config = trigger.getConfig(ctx.repoFullName);

  const sessionId = randomUUID();
  const clientRequestId = randomUUID();
  sqliteRun(
    'INSERT INTO sessions (id, user_id, title, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?, ?)',
    [
      sessionId,
      ctx.ownerUserId,
      `GitHub: ${ctx.eventType} on ${ctx.repoFullName}`,
      '[]',
      'idle',
      buildGitHubSessionMetadata({
        ...(config?.agentId ? { agentId: config.agentId } : {}),
        eventType: ctx.eventType,
        repoFullName: ctx.repoFullName,
        autoApprove: ctx.autoApprove,
      }),
    ],
  );

  startGitHubBackgroundExecution({
    autoApprove: ctx.autoApprove,
    clientRequestId,
    prompt: ctx.prompt,
    sessionId,
    userId: ctx.ownerUserId,
    appId: config?.appId ?? '',
    privateKeyPem: config?.privateKeyPem ?? '',
    eventType: ctx.eventType,
    repoFullName: ctx.repoFullName,
    payload: {
      pull_request: ctx.payload.pull_request
        ? {
            number: ctx.payload.pull_request.number,
            head: { sha: ctx.payload.pull_request.head.sha },
          }
        : undefined,
    },
  });

  return { sessionId };
});

const triggerConfigSchema = z.object({
  appId: z.string().min(1),
  privateKeyPem: z.string().min(1),
  webhookSecretForHmacVerification: z.string().min(1),
  repoFullNameOwnerSlashRepo: z.string().min(1),
  events: z
    .array(
      z.enum([
        'pull_request.opened',
        'pull_request.synchronize',
        'push',
        'issues.opened',
        'workflow_run.completed',
      ] satisfies [GitHubEventType, ...GitHubEventType[]]),
    )
    .min(1),
  branchFilterUndefinedMeansAll: z.array(z.string()).optional(),
  pathFilterUndefinedMeansAll: z.array(z.string()).optional(),
  // 事件会话绑定的托管 Agent（可选；与会话 metadata 的 `agentId` 同一取值空间）。
  // 刻意**不设 `.min(1)`**：表单未填写时提交的是空串，若在此拒绝会让「不绑定 Agent」
  // 这一合法选择保存失败。空串 / 全空格一律归一为 `undefined`（= 不绑定）。
  agentId: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  agentPromptTemplate: z.string().min(1),
  autoApproveWithoutUserConfirmation: z.boolean().default(false),
});

function parseJsonBodyPreservingRawBody(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf-8')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw Object.assign(error, { statusCode: 400 });
    }
    throw error;
  }
}

export function restoreGitHubTriggers(): void {
  const rows = sqliteAll<UserSettingRow>(`SELECT user_id, value FROM user_settings WHERE key = ?`, [
    GITHUB_TRIGGERS_SETTINGS_KEY,
  ]);

  for (const row of rows) {
    const userId = row.user_id;
    if (!userId) {
      continue;
    }

    let configs: unknown[];
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!Array.isArray(parsed)) {
        continue;
      }
      configs = parsed;
    } catch {
      logGatewayError('GitHub trigger restore: 无法解析存储的触发器配置', { userId });
      continue;
    }

    for (const rawConfig of configs) {
      try {
        const config = rawConfig as GitHubTriggerConfig;
        if (
          !config.repoFullNameOwnerSlashRepo ||
          !config.webhookSecretForHmacVerification ||
          !config.events
        ) {
          continue;
        }
        trigger.register({ ...config, ownerUserId: userId });
      } catch (error) {
        logGatewayError('GitHub trigger restore: 单个触发器注册失败', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

function readWebhookHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0] ?? '';
    return value ?? '';
  }
  return '';
}

/**
 * 既有 GitHub 触发器处理完成后，把同一已验签事件分发给 Bot 的 github 触发器。
 *
 * 未配置既有 `github_triggers` 时无法校验签名，直接跳过（保持既有行为不变）。
 * 任何 Bot 分发失败都只记录告警，不影响既有 webhook 响应。
 */
function dispatchBotTriggersForGitHubEvent(input: {
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
}): void {
  try {
    const payload = JSON.parse(input.rawBody.toString('utf-8')) as GitHubEventPayload;
    const repoFullName = payload.repository?.full_name ?? '';
    if (!repoFullName) return;
    const config = trigger.getConfig(repoFullName);
    if (!config) return;
    const githubEvent = readWebhookHeader(input.headers, 'x-github-event');
    if (!githubEvent) return;
    const eventType = payload.action ? `${githubEvent}.${payload.action}` : githubEvent;
    const deliveryId = readWebhookHeader(input.headers, 'x-github-delivery').trim();
    dispatchBotGithubTrigger({
      ownerUserId: config.ownerUserId,
      repoFullName,
      eventType,
      payload,
      ...(deliveryId ? { deliveryId } : {}),
    });
  } catch (error) {
    logGatewayWarn('[github] Bot 触发器分发失败（不影响既有 GitHub 触发器）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function githubRoutes(app: FastifyInstance): Promise<void> {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request: FastifyRequest, body: Buffer, done) => {
      request.rawBody = body;

      try {
        done(null, parseJsonBodyPreservingRawBody(body));
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)), undefined);
      }
    },
  );

  app.post('/github/webhook', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step } = startRequestWorkflow(request, 'github.webhook');
    const rawBody = request.rawBody;
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key] = value;
    }

    if (!rawBody) {
      step.fail('raw webhook body unavailable');
      return reply.status(500).send({ error: 'Raw webhook body unavailable' });
    }

    try {
      const result = await trigger.handleWebhook({ headers, rawBody });
      // 既有触发器处理完成后，再按同一已验签事件匹配 Bot 的 github 触发器。
      dispatchBotTriggersForGitHubEvent({ rawBody, headers });
      if (result.sessionId) {
        step.succeed(undefined, {
          handled: true,
          sessionId: result.sessionId,
          event: result.eventType ?? 'unknown',
        });
        return reply.status(202).send({ ok: true, handled: true, sessionId: result.sessionId });
      }

      step.succeed(undefined, {
        handled: result.handled,
        event: result.eventType ?? 'ignored',
      });
      return reply.status(200).send({ ok: true, handled: result.handled });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const statusCode =
        message === 'Invalid webhook signature' || error instanceof SyntaxError ? 400 : 500;
      step.fail(message);
      return reply.status(statusCode).send({ error: message });
    }
  });

  app.get(
    '/github/triggers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      return reply.send({ triggers: trigger.listTriggers(user.sub) });
    },
  );

  app.post(
    '/github/triggers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'github.trigger.register');
      const user = request.user as JwtPayload;
      const body = triggerConfigSchema.safeParse(request.body);
      if (!body.success) {
        step.fail('invalid trigger config');
        return reply.status(400).send({ error: body.error.issues });
      }

      trigger.register({
        ...body.data,
        ownerUserId: user.sub,
      } satisfies GitHubTriggerConfig);
      persistTriggers(user.sub);
      step.succeed(undefined, {
        repo: body.data.repoFullNameOwnerSlashRepo,
        events: body.data.events.length,
        ownerUserId: user.sub,
      });
      return reply.status(201).send({ ok: true, repo: body.data.repoFullNameOwnerSlashRepo });
    },
  );

  app.delete(
    '/github/triggers/:repo',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'github.trigger.delete');
      const user = request.user as JwtPayload;
      const repoParam = (request.params as Record<string, string>)['repo'];

      if (!repoParam) {
        step.fail('missing repo parameter');
        return reply.status(400).send({ error: '缺少仓库名称参数' });
      }

      const repoFullName = decodeURIComponent(repoParam);
      const removed = trigger.unregister(repoFullName);

      if (!removed) {
        step.fail('trigger not found');
        return reply.status(404).send({ error: '未找到该仓库的触发器配置' });
      }

      persistTriggers(user.sub);
      step.succeed(undefined, { repo: repoFullName, ownerUserId: user.sub });
      return reply.status(200).send({ ok: true, repo: repoFullName });
    },
  );
}
