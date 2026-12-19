import { createHash } from 'node:crypto';
import { type Message, SystemPart, ToolDefinition } from '@openAwork/opencode-llm';
import { Schema } from 'effect';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayDebug } from '../infra/gateway-logger.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import { createMessagePrefixFingerprints } from '../routes/stream-model-request.js';
import type { RunUpstreamStreamInput } from '../v2-runtime/upstream/stream-runner.js';

const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const projectionSchema = Schema.Struct({
  lastUserIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  userPrefix: Schema.String,
  userSuffix: Schema.String,
  userContentHash: Schema.Union([sha256, Schema.Literal('')]),
  historyLength: nonNegativeInt,
  removedImages: nonNegativeInt,
}).check(
  Schema.makeFilter(
    ({ lastUserIndex, userContentHash }) => (lastUserIndex === -1) === (userContentHash === ''),
  ),
);

export type RequestProjection = Schema.Schema.Type<typeof projectionSchema>;

export interface CompactionRequestPrefix {
  readonly system: SystemPart[];
  readonly tools: Record<string, ToolDefinition> | undefined;
  readonly thinking: RunUpstreamStreamInput['thinking'];
  readonly messageFingerprints: readonly string[];
  readonly firstHistoryMessageId: string | undefined;
  readonly routeFingerprint: string;
  /** Only used by preflight; the persisted replay format does not need these values. */
  readonly measuredContext?: {
    readonly cycleStartTokens: number;
    readonly anchorCreatedAt?: number;
  };
  readonly budgetDecisions?: ReadonlyMap<string, 'reference' | 'drop'>;
  readonly projection?: RequestProjection;
}

function fingerprintRoute(route: ModelRouteConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        route.providerId,
        route.providerType,
        route.model,
        route.variant,
        route.upstreamProtocol,
        route.apiBaseUrl,
        route.apiKey,
        route.openaiFastMode,
        route.requestOverrides,
        route.contextWindow,
        route.contextWindowOverride,
        route.systemPrompt,
      ]),
    )
    .digest('hex');
}

export function createCompactionRequestPrefix(input: {
  system: SystemPart[];
  tools: CompactionRequestPrefix['tools'];
  thinking: CompactionRequestPrefix['thinking'];
  messageFingerprints: readonly string[];
  firstHistoryMessageId: string | undefined;
  measuredContext?: CompactionRequestPrefix['measuredContext'];
  budgetDecisions?: CompactionRequestPrefix['budgetDecisions'];
  projection?: RequestProjection;
  route: ModelRouteConfig;
}): CompactionRequestPrefix {
  return {
    system: input.system,
    tools: input.tools,
    thinking: input.thinking,
    messageFingerprints: input.messageFingerprints,
    firstHistoryMessageId: input.firstHistoryMessageId,
    routeFingerprint: fingerprintRoute(input.route),
    ...(input.measuredContext ? { measuredContext: input.measuredContext } : {}),
    budgetDecisions: input.budgetDecisions,
    projection: input.projection,
  };
}

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const INLINE_MEDIA = /data:(?:(?:image|audio|video)\/[^,\s"\\]{1,256}|[^,\s"\\]{0,256};base64),/i;
const thinkingConfig = Schema.Union([
  Schema.Struct({ type: Schema.Literals(['adaptive', 'disabled']) }),
  Schema.Struct({ type: Schema.Literal('enabled'), budgetTokens: nonNegativeInt }),
]);

// 读写共用白名单。复用原生 schema 恢复工具声明与 cache hint，不保留 route 或消息正文。
const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    system: Schema.Array(SystemPart),
    tools: Schema.optional(Schema.Record(Schema.String, ToolDefinition)),
    thinking: Schema.optional(
      Schema.Union([
        thinkingConfig,
        Schema.Struct({
          config: thinkingConfig,
          effort: Schema.optional(
            Schema.Literals(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
          ),
          providerType: Schema.String,
          supportsThinking: Schema.Boolean,
        }),
      ]),
    ),
    messageFingerprints: Schema.NonEmptyArray(sha256),
    firstHistoryMessageId: Schema.NonEmptyString,
    routeFingerprint: sha256,
    budgetDecisions: Schema.optional(
      Schema.Array(Schema.Tuple([Schema.String, Schema.Literals(['reference', 'drop'])])),
    ),
    projection: Schema.optional(projectionSchema),
  }),
);

