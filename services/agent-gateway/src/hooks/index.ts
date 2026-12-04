/**
 * hooks 模块的统一出口。
 *
 * 消费者（`tools/tool-sandbox.ts`、`routes/stream*.ts` 等）只从这里 import，不要直接伸手到
 * `dispatcher.ts` / `discovery.ts`。理由与项目内其它门面一致：单点收口让「默认值、开关、
 * 失败策略」只有一份，将来加事件或改语义时不会漏改某个调用方。
 */

export {
  DISABLE_HOOKS_ENV,
  PRETOOLUSE_DENY_EXIT_CODE,
  dispatchHookEvent,
  isHooksDisabled,
  type DispatchHookEventInput,
} from './dispatcher.js';

export {
  CURSOR_HOOKS_RELATIVE_PATH,
  PROJECT_HOOKS_RELATIVE_PATH,
  USER_HOOKS_FILE_NAME,
  discoverHooks,
  resetHookDiscoveryCacheForTesting,
  selectHooksForEvent,
  type DiscoveredHooks,
  type DiscoverHooksInput,
  type HookFileReader,
} from './discovery.js';

export {
  DEFAULT_HOOK_TIMEOUT_MS_BY_EVENT,
  HOOK_TIMEOUT_MAX_MS,
  HOOK_TIMEOUT_MIN_MS,
  parseHookConfigContent,
  resolveHookTimeoutMs,
  type HookConfigParseResult,
  type ParseHookConfigInput,
} from './config.js';

export { matchesToolPattern } from './matcher.js';

export {
  HOOKS_TRUST_FILE_NAME,
  TRUST_PROJECT_HOOKS_ENV,
  isProjectHooksTrustBypassed,
  isWorkspaceTrustedForHooks,
  listTrustedWorkspacesForHooks,
  onHooksTrustChanged,
  resetHooksTrustCacheForTesting,
  resolveHooksTrustFilePath,
  trustWorkspaceForHooks,
  untrustWorkspaceForHooks,
  type HooksTrustOptions,
} from './trust.js';

export { runHookCommand, MAX_HOOK_OUTPUT_BYTES, type RunHookCommandInput } from './runner.js';

export {
  buildHookPayload,
  serializeHookPayload,
  MAX_PAYLOAD_ARRAY_ITEMS,
  MAX_PAYLOAD_DEPTH,
  MAX_PAYLOAD_STRING_CHARS,
  type BuildHookPayloadInput,
  type HookPayload,
} from './payload.js';

export { expandEnvVariables, listReferencedEnvVariables } from './env-expand.js';

export {
  HOOK_EVENTS,
  normalizeHookEventName,
  type HookDispatchResult,
  type HookEvent,
  type HookExecutionRecord,
  type HookRunResult,
  type HookSourceLayer,
  type HookSpec,
} from './types.js';
