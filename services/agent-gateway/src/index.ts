import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import websocket from '@fastify/websocket';
import { Effect } from 'effect';
import { WorkflowLogger } from '@openAwork/logger';
import { ConfigService, LoggerService, makeEffectRuntime } from './runtime/effect-runtime.js';
import authPlugin from './infra/auth.js';
import { registerErrorHandler } from './infra/error-handler.js';
import { bindGatewayLogger, logGatewayInfo } from './infra/gateway-logger.js';
import { markGatewayShuttingDown } from './infra/gateway-lifecycle.js';
import { markHandoffGracefulShutdown } from './handoff/store/checkpoint-recovery.js';
import { runShutdownStep } from './infra/shutdown-step.js';
import { acquireDataDirLock, type DataDirLock } from './infra/file-lock.js';
import { abortAllInFlightStreamRequests } from './routes/stream-cancellation.js';
import { killAllPersistentTerminals } from './session/persistent-terminals.js';
import { makeGatewayMetrics } from './infra/gateway-metrics.js';
import { requireMetricsAccess } from './infra/metrics-access.js';
import { registerOpenApi } from './infra/openapi.js';
import {
  connectDb,
  closeDb,
  db,
  getCurrentDbPath,
  migrate,
  sqliteGet,
  sqliteRun,
  startPeriodicWalCheckpoint,
  WORKSPACE_ROOTS,
} from './infra/db.js';
import { bootV2Runtime, getRuntimeFlags, shutdownV2Runtime } from './v2-runtime/index.js';
import { skillMcpPool } from './skill/skill-mcp-connection-pool.js';
import { ensureDefaultInstalledSkillsForAllUsers } from './skill/default-skills.js';
import { syncSystemSkillsForAllUsers } from './skill/system-skills.js';
import { ensureDefaultWorkflowTemplatesForAllUsers } from './runtime/default-workflow-templates.js';
import { backgroundScheduler } from './runtime/background-scheduler.js';
import { refreshRegistryCaches } from './routes/skills.js';
import { checkInstalledSkillUpdates } from './skill/skill-update-checker.js';
import { randomUUID } from 'crypto';
import { hashPassword } from './infra/password-hash.js';
import requestWorkflowPlugin, { startRequestWorkflow } from './runtime/request-workflow.js';
import { startParentProcessWatch } from './infra/parent-watch.js';
import { installProcessSafetyHandlers } from './infra/process-safety.js';
import { resolveWsMaxPayloadBytes } from './infra/ws-payload-limit.js';
import { GATEWAY_MAX_PARAM_LENGTH } from './infra/router-options.js';
import {
  resolveGatewayCodegraphDatabasePath,
  resolveGatewayDataDir,
} from './infra/storage-paths.js';
import { readBootstrapConfigCached } from './infra/gateway-bootstrap-config.js';
import {
  resolveCodegraphStartupAutoInstall,
  runCodegraphStartupPreflight,
} from './codegraph/startup-preflight.js';
import { normalizePlaywrightBrowsersPathEnv } from './browser-live/browser-installer.js';

const ADMIN_EMAIL = globalThis.process?.env['ADMIN_EMAIL'] ?? 'admin@openAwork.local';
const ADMIN_PASSWORD = globalThis.process?.env['ADMIN_PASSWORD'] ?? 'admin123456';

/**
 * 关闭时等待在飞回合收敛的预算。
 *
 * 取值理由：回合被 abort 后通常在数十毫秒内走完 `finally`（落终态 + 释放运行锁）；
 * 5s 足以覆盖「工具正在执行、需要等子进程退出」的常见情形，又不至于让一个卡死的
 * 回合把退出流程挂到用户以为「关不掉」的程度。超时后继续关闭并告警。
 */
const GATEWAY_SHUTDOWN_ABORT_TIMEOUT_MS = 5_000;

/**
 * 整段关闭的硬上限（`requestShutdown` 的兜底）。
 *
 * `onClose` 里每步有 3s 预算，但「新增步骤漏加预算」「某个分支绕过 runShutdownStep」
 * 仍可能把总时长推过 systemd 的 `TimeoutStopSec`（60s）——那时进程会被 SIGKILL，
 * 跳过 `closeDb()` 的 WAL 收尾（下次启动可能撞 EBUSY / 陈旧 WAL）。
 * 45s 留出 15s 余量给 systemd 的 SIGTERM 处理与日志落盘，到点主动 exit(1)：
 * 失败形态可控（日志里有原因），而不是被外部静默杀掉。
 */
const GATEWAY_SHUTDOWN_HARD_TIMEOUT_MS = 45_000;

/**
 * `app.close()` 已 resolve 之后的宽限期。
 *
 * 关闭步骤超时只是「不再等它」，并不释放它持有的句柄（渠道 socket、MCP 子进程管道）。
 * 这些 ref'd 句柄会让事件循环保持非空，进程于是继续活着直到 systemd 的 `TimeoutStopSec`
 * ——那正是本改动要消除的症状，所以收尾后必须留一道主动退出的兜底。
 * 定时器 `unref()`：句柄都释放时它不会阻止进程自然退出；只有残留时才在宽限期后动手。
 */
const GATEWAY_SHUTDOWN_EXIT_GRACE_MS = 3_000;

/**
 * 只在 users 表为空时播种默认管理员。
 *
 * 不能按 `ADMIN_EMAIL` 判存在性：登录账号允许用户在「设置 → 安全与权限」里自助
 * 修改（`/auth/change-account`），按邮箱判定会让每次重启都凭空补一个
 * `ADMIN_EMAIL` + 默认弱口令的账号 —— 既违背用户意图，也把默认密码重新暴露到
 * 网络里。种子只在「完全没有用户」时生效，语义与「首次启动初始化」一致。
 */
