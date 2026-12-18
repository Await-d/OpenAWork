import type { SessionPermissionMode } from '@openAwork/shared';
import {
  isSourceManagedSession,
  parseSessionOrigin,
  UNKNOWN_SESSION_ORIGIN,
  type SessionOrigin,
} from './session-origin.js';

export type SessionDialogueMode = 'clarify' | 'coding' | 'programmer';

export interface ParsedWorkspaceBinding {
  root: string;
  kind: 'directory' | 'worktree';
  repoRoot?: string;
  branch?: string;
  baseRef?: string;
  importedAt?: string;
}

export type { SessionOrigin, SessionOriginSource } from './session-origin.js';

interface ParsedSessionMetadata {
  /**
   * 创建该会话的工具（`metadata.createdByTool`）。
   *
   * 目前只有两类：`task`（`subagent` / `delegate_task` 派生的子代理会话）与
   * `look_at`（多模态解读的辅助会话）。**这是判定「子代理会话」的权威标记**：
   * `parentSessionId` 不能单独用作判据——对话分支（`use-chat-branch-session`）
   * 同样写 `parentSessionId`，但它是用户主动创建的一等会话。
   */
  createdByTool?: string;
  dialogueMode: SessionDialogueMode;
  icon?: string;
  modelId?: string;
  modelLabel?: string;
  /**
   * 会话来源（`metadata.source`）。渠道 / 定时任务会话**没有**对话模式，
   * 由 `isSourceManagedSession(origin)` 判定是否必须按只读对待。
   */
  origin: SessionOrigin;
  parentSessionId?: string;
  /** 审批方式档位：规范字段，旧数据由 yoloMode 布尔回退推导。 */
  permissionMode: SessionPermissionMode;
  /** 会话级「PTC 模式」开关：`true` = 本会话不向模型提供 `run_code`。 */
  runCodeDisabled: boolean;
  /** SSH 远程工作区绑定的连接 id；存在即表示 workingDirectory 是远端绝对路径。 */
  sshConnectionId?: string;
  teamWorkspaceId?: string;
  workingDirectory: string | null;
  workspaceBinding?: ParsedWorkspaceBinding;
  yoloMode: boolean;
}

const FALLBACK_PARSED_SESSION_METADATA: ParsedSessionMetadata = {
  dialogueMode: 'clarify',
  origin: UNKNOWN_SESSION_ORIGIN,
  permissionMode: 'ask',
  runCodeDisabled: false,
  workingDirectory: null,
  yoloMode: false,
};

const SESSION_METADATA_CACHE_MAX_SIZE = 500;
const sessionMetadataCache = new Map<string, ParsedSessionMetadata>();

const DIALOGUE_MODE_LABELS: Record<SessionDialogueMode, string> = {
  clarify: '澄清(方案)',
  coding: '编程',
  programmer: '程序员',
};

export function extractWorkingDirectory(metadataJson?: string): string | null {
  return parseSessionMetadata(metadataJson).workingDirectory;
}

export function extractWorkspaceBinding(metadataJson?: string): ParsedWorkspaceBinding | null {
  return parseSessionMetadata(metadataJson).workspaceBinding ?? null;
}

export function extractParentSessionId(metadataJson?: string): string | null {
  return parseSessionMetadata(metadataJson).parentSessionId ?? null;
}

/**
 * 会话绑定的 SSH 连接 id（存在即表示会话运行在远端工作区模式）。
 * 用于「新建会话」继承上下文时把工作区路径与连接绑定一起带走，
 * 避免只继承远端路径却丢掉连接 id 造成绑定错位。
 */
export function extractSshConnectionId(metadataJson?: string): string | null {
  return parseSessionMetadata(metadataJson).sshConnectionId ?? null;
}

export interface SessionModeLabelOptions {
  /** 是否包含对话模式标签（澄清(方案) / 编程 / 程序员）。默认包含。 */
  includeDialogueMode?: boolean;
  /** 是否包含审批档位标签（YOLO / 编辑自动）。默认包含。 */
  includePermissionMode?: boolean;
  /** 是否包含模型名标签。默认包含。 */
  includeModel?: boolean;
}