function serializeSnapshot(prefix: CompactionRequestPrefix): string | undefined {
  try {
    const snapshot = decodeSnapshot({
      version: 1,
      system: prefix.system,
      tools: prefix.tools,
      thinking: prefix.thinking,
      messageFingerprints: prefix.messageFingerprints,
      firstHistoryMessageId: prefix.firstHistoryMessageId,
      routeFingerprint: prefix.routeFingerprint,
      budgetDecisions: prefix.budgetDecisions && Array.from(prefix.budgetDecisions),
      projection: prefix.projection,
    });
    const json = JSON.stringify(snapshot);
    if (Buffer.byteLength(json) <= MAX_SNAPSHOT_BYTES && !INLINE_MEDIA.test(json)) return json;
  } catch {
    // 校验错误可能包含提示词和工具输入，不记录原始异常。
  }
  return undefined;
}

export function rememberCompactionRequestPrefix(
  userId: string,
  sessionId: string,
  prefix: CompactionRequestPrefix,
): void {
  try {
    const json = serializeSnapshot(prefix);
    if (json === undefined) {
      // 新请求不可重放时，不让上一轮快照继续冒充最近成功的一轮。
      sqliteRun('DELETE FROM session_compaction_prefixes WHERE session_id = ? AND user_id = ?', [
        sessionId,
        userId,
      ]);
      return;
    }
    sqliteRun(
      `INSERT INTO session_compaction_prefixes (session_id, user_id, snapshot_json)
       SELECT id, user_id, ? FROM sessions WHERE id = ? AND user_id = ?
       ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id, snapshot_json = excluded.snapshot_json`,
      [json, sessionId, userId],
    );
  } catch {
    logGatewayDebug('压缩前缀写入失败，跳过本轮快照');
  }
}

export function readCompactionRequestPrefix(
  userId: string,
  sessionId: string,
): CompactionRequestPrefix | undefined {
  try {
    const row = sqliteGet<{ snapshot_json: string }>(
      `SELECT p.snapshot_json FROM session_compaction_prefixes p
       JOIN sessions s ON s.id = p.session_id AND s.user_id = p.user_id
       WHERE p.session_id = ? AND p.user_id = ? AND length(CAST(p.snapshot_json AS BLOB)) <= ?`,
      [sessionId, userId, MAX_SNAPSHOT_BYTES],
    );
    if (!row || INLINE_MEDIA.test(row.snapshot_json)) return undefined;
    const snapshot = decodeSnapshot(JSON.parse(row.snapshot_json));
    return {
      system: snapshot.system.slice(),
      tools: snapshot.tools,
      thinking: snapshot.thinking,
      messageFingerprints: snapshot.messageFingerprints,
      firstHistoryMessageId: snapshot.firstHistoryMessageId,
      routeFingerprint: snapshot.routeFingerprint,
      budgetDecisions: snapshot.budgetDecisions && new Map(snapshot.budgetDecisions),
      projection: snapshot.projection,
    };
  } catch {
    logGatewayDebug('压缩前缀读取失败，按无快照处理');
    return undefined;
  }
}

/** 只计同一路由、同一历史起点下连续匹配的消息数。 */
export function countMatchingPrefixMessages(
  prefix: CompactionRequestPrefix,
  route: ModelRouteConfig,
  messages: readonly Message[],
  firstHistoryMessageId: string | undefined,
): number {
  const sharedCount = Math.min(messages.length, prefix.messageFingerprints.length);
  const sameHistory =
    firstHistoryMessageId !== undefined && firstHistoryMessageId === prefix.firstHistoryMessageId;
  const sameRoute = prefix.routeFingerprint === fingerprintRoute(route);
  if (!sharedCount || !sameHistory || !sameRoute) {
    logGatewayDebug('压缩前缀不可用', { sharedCount, sameHistory, sameRoute });
    return 0;
  }
  const fingerprints = createMessagePrefixFingerprints(messages.slice(0, sharedCount));
  const firstMismatch = fingerprints.findIndex(
    (value, i) => value !== prefix.messageFingerprints[i],
  );
  const matchedMessages =
    fingerprints.length !== sharedCount ? 0 : firstMismatch < 0 ? sharedCount : firstMismatch;
  logGatewayDebug('压缩历史连续前缀比对', {
    matchedMessages,
    requestMessages: prefix.messageFingerprints.length,
    selectedMessages: messages.length,
  });
  return matchedMessages;
}

export function matchCompactionRequestPrefix(
  prefix: CompactionRequestPrefix,
  route: ModelRouteConfig,
  messages: readonly Message[],
  firstHistoryMessageId: string | undefined,
): boolean {
  // 只复用请求配置，消息始终来自当前快照。尾部变化不影响上游复用连续相同的开头。
  return countMatchingPrefixMessages(prefix, route, messages, firstHistoryMessageId) > 0;
}