async function seedDefaultAdmin(): Promise<void> {
  const existing = sqliteGet('SELECT id FROM users LIMIT 1');
  if (existing) return;
  const id = randomUUID();
  const password_hash = hashPassword(ADMIN_PASSWORD);
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    id,
    ADMIN_EMAIL,
    password_hash,
  ]);
}
import { startModelsDevRefresh, startSub2ApiModelsRefresh } from '@openAwork/agent-core';
import { skillsRoutes } from './routes/skills.js';
import { skillSelectionRoutes } from './routes/skill-selection.js';
import { sessionExtensionsRoutes } from './routes/session-extensions.js';
import { skillRecommendRoutes } from './routes/skill-recommend.js';
import { localSkillsRoutes } from './routes/local-skills.js';
import { systemSkillsRoutes } from './routes/system-skills.js';
import { capabilitiesRoutes } from './routes/capabilities.js';
import { sessionsRoutes } from './routes/sessions.js';
import { externalEventsRoutes } from './routes/external-events.js';
import { sessionCompactionTranscriptRoutes } from './routes/session-compaction-transcript.js';
import { diagnosticsRoutes } from './routes/diagnostics.js';
import { permissionsRoutes } from './routes/permissions.js';
import { questionsRoutes } from './routes/questions.js';
import { sessionDialogueModeRoutes } from './routes/session-dialogue-mode.js';
import { commandsRoutes } from './routes/commands.js';
import { resourcesRoutes } from './routes/resources.js';
import { streamRoutes } from './routes/stream-routes-plugin.js';
import { usageRoutes } from './routes/usage.js';
import { openaiCompatRoutes } from './routes/openai-compat.js';
import { agentsRoutes } from './routes/agents.js';
import { promptOverridesRoutes } from './routes/prompt-overrides.js';
import { teamRoutes } from './routes/team.js';
import { teamInboundRoutes } from './routes/team-inbound.js';
import { teamInitRoutes } from './routes/team-init.js';
import { teamPhaseARoutes } from './routes/team-phase-a.js';
import { teamEventsRoutes } from './routes/team-events.js';
import { teamHandoffsRoutes } from './routes/team-handoffs.js';
import { teamWorkflowsCrudRoutes } from './routes/team-workflows-crud.js';
import { settingsRoutes } from './routes/settings.js';
import { workflowRoutes } from './routes/workflows.js';
import webStaticPlugin from './app/web-static.js';
import { lspRoutes, lspManager } from './lsp/router.js';
import { autoStartConfiguredChannels, channelRoutes } from './channels/router.js';
import { channelManager } from './channels/manager.js';
import { cronRoutes, cronScheduler } from './cron/router.js';
import { dispatchScheduler } from './dispatch/dispatch-scheduler.js';
import { registerDispatchRoutes } from './routes/dispatches.js';
import { registerTaskPoolRoutes } from './routes/task-pool.js';
import { githubRoutes, restoreGitHubTriggers } from './github/router.js';
import { workspaceRoutes } from './routes/workspace.js';
import { registerWorkspaceWorktreeRoutes } from './routes/workspace-worktrees.js';
import { registerHostsRoutes } from './routes/hosts.js';
import { createCompareRoutes } from './routes/compare.js';
import { registerSkillRoutes } from './routes/skill.js';
import { registerBotsRoutes } from './routes/bots.js';
import { registerBotRequestRoutes } from './routes/bot-requests.js';
import { registerBotGroupRoutes } from './routes/bot-groups.js';
import { registerBotWebhookRoutes } from './routes/bot-webhooks.js';
import { registerBotAutonomyRoutes } from './routes/bot-autonomy.js';
import { startBotAutonomyScheduler } from './bot/bot-autonomy-settings.js';
import { createGitRoutes } from './routes/git.js';
import { desktopAutomationRoutes } from './routes/desktop-automation.js';
import { desktopControlRoutes } from './routes/desktop-control.js';
import { browserLiveRoutes } from './routes/browser-live.js';
import { sshRoutes } from './routes/ssh.js';
import { toolsRoutes } from './routes/tools.js';
import { artifactsRoutes } from './routes/artifacts.js';
import { subCallOutputRoutes } from './routes/sub-call-output.js';
import { reconcileAllSessionRuntimes } from './session/session-runtime-reconciler.js';
import { startEventLoopLagMonitor } from './infra/event-loop-lag-monitor.js';
import { reconcileStaleRunningTerminalsAtBoot } from './session/session-terminal-registry.js';
import { SshService, setSshService } from './ssh/ssh-service.js';
import qrcodeTerminal from 'qrcode-terminal';
import { pairingManager, pairingRoutes } from './routes/pairing.js';
import { memoriesRoutes } from './routes/memories.js';
import { pluginsRoutes } from './routes/plugins.js';
import { pluginUiRoutes } from './routes/plugin-ui.js';
import { hooksRoutes } from './routes/hooks.js';
import { promptSnippetsRoutes } from './routes/prompt-snippets.js';
import { notificationsRoutes } from './routes/notifications.js';
import { notificationEventsRoutes } from './routes/notification-events.js';
import { sessionImagesRoutes } from './routes/session-images.js';
import { sessionTerminalsRoutes } from './routes/session-terminals.js';
import { portsRoutes } from './routes/ports.js';
import { systemRoutes } from './routes/system.js';
import { mcpEventsRoutes } from './routes/mcp-events.js';
import { cronEventsRoutes } from './routes/cron-events.js';
import { mcpOAuthRoutes } from './routes/mcp-oauth.js';
import { snapshotTreeRoutes } from './routes/snapshot-tree-routes.js';
import { ensurePluginsLoaded } from './runtime/plugin-host.js';
import { shutdownTeamRuntimeTelemetry } from './team/team-runtime-telemetry.js';
import { shutdownTelemetry } from './telemetry/telemetry-service.js';
import { migrateTelemetryDb, cleanupStaleDedupEntries } from './telemetry/telemetry-db.js';
import { startComposerQueueIdleSweep } from './session/composer-queue-idle-sweep.js';
import { pruneStaleSpilledToolOutputs } from './tools/tool-output-spill.js';

// 方案 5：加载所有内置 provider 插件
import './provider/plugins/index.js';
import { logGatewayWarn } from './infra/gateway-logger.js';

// 发布 CI 冒烟：在 Fastify 创建、DB 连接与 listen 之前拦截 `--print-browser-plan`，
// 验证编译产物仍能解析 Playwright 内联的浏览器注册表元数据。
const cliArgv = globalThis.process?.argv ?? [];
if (cliArgv.includes('--print-browser-plan')) {
  const { runPrintBrowserPlan } = await import('./cli/browser-plan.js');
  const exitCode = await runPrintBrowserPlan(cliArgv);
  globalThis.process?.exit(exitCode);
}

/**
 * 日志级别：默认 info；线上排障可设 `OPENAWORK_LOG_LEVEL=debug` 打开调试日志。
 * 不配置任何覆盖点时无法在不动代码的前提下提高/降低日志量，这是「错误被埋没」
 * 的常见成因之一。
 */
const GATEWAY_LOG_LEVEL = globalThis.process?.env?.['OPENAWORK_LOG_LEVEL']?.trim() || 'info';

const app = Fastify({
  logger: { level: GATEWAY_LOG_LEVEL },
  disableRequestLogging: true,
  // Raise the per-path-parameter length cap above the find-my-way default of
  // 100 so routes keyed by long composite ids (e.g. notification ids) match
  // instead of silently 404ing. See infra/router-options.ts for the rationale.
  routerOptions: { maxParamLength: GATEWAY_MAX_PARAM_LENGTH },
});

/**
 * bootstrap 里的端口覆盖写回 `process.env`。
 *
 * 必须在**任何读取 `GATEWAY_PORT` 的代码之前**（Effect ConfigService、`routes/pairing.ts`
 * 的 QR hostUrl、`ports/listening-ports.ts` 的网关端口过滤都直接读 env）。只改
 * `gatewayEnv` 会让这三处各读各的，出现「监听在新端口、二维码里还是旧端口」。
 */
const bootstrapPort = readBootstrapConfigCached()?.port;
if (bootstrapPort !== undefined) {
  globalThis.process.env['GATEWAY_PORT'] = String(bootstrapPort);
}