/**
 * 生成会话标签列表。
 *
 * 会话列表等展示场景可关闭 `includeDialogueMode` / `includeModel`，
 * 仅保留审批档位等运行状态信息。
 */
export function getSessionModeLabels(
  metadataJson?: string,
  options: SessionModeLabelOptions = {},
): string[] {
  const { includeDialogueMode = true, includePermissionMode = true, includeModel = true } = options;
  const metadata = parseSessionMetadata(metadataJson);
  const labels: string[] = [];

  if (includeDialogueMode) {
    labels.push(DIALOGUE_MODE_LABELS[metadata.dialogueMode]);
  }

  if (includePermissionMode) {
    if (metadata.permissionMode === 'yolo') {
      labels.push('YOLO');
    } else if (metadata.permissionMode === 'auto-edit') {
      labels.push('编辑自动');
    }
  }

  if (includeModel) {
    // 优先使用保存的 modelLabel，回退到格式化 modelId
    const modelLabel = metadata.modelLabel || formatModelLabel(metadata.modelId);
    if (modelLabel) {
      labels.push(modelLabel);
    }
  }

  return labels;
}

export function hasParentSession(metadataJson?: string): boolean {
  return extractParentSessionId(metadataJson) !== null;
}

/**
 * 该会话是否**子代理会话**（由 `task` 工具派生的子会话）。
 *
 * 判据只认 `createdByTool === 'task'`，**不得**退化成「有 parentSessionId 就是子代理」：
 * 对话分支（`use-chat-branch-session` 的 `importSession` + `updateMetadata`）同样写
 * `parentSessionId`，但它是用户主动创建的一等会话，必须继续出现在主会话列表里。
 *
 * `look_at` 派生的辅助会话（`createdByTool: 'look_at'`）刻意**不算**子代理会话：它没有
 * 对应的「子代理」语义（不跑独立回合、不出现在子代理面板），归到子代理会让它从列表里
 * 消失且无处可去。
 *
 * 注意这是**历史遗留口径**：`look_at` 现在不再派生辅助会话（`runLookAtTool` 直接复用
 * 归属会话 id 上送），但库里已有的旧行仍按此口径保留在主列表中，别把它们判成子代理。
 */
export function isSubagentSession(metadataJson?: string): boolean {
  return parseSessionMetadata(metadataJson).createdByTool === 'task';
}

export function hasTeamWorkspace(metadataJson?: string): boolean {
  return parseSessionMetadata(metadataJson).teamWorkspaceId != null;
}

export function extractSessionIcon(metadataJson?: string): string | undefined {
  return parseSessionMetadata(metadataJson).icon;
}

export function extractDialogueMode(metadataJson?: string): SessionDialogueMode {
  return parseSessionMetadata(metadataJson).dialogueMode;
}

export function extractSessionOrigin(metadataJson?: string): SessionOrigin {
  return parseSessionMetadata(metadataJson).origin;
}

/**
 * 该会话是否由来源托管（渠道 / 定时任务）：其对话模式由来源侧决定，网页端必须只读
 *（顶栏不渲染模式切换器，且不把 `dialogueMode` 写进 metadata）。
 */
export function isSourceManagedSessionMetadata(metadataJson?: string): boolean {
  return isSourceManagedSession(extractSessionOrigin(metadataJson));
}

