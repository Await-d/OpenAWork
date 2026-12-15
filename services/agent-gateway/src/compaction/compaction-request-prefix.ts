import { createHash } from 'node:crypto';
import { logGatewayDebug } from '../infra/gateway-logger.js';
import type { Message, SystemPart, ToolDefinition } from '@openAwork/opencode-llm';
import type { ModelRouteConfig } from '../provider/model-router.js';
import { createMessagePrefixFingerprints } from '../routes/stream-model-request.js';
import type { RunUpstreamStreamInput } from '../v2-runtime/upstream/stream-runner.js';

export interface CompactionRequestPrefix {
  readonly system: SystemPart[];
  readonly tools: Record<string, ToolDefinition> | undefined;
  readonly thinking: RunUpstreamStreamInput['thinking'];
  readonly messageFingerprints: readonly string[];
  readonly firstHistoryMessageId: string | undefined;
  readonly routeFingerprint: string;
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
  route: ModelRouteConfig;
}): CompactionRequestPrefix {
  const { route, ...prefix } = input;
  return { ...prefix, routeFingerprint: fingerprintRoute(route) };
}

const latest = new Map<string, { prefix: CompactionRequestPrefix; expiresAt: number }>();
const TTL_MS = 5 * 60_000;
const CAPACITY = 32;

function sessionKey(userId: string, sessionId: string): string {
  return JSON.stringify([userId, sessionId]);
}

// Keep only the envelope and fingerprints, never a second copy of the transcript or media.
export function rememberCompactionRequestPrefix(
  userId: string,
  sessionId: string,
  prefix: CompactionRequestPrefix,
): void {
  const key = sessionKey(userId, sessionId);
  latest.delete(key);
  latest.set(key, { prefix, expiresAt: Date.now() + TTL_MS });
  const oldest = latest.keys().next().value;
  if (latest.size > CAPACITY && oldest !== undefined) latest.delete(oldest);
}

export function readCompactionRequestPrefix(userId: string, sessionId: string) {
  const key = sessionKey(userId, sessionId);
  const entry = latest.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt > Date.now()) return entry.prefix;
  latest.delete(key);
  return undefined;
}

/** Only reuse an envelope if it belongs to the same route and shares a real conversation prefix. */
export function matchCompactionRequestPrefix(
  prefix: CompactionRequestPrefix,
  route: ModelRouteConfig,
  messages: readonly Message[],
  firstHistoryMessageId: string | undefined,
): boolean {
  const sharedCount = Math.min(messages.length, prefix.messageFingerprints.length);
  const sameHistory =
    firstHistoryMessageId !== undefined && firstHistoryMessageId === prefix.firstHistoryMessageId;
  const sameRoute = prefix.routeFingerprint === fingerprintRoute(route);
  if (!sharedCount || !sameHistory || !sameRoute) {
    logGatewayDebug('压缩前缀不可用', { sharedCount, sameHistory, sameRoute });
    return false;
  }
  const fingerprints = createMessagePrefixFingerprints(messages.slice(0, sharedCount));
  const firstMismatch = fingerprints.findIndex(
    (value, i) => value !== prefix.messageFingerprints[i],
  );
  if (firstMismatch !== -1) {
    logGatewayDebug('压缩历史指纹差异', { firstMismatch, sharedCount });
  }
  // 只复用请求配置，消息始终来自当前快照。尾部变化不影响上游复用连续相同的开头。
  return fingerprints.length === sharedCount && firstMismatch !== 0;
}