const gatewayEnv = {
  ...globalThis.process?.env,
  GATEWAY_HOST: globalThis.process?.env['GATEWAY_HOST'] ?? '0.0.0.0',
};
// 让请求上下文之外的位置（流式执行深层 catch、后台定时器、团队运行时等）也能把错误
// 写进同一条结构化日志，而不是退回无法按级别过滤的 console.*。
bindGatewayLogger(app.log);

const effectRuntime = makeEffectRuntime({
  config: { env: gatewayEnv },
  logger: {
    sink: (record) => {
      const fields = record.fields === undefined ? {} : { ...record.fields };
      if (record.level === 'error') {
        app.log.error(fields, record.message);
      } else if (record.level === 'warn') {
        app.log.warn(fields, record.message);
      } else if (record.level === 'debug') {
        app.log.debug(fields, record.message);
      } else {
        app.log.info(fields, record.message);
      }
    },
  },
});

const gatewayConfig = await effectRuntime.runPromise(
  Effect.gen(function* () {
    const config = yield* ConfigService;
    return yield* config.all;
  }),
);
await effectRuntime.runPromise(
  Effect.gen(function* () {
    const logger = yield* LoggerService;
    yield* logger.info('gateway.effect-runtime.ready', {
      host: gatewayConfig.gatewayHost,
      port: gatewayConfig.gatewayPort,
    });
  }),
);
const { gatewayHost: host, gatewayPort: port } = gatewayConfig;
const gatewayMetrics = makeGatewayMetrics();
const requestStartTimes = new WeakMap<object, number>();

app.addHook('onRequest', async (request) => {
  requestStartTimes.set(request, performance.now());
});

app.addHook('onResponse', async (request, reply) => {
  const startedAt = requestStartTimes.get(request);
  const durationMs = startedAt === undefined ? 0 : Math.max(0, performance.now() - startedAt);
  // 每路由一份直方图：全局那条分不清「谁慢」——常驻 SSE 与几 MB 的快照响应会把
  // p99 拉满，排障时只能说「整体有慢请求」。路由键用 Fastify 的**模板**
  // （`request.routeOptions.url`，如 `/sessions/:id/stream/active`），静态有限集，
  // 不会把 sessionId / token 这类变量带进标签。
  gatewayMetrics.recordRouteResponse(request.routeOptions.url, durationMs);
  try {
    await effectRuntime.runPromise(gatewayMetrics.recordResponse(reply.statusCode, durationMs));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    app.log.error({ err: error }, `gateway metrics update failed: ${message}`);
  }
});

// Last-resort process-level error handlers. Installed before any route or
// background work so a stray unhandled rejection / uncaught exception from a
// fire-and-forget path logs loudly instead of terminating the whole gateway
// (and every connected session). See infra/process-safety.ts.
installProcessSafetyHandlers({ logger: app.log });

/**
 * 自定义域名，用于生成分享链接等对外 URL。
 * 为空时分享链接功能不可用，需用户在设置中配置。
 */
export const OPENAWORK_BASE_URL = (globalThis.process?.env['OPENAWORK_BASE_URL'] ?? '').replace(
  /\/+$/,
  '',
);

await app.register(cors, { origin: true, exposedHeaders: ['ETag'] });
await app.register(compress, {
  threshold: 1024,
  // `br` 是**能力声明**，不是当前浏览器的实际收益——别把这一行当绩效手段。
  //
  // @fastify/compress 用 negotiator 按客户端 accept-encoding 的 q 值排序选编码，
  // 而 Chrome / Firefox 发的是 `gzip, deflate, br, zstd`（同 q、gzip 在前）：
  // 实测协商结果仍是 **gzip**（`deflate, gzip, br` 的客户端甚至拿到 deflate）。
  // 只有显式偏好 br 的客户端（部分 SDK / 未来的浏览器默认序）才会走到 br。
  //
  // 保留它的成本为零（默认 brotli quality 4，且只有协商到 br 时才执行）；真正的
  // 体积优化来自 `/recovery` 的 `childTurnLimit` 与出口瘦身，不是这里。
  encodings: ['br', 'gzip', 'deflate'],
});
// Cap inbound WS frame size (ws defaults to 100 MiB) so authenticated
// clients can't push oversized frames into the per-frame JSON parsers on
// /sessions/:id/stream, /team/events, /lsp/events. See ws-payload-limit.ts.
await app.register(websocket, { options: { maxPayload: resolveWsMaxPayloadBytes() } });

// 方案 4：自动 OpenAPI 文档（/docs 路径）
await registerOpenApi(app);

// 方案 2：统一错误处理（在路由注册之前）。
// 根 404 处理器由这里独占注册（Fastify 同一封装上下文重复注册会直接抛
// FST_ERR_NOT_FOUND_HANDLER_ALREADY_SET 打挂进程）；返回的 SPA 注入点必须转交给
// web-static，插件据此提供前端兜底而不再自行注册 404 处理器。
const errorHandlerControls = registerErrorHandler(app);

await app.register(requestWorkflowPlugin);
await app.register(authPlugin);
await app.register(sessionsRoutes);
await app.register(externalEventsRoutes);
await app.register(sessionCompactionTranscriptRoutes);
await app.register(diagnosticsRoutes);
await app.register(permissionsRoutes);
await app.register(questionsRoutes);
await app.register(sessionDialogueModeRoutes);
await app.register(commandsRoutes);
await app.register(resourcesRoutes);
await app.register(streamRoutes);
await app.register(usageRoutes);
// `/v1/*` 兼容出口：把已配置的 provider × model 暴露给 `oaw` 这类只认 OpenAI /
// Anthropic 协议的客户端。缺 `OPENAWORK_CLI_API_KEY` 时整体 503。
await app.register(openaiCompatRoutes);
await app.register(agentsRoutes);
await app.register(promptOverridesRoutes);
await app.register(teamRoutes);
await app.register(teamInboundRoutes);
await app.register(teamInitRoutes);
await app.register(teamPhaseARoutes);
await app.register(teamEventsRoutes);
await app.register(teamHandoffsRoutes);
await app.register(teamWorkflowsCrudRoutes);
await app.register(settingsRoutes);
await app.register(workflowRoutes);
await app.register(webStaticPlugin, { spaFallback: errorHandlerControls });
await app.register(lspRoutes);
await app.register(channelRoutes);
await app.register(cronRoutes);
await app.register(registerDispatchRoutes);
await app.register(registerTaskPoolRoutes);
await app.register(githubRoutes);
await app.register(workspaceRoutes);
await app.register(registerWorkspaceWorktreeRoutes);
await app.register(registerHostsRoutes);
await app.register(createCompareRoutes());
await app.register(registerSkillRoutes);
await app.register(registerBotsRoutes);
await app.register(registerBotRequestRoutes);
await app.register(registerBotGroupRoutes);
await app.register(registerBotWebhookRoutes);
await app.register(registerBotAutonomyRoutes);
await app.register(createGitRoutes());
await app.register(desktopAutomationRoutes);
await app.register(desktopControlRoutes);
await app.register(browserLiveRoutes);
await app.register(sshRoutes);
await app.register(toolsRoutes);
await app.register(artifactsRoutes);
await app.register(subCallOutputRoutes);
await app.register(localSkillsRoutes);
await app.register(systemSkillsRoutes);
await app.register(skillsRoutes);
await app.register(skillSelectionRoutes);
await app.register(sessionExtensionsRoutes);
await app.register(skillRecommendRoutes);
await app.register(capabilitiesRoutes);
await app.register(pairingRoutes);
await app.register(memoriesRoutes);
await app.register(pluginsRoutes);
await app.register(pluginUiRoutes);
await app.register(hooksRoutes);
await app.register(promptSnippetsRoutes);
await app.register(notificationsRoutes);
await app.register(notificationEventsRoutes);
await app.register(sessionImagesRoutes);
await app.register(sessionTerminalsRoutes);
await app.register(portsRoutes);
await app.register(systemRoutes);
await app.register(mcpEventsRoutes);
await app.register(cronEventsRoutes);
await app.register(mcpOAuthRoutes);
await app.register(snapshotTreeRoutes);