function parseSessionMetadata(metadataJson?: string): ParsedSessionMetadata {
  if (!metadataJson) {
    return FALLBACK_PARSED_SESSION_METADATA;
  }

  const cached = sessionMetadataCache.get(metadataJson);
  if (cached) {
    return cached;
  }

  try {
    const parsed = JSON.parse(metadataJson) as {
      channel?: unknown;
      createdByTool?: unknown;
      dialogueMode?: unknown;
      icon?: unknown;
      modelId?: unknown;
      modelLabel?: unknown;
      parentSessionId?: unknown;
      permissionMode?: unknown;
      runCodeDisabled?: unknown;
      source?: unknown;
      sshConnectionId?: unknown;
      teamWorkspaceId?: unknown;
      workingDirectory?: unknown;
      workspace?: unknown;
      yoloMode?: unknown;
    };

    const permissionMode: SessionPermissionMode =
      parsed.permissionMode === 'ask' ||
      parsed.permissionMode === 'auto-edit' ||
      parsed.permissionMode === 'yolo'
        ? parsed.permissionMode
        : parsed.yoloMode === true
          ? 'yolo'
          : 'ask';

    const workspaceBinding = parseWorkspaceBinding(parsed.workspace);
    const metadata: ParsedSessionMetadata = {
      createdByTool: normalizeOptionalString(parsed.createdByTool),
      dialogueMode:
        parsed.dialogueMode === 'clarify' ||
        parsed.dialogueMode === 'coding' ||
        parsed.dialogueMode === 'programmer'
          ? parsed.dialogueMode
          : FALLBACK_PARSED_SESSION_METADATA.dialogueMode,
      icon: normalizeOptionalString(parsed.icon),
      modelId: normalizeOptionalString(parsed.modelId),
      modelLabel: normalizeOptionalString(parsed.modelLabel),
      origin: parseSessionOrigin(parsed),
      parentSessionId: normalizeOptionalString(parsed.parentSessionId),
      permissionMode,
      sshConnectionId: normalizeOptionalString(parsed.sshConnectionId),
      teamWorkspaceId: normalizeOptionalString(parsed.teamWorkspaceId),
      workingDirectory: normalizeOptionalString(parsed.workingDirectory) ?? null,
      ...(workspaceBinding ? { workspaceBinding } : {}),
      // 布尔字段只作为档位的派生投影，避免两个字段互相矛盾。
      // 键缺席 = 历史行为（可用），因此只认字面 `true`。
      runCodeDisabled: parsed.runCodeDisabled === true,
      yoloMode: permissionMode === 'yolo',
    };

    setCachedSessionMetadata(metadataJson, metadata);
    return metadata;
  } catch {
    setCachedSessionMetadata(metadataJson, FALLBACK_PARSED_SESSION_METADATA);
    return FALLBACK_PARSED_SESSION_METADATA;
  }
}

function setCachedSessionMetadata(metadataJson: string, metadata: ParsedSessionMetadata): void {
  if (sessionMetadataCache.size >= SESSION_METADATA_CACHE_MAX_SIZE) {
    const oldestKey = sessionMetadataCache.keys().next().value;
    if (typeof oldestKey === 'string') {
      sessionMetadataCache.delete(oldestKey);
    }
  }

  sessionMetadataCache.set(metadataJson, metadata);
}

function parseWorkspaceBinding(value: unknown): ParsedWorkspaceBinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const root = normalizeOptionalString(record['root']);
  const kind = record['kind'];
  if (!root || (kind !== 'directory' && kind !== 'worktree')) return undefined;
  return {
    root,
    kind,
    ...(normalizeOptionalString(record['repoRoot'])
      ? { repoRoot: normalizeOptionalString(record['repoRoot']) as string }
      : {}),
    ...(normalizeOptionalString(record['branch'])
      ? { branch: normalizeOptionalString(record['branch']) as string }
      : {}),
    ...(normalizeOptionalString(record['baseRef'])
      ? { baseRef: normalizeOptionalString(record['baseRef']) as string }
      : {}),
    ...(normalizeOptionalString(record['importedAt'])
      ? { importedAt: normalizeOptionalString(record['importedAt']) as string }
      : {}),
  };
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function formatModelLabel(modelId?: string): string | null {
  const normalized = normalizeOptionalString(modelId);
  if (!normalized) {
    return null;
  }

  if (/^gpt[-_]/iu.test(normalized)) {
    return normalized.replace(/^gpt/iu, 'GPT');
  }

  return normalized
    .split(/[-_/]+/u)
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      if (/^\d+(?:\.\d+)?$/u.test(segment)) {
        return segment;
      }

      return segment.charAt(0).toUpperCase() + segment.slice(1);
    })
    .join(' ');
}