app.get(
  '/health',
  {
    schema: {
      description: 'Health check endpoint',
      tags: ['system'],
      response: { 200: { type: 'object', properties: { status: { type: 'string' } } } },
    },
  },
  (request, reply) => {
    const { step } = startRequestWorkflow(request, 'gateway.health');
    step.succeed(undefined, { status: 'ok' });
    return reply.send({ status: 'ok' });
  },
);

app.get(
  '/metrics',
  {
    schema: { hide: true },
    // 指标含按路由模板的端点清单与延迟分布：不该对匿名远程开放。只放行回环
    // （本机 scrape / 桌面侧边栏），远程必须带有效 JWT。判定与理由见
    // `infra/metrics-access.ts`。
    preHandler: requireMetricsAccess,
  },
  async (_request, reply) => {
    const exposition = await effectRuntime.runPromise(gatewayMetrics.prometheus);
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(exposition);
  },
);

// OpenAPI spec as JSON (for SDK generators / CI)
app.get(
  '/docs/openapi.json',
  {
    schema: { hide: true },
  },
  (_request, reply) => {
    return reply.send(app.swagger());
  },
);

/**
 * 数据目录锁句柄（启动时取得，关闭路径释放）。
 *
 * 声明在 `onClose` 之前：钩子体在关闭时才执行，但模块级的 `let` 必须先存在——否则
 * 钩子闭包会落在 TDZ 里。启动失败时它保持 `null`，关闭路径据此跳过释放。
 */
let dataDirLock: DataDirLock | null = null;

app.addHook('onClose', async () => {
  // §0.156 关闭顺序的第一条不变量：**先立关闭标志、先中止在飞回合，再拆任何子系统**。
  //
  // `app.close()` 只等 Fastify 管理的 in-flight HTTP 请求；`runSessionInBackground`
  // （子代理唤醒 / cron / 待发队列续跑 / task 父代理决策）是内存里的 fire-and-forget
  // Promise，不受它约束。缺少这一步时，关库之后的任何写入都会抛
  // `Database has closed`，而这个错误会被包装成 `STREAM_ERROR` 推给用户、覆盖真实
  // 原因、并污染排障面板（2026-11-27 现场：4 个会话在同一 2 秒窗口全部报该错误，
  // 栈全部落在 `sqliteTransaction → emitEvent → appendSessionMessageV2`）。
  //
  // 顺序不可颠倒：`markGatewayShuttingDown()` 必须早于 abort（被中止的回合会走
  // error 分支，它据此判断「失败源是自己」而不落库、不推送）；abort 必须早于
  // `closeDb()`（回合收尾仍要写终态）；有界等待（不能把退出挂死）。
  markGatewayShuttingDown();
  // 记录本次退出是优雅关闭：下次启动恢复不把这次中断计入 crash_retry_count
  // （watch 热重载 / 正常重启不应让同一 handoff 累计到最大崩溃重试上限）。
  markHandoffGracefulShutdown();
  try {
    const abortResult = await abortAllInFlightStreamRequests({
      timeoutMs: GATEWAY_SHUTDOWN_ABORT_TIMEOUT_MS,
    });
    if (abortResult.stillRunning > 0) {
      app.log.warn(
        {
          aborted: abortResult.aborted,
          stillRunning: abortResult.stillRunning,
          timeoutMs: GATEWAY_SHUTDOWN_ABORT_TIMEOUT_MS,
        },
        'gateway shutdown: 仍有回合未收敛，继续关闭',
      );
    }
  } catch (err) {
    app.log.error({ err }, 'abortAllInFlightStreamRequests failed');
  }
  // 持久终端（终端面板的 shell 及其前台命令）要在拆别的子系统之前收掉：它们是网关的
  // 子进程，主进程被 SIGKILL 时会留在 cgroup 里变成「重启后看不见也关不掉」的孤儿。
  // 放在 abort 之后：此时在飞回合已中止，不会再有新的终端写入。
  await runShutdownStep(
    'session.terminals.kill-all',
    () => {
      const killed = killAllPersistentTerminals();
      if (killed > 0) app.log.info({ killed }, 'gateway shutdown: 已终止持久终端');
    },
    { logger: app.log },
  );
  // Cron timers + messaging-channel websockets first — both wrap
  // setInterval / external connections that would otherwise leak
  // across hot-restart cycles. Each branch is isolated so a single
  // failure can't block the rest of shutdown.
  try {
    cronScheduler.stopAll();
  } catch (err) {
    app.log.error({ err }, 'cronScheduler.stopAll failed');
  }
  await runShutdownStep('dispatchScheduler.stop', () => dispatchScheduler.stop(), {
    logger: app.log,
  });
  await runShutdownStep('backgroundScheduler.stopAll', () => backgroundScheduler.stopAll(), {
    logger: app.log,
  });
  await runShutdownStep(
    'handoff.stopWatcher',
    async () => {
      const { stopHandoffWatcher } = await import('./handoff/runner/watcher.js');
      await stopHandoffWatcher();
    },
    { logger: app.log },
  );
  await runShutdownStep(
    'handoff.pauseScheduledTasks',
    async () => {
      const { getBackgroundTaskScheduler } = await import('./handoff/runner/scheduler.js');
      const paused = getBackgroundTaskScheduler().pauseAll();
      if (paused > 0) {
        app.log.info({ paused }, 'gateway shutdown: 已暂停在途 handoff 调度任务');
      }
    },
    { logger: app.log },
  );
  await runShutdownStep(
    'handoff.stopInboundDeliveries',
    async () => {
      const { stopInboundDeliveries } =
        await import('./handoff/workflow/inbound-delivery-dispatcher.js');
      await stopInboundDeliveries();
    },
    { logger: app.log },
  );
  await runShutdownStep('channelManager.stopAll', () => channelManager.stopAll(), {
    logger: app.log,
  });
  // §0.155: isolate this branch like every sibling. `lspManager.shutdown()`
  // is allSettled-based today (so it should not reject), but it was the ONE
  // unwrapped await sitting AHEAD of the WAL-critical `closeDb()` — if it ever
  // rejected (a future LSPManager change, a throwing `this.clients` getter)
  // the DB handle would never close and the next boot would hit EBUSY / a
  // stale WAL. Match the hook's stated "each branch isolated" invariant.
  await runShutdownStep('lspManager.shutdown', () => lspManager.shutdown(), {
    logger: app.log,
  });
  await runShutdownStep('skillMcpPool.disconnectAll', () => skillMcpPool.disconnectAll(), {
    logger: app.log,
  });
  await runShutdownStep('telemetry.shutdownTeamRuntime', () => shutdownTeamRuntimeTelemetry(), {
    logger: app.log,
  });
  await runShutdownStep('telemetry.shutdown', () => shutdownTelemetry(), { logger: app.log });
  // Invalidate the cached v2-runtime drizzle handle BEFORE closing the
  // legacy connection — once `closeDb()` runs the handle would be a
  // dangling reference to a closed `node:sqlite` connection. Isolated so a
  // throw here can never skip the `closeDb()` that releases the SQLite handle
  // (WAL checkpoint) — leaking it breaks the next hot-restart with EBUSY.
  try {
    shutdownV2Runtime();
  } catch (err) {
    app.log.error({ err }, 'shutdownV2Runtime failed');
  }
  await runShutdownStep('effectRuntime.dispose', () => effectRuntime.dispose(), {
    logger: app.log,
  });
  try {
    await closeDb();
  } catch (err) {
    app.log.error({ err }, 'closeDb failed');
  }
  // 数据目录锁**必须在 `closeDb()` 之后**才放：先放锁会让另一个实例立刻拿到锁并打开
  // 同一个库，而我们手里还有未关闭的句柄（WAL 收尾没做完）。这是关闭路径的最后一步，
  // 用 `runShutdownStep` 包一层以免 unlink 卡在网络盘上把退出挂死。
  if (dataDirLock !== null) {
    const lock = dataDirLock;
    dataDirLock = null;
    await runShutdownStep('dataDirLock.release', () => lock.release(), { logger: app.log });
  }
});

let shutdownPromise: Promise<void> | undefined;
const requestShutdown = (signal: 'SIGINT' | 'SIGTERM'): void => {
  if (shutdownPromise !== undefined) return;
  app.log.info({ signal }, 'gateway shutdown requested');
  // 最后一道保险：`onClose` 里每步都有 3s 预算，但「新增步骤漏加预算」「未来某个分支
  // 绕过 runShutdownStep」都还能把总时长推过 systemd 的 TimeoutStopSec（60s）——那时
  // 进程会被 SIGKILL，跳过 `closeDb()` 的 WAL 收尾。这里给整段关闭一个硬上限，到点
  // 主动 exit(1)，让失败形态可控（日志里能看到原因）而不是静默被外部杀掉。
  // 定时器必须 unref：正常关闭走 `.then` 里的 clearTimeout，不能让兜底本身拖住退出。
  const hardStop = setTimeout(() => {
    app.log.error(
      { timeoutMs: GATEWAY_SHUTDOWN_HARD_TIMEOUT_MS },
      'gateway shutdown 超过硬上限，强制退出（可能跳过部分清理）',
    );
    globalThis.process.exit(1);
  }, GATEWAY_SHUTDOWN_HARD_TIMEOUT_MS);
  hardStop.unref();
  shutdownPromise = app
    .close()
    .then(() => {
      clearTimeout(hardStop);
      const grace = setTimeout(() => {
        app.log.warn(
          { graceMs: GATEWAY_SHUTDOWN_EXIT_GRACE_MS },
          'gateway shutdown: 仍有句柄未释放，强制退出',
        );
        globalThis.process.exit(0);
      }, GATEWAY_SHUTDOWN_EXIT_GRACE_MS);
      grace.unref();
    })
    .catch((error: unknown) => {
      clearTimeout(hardStop);
      const message = error instanceof Error ? error.message : String(error);
      app.log.error({ err: error }, `gateway shutdown failed: ${message}`);
      globalThis.process.exitCode = 1;
    });
};

process.once('SIGINT', () => requestShutdown('SIGINT'));
process.once('SIGTERM', () => requestShutdown('SIGTERM'));

const bootLogger = new WorkflowLogger();
const bootContext = {
  requestId: 'gateway-boot',
  method: 'BOOT',
  path: '/gateway/startup',
  startTime: Date.now(),
};

try {
  // 跨进程数据目录锁：必须是**第一条**启动步骤。
  //
  // 库句柄在 `infra/db.ts` 模块求值时就已经打开（早于本文件任何语句），所以这道锁
  // 实际守住的是「跑迁移 / 写库 / 起服务」这一段：第二个实例拿不到锁就在这里失败退出，
  // 不会去改 schema、不会去写同一个库。拿不到锁**必须**是硬失败——两个进程写同一个
  // SQLite 文件比不启动危险得多（各自的 WAL 恢复会互相覆盖）。
  let step = bootLogger.start('gateway.data-dir-lock');
  // 等待日志只打一次：5s 预算 / 200ms 间隔意味着最多 25 次重试，逐次打日志会把启动
  // 日志刷成噪音，而「被谁占着、等了多久」这一个事实只需要说一遍。
  let loggedLockWait = false;
  try {
    const lock = await acquireDataDirLock(resolveGatewayDataDir(), {
      onWait: ({ holder, waitedMs }) => {
        if (loggedLockWait) return;
        loggedLockWait = true;
        app.log.warn({ holder, waitedMs }, '数据目录锁被占用，正在等待另一个网关实例释放');
      },
    });
    dataDirLock = lock;
    bootLogger.succeed(step, undefined, { lockPath: lock.path });
  } catch (error) {
    bootLogger.fail(step, error instanceof Error ? error.message : String(error));
    throw error;
  }

  // 浏览器目录归一必须早于任何 browser-automation / Playwright 动态 import：
  // Playwright 在模块首次求值时读取 `PLAYWRIGHT_BROWSERS_PATH` 并固定 registry 目录，
  // 之后再改环境变量不会生效。配置路径指向失效挂载时回退到网关数据目录，避免状态接口
  // 一直落到 probe-failed。探测本身有界且失败不阻塞启动。
  step = bootLogger.start('gateway.browser-browsers-path');
  try {
    const browsersPath = await normalizePlaywrightBrowsersPathEnv();
    bootLogger.succeed(step, undefined, {
      effective: browsersPath.effective,
      fellBack: browsersPath.fellBack,
    });
  } catch (error) {
    bootLogger.fail(step, error instanceof Error ? error.message : String(error));
  }

  step = bootLogger.start('gateway.connect-db');
  await connectDb();
  bootLogger.succeed(step);

  step = bootLogger.start('gateway.migrate');
  await migrate();
  const { failInterruptedSessionExtensionOperations, expireStaleSessionExtensionOperations } =
    await import('./session-extension/session-extension-operation-store.js');
  failInterruptedSessionExtensionOperations();
  expireStaleSessionExtensionOperations();
  // 回执补偿：先把「上一步刚改判失败」的操作补进回推队列，再让后台派发器去送。
  // 必须排在 failInterrupted... 之后——被重启打断的操作也是要给用户回执的终态。
  const { reconcileSessionExtensionDeliveries } =
    await import('./session-extension/session-extension-delivery-store.js');
  reconcileSessionExtensionDeliveries();
  bootLogger.succeed(step);

  // 启动期库维护：单 scope 行数截断 +（必要时）VACUUM。
  //
  // **必须在 listen 之前**：`VACUUM` 要独占重建整库，运行期做会把所有写入卡在锁上
  // （流式请求直接超时），而启动阶段是唯一不需要人工停机的独占窗口。
  // 维护本身永不抛错（失败只告警），但它可能让启动慢几分钟——只在「积压已清空」
  // 且 freelist 过阈值时才真正 VACUUM，门槛与环境变量见 `infra/db-maintenance.ts`。
  step = bootLogger.start('gateway.db-maintenance');
  try {
    const { createMaintenanceApi, runStartupDatabaseMaintenance } =
      await import('./infra/db-maintenance.js');
    await runStartupDatabaseMaintenance({
      api: createMaintenanceApi(db),
      dbPath: getCurrentDbPath(),
      log: (level, message, fields) =>
        level === 'warn' ? logGatewayWarn(message, fields) : logGatewayInfo(message, fields),
    });
    bootLogger.succeed(step);
  } catch (error) {
    // 双重保险：`runStartupDatabaseMaintenance` 内部已吞掉业务异常，这里兜住
    // 导入失败 / 适配器构造失败这类意外——维护坏掉不能变成「网关起不来」。
    bootLogger.fail(step, error instanceof Error ? error.message : String(error));
  }

  // 遥测去重表 migration + 过期清理
  migrateTelemetryDb();
  cleanupStaleDedupEntries();

  // 工具输出 spill 目录兜底清理（会话删除是主路径；这里处理长期未删会话）。
  // fire-and-forget：磁盘清理失败不阻塞启动。
  void pruneStaleSpilledToolOutputs().catch((error: unknown) => {
    logGatewayWarn(
      `[gateway] tool-output spill 清理失败（忽略）：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  // v2-runtime boot — only initialises the drizzle handle + Effect
  // service layer when `OPENAWORK_RUNTIME[_STORAGE]=v2` is set. When
  // the flags are off this is a no-op, so the legacy stack keeps
  // running unchanged.
  step = bootLogger.start('gateway.boot-v2-runtime');
  const runtimeFlags = getRuntimeFlags();
  const v2Booted = bootV2Runtime({ connection: db });
  bootLogger.succeed(step, undefined, {
    runtime: runtimeFlags.global,
    storage: runtimeFlags.storage,
    upstream: runtimeFlags.upstream,
    services: runtimeFlags.services,
    booted: v2Booted !== null,
  });

  step = bootLogger.start('gateway.seed-default-admin', undefined, { email: ADMIN_EMAIL });
  await seedDefaultAdmin();
  bootLogger.succeed(step);

  step = bootLogger.start('gateway.seed-default-skills');
  try {
    ensureDefaultInstalledSkillsForAllUsers();
    bootLogger.succeed(step);
  } catch (error) {
    // Seeding default installed skills must never abort gateway boot. Per-user
    // failures are already isolated inside the helper; this guards an
    // outer-scope throw (e.g. the initial user-list query). Log and continue.
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.sync-system-skills');
  try {
    const summary = await syncSystemSkillsForAllUsers();
    bootLogger.succeed(step, undefined, {
      users: summary.users,
      added: summary.added,
      updated: summary.updated,
      removed: summary.removed,
      total: summary.total,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.register-skill-background-tasks');
  try {
    const minutes = (n: number) => n * 60 * 1000;
    const hours = (n: number) => n * 60 * 60 * 1000;

    /**
     * Resolve a millisecond-valued env var with a safe default.
     * Guards against `""` → 0 and `"not-a-number"` → NaN which
     * would both send setTimeout into tight-loop territory.
     */
    const envMs = (name: string, fallback: number): number => {
      const raw = globalThis.process?.env[name];
      if (raw === undefined || raw === null || raw.trim() === '') return fallback;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
      return parsed;
    };

    const systemSkillIntervalMs = envMs('SKILL_SYSTEM_SYNC_INTERVAL_MS', minutes(10));
    const cacheRefreshIntervalMs = envMs('SKILL_REGISTRY_CACHE_REFRESH_INTERVAL_MS', hours(2));
    const versionCheckIntervalMs = envMs('SKILL_VERSION_CHECK_INTERVAL_MS', hours(12));

    backgroundScheduler.register({
      name: 'team-inbound.delivery',
      intervalMs: 1_000,
      initialDelayMs: 0,
      run: async () => {
        const { dispatchInboundDeliveries } =
          await import('./handoff/workflow/inbound-delivery-dispatcher.js');
        await dispatchInboundDeliveries({ waitForCompletion: false });
      },
    });

    backgroundScheduler.register({
      name: 'session-extension.delivery',
      // 渠道回执是低频、可延迟的：2s 一轮足够「点完确认就去看群」的体感，
      // 又不会像 team inbound 那样每秒空转。
      intervalMs: 2_000,
      initialDelayMs: 5_000,
      run: async () => {
        const { dispatchSessionExtensionDeliveries } =
          await import('./session-extension/session-extension-delivery-dispatcher.js');
        await dispatchSessionExtensionDeliveries();
      },
    });

    backgroundScheduler.register({
      name: 'system-skills.periodic-sync',
      intervalMs: systemSkillIntervalMs,
      initialDelayMs: minutes(1),
      run: async () => {
        await syncSystemSkillsForAllUsers();
      },
    });

    backgroundScheduler.register({
      name: 'registry-cache.refresh',
      intervalMs: cacheRefreshIntervalMs,
      initialDelayMs: minutes(5),
      run: refreshRegistryCaches,
    });

    backgroundScheduler.register({
      name: 'installed-skills.version-check',
      intervalMs: versionCheckIntervalMs,
      initialDelayMs: minutes(30),
      run: async () => {
        await checkInstalledSkillUpdates();
      },
    });

    bootLogger.succeed(step, undefined, {
      tasks: backgroundScheduler.listTaskNames().join(','),
      systemSkillIntervalMs,
      cacheRefreshIntervalMs,
      versionCheckIntervalMs,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.register-memory-governance-tasks');
  try {
    const { registerMemoryGovernanceBackgroundTasks } =
      await import('./memory/maintenance/memory-maintenance-scheduler.js');
    registerMemoryGovernanceBackgroundTasks(backgroundScheduler);
    bootLogger.succeed(step, undefined, {
      tasks: backgroundScheduler.listTaskNames().join(','),
    });
  } catch (error) {
    // 维护任务注册失败不得阻断启动：记忆治理是增强能力，缺失时正式写入仍受
    // 一次性确认门约束，不影响核心会话与渠道链路。
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.seed-default-workflow-templates');
  try {
    ensureDefaultWorkflowTemplatesForAllUsers();
    bootLogger.succeed(step);
  } catch (error) {
    // Seeding default templates must never abort gateway boot — a failure here
    // would lock out every user. Per-user failures are already isolated inside
    // the helper; this guards an outer-scope throw (e.g. the initial user-list
    // query). Log and continue booting.
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.codegraph-preflight');
  try {
    const status = await runCodegraphStartupPreflight({
      databasePath: resolveGatewayCodegraphDatabasePath(),
      workspaceRoots: WORKSPACE_ROOTS,
      installManager: lspManager,
      autoInstall: resolveCodegraphStartupAutoInstall(),
    });
    if (status.status === 'healthy') {
      bootLogger.succeed(step, undefined, {
        schemaVersion: status.schemaVersion,
        missingServers: status.missingServers.length,
      });
    } else {
      bootLogger.succeed(step, status.degradedReason ?? 'codegraph preflight degraded', {
        status: status.status,
        schemaVersion: status.schemaVersion,
        missingServers: status.missingServers.length,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bootLogger.fail(step, message);
  }

  // PR-D-Plugin: load operator-configured plugins listed in
  // OPENAWORK_PLUGINS. Idempotent + failure-tolerant — a broken
  // plugin path logs a warning but doesn't abort boot. Without this
  // call the dispatch* functions silently run an empty plugin list,
  // so failure to load is itself a (correct) bootable state.
  step = bootLogger.start('gateway.load-plugins');
  await ensurePluginsLoaded();
  bootLogger.succeed(step);

  step = bootLogger.start('gateway.reconcile-session-runtimes');
  const reconciliationResult = await reconcileAllSessionRuntimes();
  if (reconciliationResult.failedSessionIds.length > 0) {
    app.log.warn(
      {
        failedSessionIds: reconciliationResult.failedSessionIds,
      },
      'failed to reconcile some stale session runtimes during startup',
    );
  }
  bootLogger.succeed(step, undefined, {
    candidateCount: reconciliationResult.candidateCount,
    failedCount: reconciliationResult.failedSessionIds.length,
    pausedCount: reconciliationResult.pausedCount,
    resetCount: reconciliationResult.resetCount,
  });

  // Any session_terminals row still marked `running` after a gateway
  // restart points at a process that died with the previous instance.
  // Flip those rows to `stale` so the UI doesn't show ghost terminals.
  step = bootLogger.start('gateway.reconcile-session-terminals');
  try {
    const staleCount = reconcileStaleRunningTerminalsAtBoot();
    bootLogger.succeed(step, undefined, { staleCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // Persist + restore SSH connections / bindings / dialogs across restarts.
  // The service owns the in-memory ssh2 manager AND the SQLite-backed
  // metadata, so the panel can render the user's most-recent SSH dialog
  // immediately after boot instead of starting from a blank window.
  step = bootLogger.start('gateway.reconcile-ssh');
  try {
    const sshService = new SshService({
      logger: {
        info: (...args) => app.log.info(...(args as [object, string?])),
        warn: (...args) => app.log.warn(...(args as [object, string?])),
        error: (...args) => app.log.error(...(args as [object, string?])),
      },
    });
    setSshService(sshService);
    app.addHook('onClose', async () => {
      sshService.dispose();
    });
    await sshService.reconcileOnBoot();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.autostart-channels');
  await autoStartConfiguredChannels((channel, error) => {
    app.log.error(
      {
        err: error,
        channelId: channel.id,
        channelType: channel.type,
      },
      'failed to auto-start configured channel',
    );
  });
  bootLogger.succeed(step);

  step = bootLogger.start('gateway.restore-github-triggers');
  restoreGitHubTriggers();
  bootLogger.succeed(step);

  step = bootLogger.start('gateway.models-dev-sync');
  startModelsDevRefresh();
  startSub2ApiModelsRefresh();
  bootLogger.succeed(step);

  // 260515-team-phase-b · T-04 启动 Handoff Watcher（默认开启，环境变量 OPENAWORK_DISABLE_HANDOFF_WATCHER=1 可关）
  const handoffWatcherDisabled =
    globalThis.process?.env['OPENAWORK_DISABLE_HANDOFF_WATCHER'] === '1';
  if (!handoffWatcherDisabled) {
    // Checkpoints v2 — Gateway 重启恢复：在 watcher 启动前，
    // 把所有 claimed/running 状态的 handoff 回退到 pending，
    // 避免 watcher 启动后这些 handoff 永远卡在中间态。
    step = bootLogger.start('gateway.handoff-checkpoint-recovery');
    try {
      const { recoverInterruptedHandoffs, createStartupCheckpoint } =
        await import('./handoff/store/checkpoint-recovery.js');
      const recoveryResult = recoverInterruptedHandoffs();
      createStartupCheckpoint(recoveryResult);
      bootLogger.succeed(step, undefined, {
        recovered: recoveryResult.recoveredCount,
        failed: recoveryResult.failedCount,
        paused: recoveryResult.pausedCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bootLogger.fail(step, message);
    }

    step = bootLogger.start('gateway.start-handoff-watcher');
    try {
      const { startHandoffWatcher } = await import('./handoff/runner/watcher.js');
      const { createPhaseCAwareRunner } = await import('./handoff/runner/pm1-runner.js');
      // 加载内置指令注册表（每层专属 LLM-facing 函数工具）
      // 这一行触发 builtin-instructions-impl 顶层 registerInstruction(...) 调用
      await import('./handoff/capability/builtin-instructions-impl.js');
      const watcher = startHandoffWatcher({
        taskRunner: createPhaseCAwareRunner(),
      });
      void watcher; // silence unused
      bootLogger.succeed(step);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bootLogger.fail(step, message);
    }
  }

  // 历史团队产物补写工作区文件：旧版本只写 artifacts 表，文件 tab / converge 读不到。
  // 只补缺失的 `.agentdocs/<phase>.md`，不覆盖用户手改过的文档；失败不阻塞启动。
  step = bootLogger.start('gateway.team-artifact-files');
  try {
    const { backfillTeamArtifactWorkspaceFiles } =
      await import('./handoff/runner/artifact-workspace-files.js');
    const summary = backfillTeamArtifactWorkspaceFiles();
    bootLogger.succeed(step, undefined, summary);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.listen', undefined, { host, port });
  await app.listen({ port, host });
  bootLogger.succeed(step);

  // 清理上一次迁移留下的旧目录。
  //
  // **只能在 listen 之后**：此刻新目录的数据库已经成功打开（`infra/db.ts` 是模块级
  // 同步打开，打不开就走不到这里）、路由已就绪，才有资格认定「新目录可用」并删掉
  // 旧数据。反过来（启动早期删）会在新目录其实不可用时把唯一的退路抹掉。
  //
  // **必须 fire-and-forget**：一个真实的数据目录量级是几十 GB / 数万文件（实测
  // 19GB / 84728 个），`rm -rf` 要几十秒。`await` 会把 `startEventLoopLagMonitor`、
  // `dispatchScheduler.start()`、cron / task-job 恢复全部推迟，而那时服务已经能响应
  // 请求了——清理是纯收尾动作，没有理由占着启动窗口。失败只记日志并保留登记，
  // 下次启动重试（期间旧目录仍在，仍可回滚）。
  //
  // 迁移接口本身**不删**旧目录，只登记 `bootstrap.pendingCleanupDataDir`——因为迁移
  // 发生时当前进程仍在旧目录上跑（SQLite fd、产物索引、文件备份全指向它），当场
  // `rm -rf` 会让运行中的网关立刻坏掉。
  step = bootLogger.start('gateway.cleanup-previous-data-dir');
  bootLogger.succeed(step, undefined, { scheduled: true });
  void import('./system/storage-migration.js')
    .then(({ cleanupPendingDataDir }) => cleanupPendingDataDir())
    .then((cleanup) => {
      if (cleanup === null) return;
      if (cleanup.removed) {
        app.log.info({ target: cleanup.target }, '已清理上一次迁移留下的旧数据目录');
        return;
      }
      if (cleanup.error) {
        app.log.warn(
          { target: cleanup.target, error: cleanup.error },
          '旧数据目录清理失败，保留登记等待下次启动重试',
        );
        return;
      }
      app.log.info({ target: cleanup.target, skipped: cleanup.skipped }, '跳过旧数据目录清理');
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      app.log.warn({ error: message }, '旧数据目录清理任务异常（忽略，不影响启动）');
    });

  // 事件循环 lag 探针：网关的 SQLite 是同步 API + busy_timeout=5000，写锁争用会把
  // 整个事件循环堵住（SSE 心跳、/status、全部在途请求一起停摆）。这里做纯观测，
  // 让「发消息停顿 / 偶发 attach 断线 / 页面卡顿」能被证实或证伪为同一个根因。
  startEventLoopLagMonitor({
    warn: (payload, message) => {
      app.log.warn(payload, message);
    },
  });

  // 周期性小步 WAL checkpoint：避免 `wal_autocheckpoint` 在单次 COMMIT 里
  // 一次性回写十几 MB 的脏页把事件循环停摆几十~上千毫秒（见
  // `infra/wal-checkpoint-scheduler.ts`）。纯维护任务，启动失败不得阻断服务。
  step = bootLogger.start('gateway.wal-checkpoint');
  try {
    startPeriodicWalCheckpoint();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // 待发队列的空闲兜底扫描（每 60s 一轮）。
  //
  // 队列消费的其它触发源全是事件驱动：客户端 flush 只对「当前打开的会话」生效，
  // 网关 drain 只在回合收尾 / 交互消解 / 队列写路由时触发。于是「入队落库晚于该会话
  // 收尾的那次 drain」或「drain 起轮失败后被幂等回填」的条目会落进没有任何触发源的
  // 空档——用户切到别的会话后，要重新进入该会话才会发出（见
  // `session/composer-queue-idle-sweep.ts` 的文件头）。这里补上周期兜底。
  step = bootLogger.start('gateway.composer-queue-sweep');
  try {
    startComposerQueueIdleSweep();
    bootLogger.succeed(step);
  } catch (err) {
    // 兜底任务注册失败不得阻断启动：队列仍可由回合收尾与客户端消费。
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // Bot 自治后台调度（记忆整理 / 只读巡检，默认关闭，按 Bot opt-in）。
  // 注册失败不得阻断启动：未开启自动任务的 Bot 仍可手动触发。
  step = bootLogger.start('gateway.bot-autonomy-scheduler');
  try {
    startBotAutonomyScheduler();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // 启用桌面端父进程死亡监视（仅 OPENAWORK_PARENT_PID 设置时生效）。
  // 必须在 listen 之后启动；否则 Tauri 主进程在 sidecar 还没绑定端口时崩溃，
  // 端口仍可能被占用一段时间。listen 之后注册可保证绑定成功后才进入监视循环。
  startParentProcessWatch();
  bootLogger.flush(bootContext, 200);

  step = bootLogger.start('gateway.dispatch-recovery');
  try {
    dispatchScheduler.start();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // 260924：cron 持久化恢复——把 `cron_jobs` 装回调度器，并把上次进程残留的
  // running 执行标记为中断（网关重启中断）。与其它恢复扫描同批次、listen 之后执行。
  step = bootLogger.start('gateway.cron-restore');
  try {
    const { restoreCronJobsFromStore } = await import('./cron/cron-store.js');
    const cronRestore = restoreCronJobsFromStore(cronScheduler);
    bootLogger.succeed(step, undefined, cronRestore);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // T-26：单通道交付的重启恢复扫描——补偿「父会话繁忙时留库待消费」的通知。
  // 放在 listen 之后：投递/唤醒可能触发模型执行，不应拖延服务就绪。
  step = bootLogger.start('gateway.task-job-recovery');
  try {
    const { recoverPendingTaskDeliveries } = await import('./task/task-job-recovery.js');
    const recovery = await recoverPendingTaskDeliveries();
    bootLogger.succeed(step, undefined, {
      attempted: recovery.attempted,
      deferred: recovery.deferred,
      dropped: recovery.dropped,
      failed: recovery.failed,
      skipped: recovery.skipped,
      woken: recovery.woken,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // 会话细粒度事件表的「存量」回收：`session_run_events` / `session_entry` 的
  // per-session retention 只挂在写路径上（会话刚被写入时才跑），静默会话会永久
  // 保留历史 delta。这里注册一个低频 sweep（启动后延迟 5min、每 6h 一轮），
  // 只处理静默且不在飞的会话，失败只告警、不影响启动。
  step = bootLogger.start('gateway.retention-janitor');
  try {
    const { startSessionRetentionJanitor } = await import('./session/session-retention-janitor.js');
    startSessionRetentionJanitor();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  // 会话本体回收：删除「超过 N 天未活跃」的整棵会话树（含消息、过程日志、
  // 附件与任务图），磁盘侧交给 `session_deletion_cleanup` 队列。默认关闭 ——
  // 未配置 `OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS` 时这里只打一行日志，
  // 不注册任何定时器。它不触碰工作区文件。
  step = bootLogger.start('gateway.session-auto-delete');
  try {
    const { startSessionAutoDeleteJanitor } = await import('./session/session-auto-delete.js');
    startSessionAutoDeleteJanitor();
    bootLogger.succeed(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    bootLogger.fail(step, message);
  }

  step = bootLogger.start('gateway.pairing-qr');
  const pairingSession = await pairingManager.generatePairingCode();
  qrcodeTerminal.generate(pairingSession.qrData, { small: true }, (qr: string) => {
    process.stdout.write(
      '\n┌─────────────────────────────────────────────┐\n' +
        '│  OpenAWork Gateway — 扫码连接               │\n' +
        '│  Scan to connect from mobile/desktop        │\n' +
        '└─────────────────────────────────────────────┘\n' +
        qr +
        '\n' +
        `  Gateway: ${pairingSession.hostUrl}\n` +
        `  或手动填写地址后用账号密码登录\n\n`,
    );
  });
  bootLogger.succeed(step);
} catch (err) {
  const failureStep = bootLogger.start('gateway.startup');
  const message = err instanceof Error ? err.message : String(err);
  bootLogger.fail(failureStep, message);
  bootLogger.flush(bootContext, 500);
  globalThis.process?.exit(1);
}
