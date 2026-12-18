/**
 * session 域 handler(261009-tool-sandbox 拆分 P2 / T-09)。
 *
 * 由 `tool-sandbox.ts::executeGatewayManagedToolImpl` 原位搬出,零行为变更:
 * session_list / session_read / session_search / session_info / session_rename /
 * session_move / model_search / tool_search / read_tool_output 分支体逐字保留。
 * 派发顺序仍由门面的 if 链决定(本模块不参与顺序决策)。
 */

import type { ToolCallResult } from '@openAwork/agent-core';
import {
  permissionGetInputSchema,
  runPermissionGetTool,
} from '../../../permission/permission-get-tool.js';
import {
  getLatestReferencedToolResult,
  getSessionToolResultByCallId,
  getSessionToolResultByReference,
} from '../../../message/message-v2-adapter.js';
import {
  runSessionInfoTool,
  runSessionListTool,
  runSessionReadTool,
  runSessionSearchTool,
  sessionInfoToolDefinition,
  sessionListToolDefinition,
  sessionReadToolDefinition,
  sessionSearchToolDefinition,
} from '../../../session/session-manager-tools.js';
import { readToolInvokeAllowlist } from '../../../session/tool-invoke-allowlist.js';
import { writeSessionCheckpoint } from '../../../session/session-checkpoint-store.js';
import { sessionCheckpointInputSchema } from '../../session-checkpoint-tools.js';
import { modelSearchToolDefinition, runModelSearchTool } from '../../model-search-tools.js';
import {
  runSessionMoveTool,
  runSessionRenameTool,
  sessionMoveToolDefinition,
  sessionRenameToolDefinition,
} from '../../session-management-tools.js';
import { buildGatewayToolDefinitions } from '../../tool-definitions.js';
import {
  rankToolSearchCandidates,
  renderToolSignature,
  shouldFoldTool,
  toolSearchInputSchema,
} from '../../tool-folding.js';
import { readSpilledToolOutput } from '../../tool-output-spill.js';
import {
  buildReadToolOutputResponse,
  readToolOutputToolDefinition,
} from '../../tool-output-tools.js';
import type { SandboxHandlerContext } from '../context.js';
import { getSessionMetadata, getSessionOwnerUserId } from '../session-context.js';
import { formatToolInputValidationOutput } from '../whitelist.js';

export async function handleSessionListTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionListToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: await runSessionListTool(userId, parsed.data),
    isError: false,
    durationMs: 0,
  };
}

export async function handlePermissionGetTool(ctx: SandboxHandlerContext): Promise<ToolCallResult> {
  const { request, sessionId, rawInput } = ctx;
  const parsed = permissionGetInputSchema.safeParse(rawInput ?? {});
  const userId = getSessionOwnerUserId(sessionId);
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: !parsed.success
      ? formatToolInputValidationOutput(request.toolName, parsed.error.issues)
      : userId
        ? runPermissionGetTool(userId, parsed.data)
        : { request: null },
    isError: !parsed.success || !userId,
    durationMs: 0,
  };
}

export async function handleSessionReadTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionReadToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: runSessionReadTool(userId, parsed.data),
    isError: false,
    durationMs: 0,
  };
}

export async function handleSessionSearchTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionSearchToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: runSessionSearchTool(userId, parsed.data),
    isError: false,
    durationMs: 0,
  };
}

export async function handleSessionInfoTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionInfoToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: await runSessionInfoTool(userId, parsed.data),
    isError: false,
    durationMs: 0,
  };
}

export async function handleSessionRenameTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionRenameToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  const renamed = runSessionRenameTool(sessionId, userId, parsed.data);
  if (!renamed.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: renamed.error,
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: { sessionID: renamed.sessionID, title: renamed.title },
    isError: false,
    durationMs: 0,
  };
}

export async function handleSessionMoveTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = sessionMoveToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  const moved = runSessionMoveTool(sessionId, userId, parsed.data);
  if (!moved.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: moved.error,
      isError: true,
      durationMs: 0,
    };
  }
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      sessionID: moved.sessionID,
      workingDirectory: moved.workingDirectory,
      changed: moved.changed,
      forced: moved.forced,
    },
    isError: false,
    durationMs: 0,
  };
}

export async function handleModelSearchTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = modelSearchToolDefinition.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  const sessionMetadata = getSessionMetadata(sessionId);
  const ownProviderId =
    typeof sessionMetadata['providerId'] === 'string' ? sessionMetadata['providerId'] : undefined;
  try {
    const output = await runModelSearchTool(userId, parsed.data, { ownProviderId });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output,
      isError: false,
      durationMs: 0,
    };
  } catch (error) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: error instanceof Error ? error.message : String(error),
      isError: true,
      durationMs: 0,
    };
  }
}

export async function handleToolSearchTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = toolSearchInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  const allowlist = new Set(readToolInvokeAllowlist(sessionId, userId));
  const foldedTools = buildGatewayToolDefinitions().filter(
    (tool) => allowlist.has(tool.function.name) && shouldFoldTool(tool.function.name),
  );
  const matches = parsed.data.tool
    ? foldedTools
        .filter((tool) => tool.function.name === parsed.data.tool)
        .map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        }))
    : rankToolSearchCandidates(foldedTools, parsed.data.query ?? '')
        .slice(0, parsed.data.limit)
        .map((tool) => ({
          name: tool.function.name,
          description: (tool.function.description ?? '').split('\n', 1)[0]?.slice(0, 120),
          signature: renderToolSignature(tool.function.name, tool.function.parameters),
        }));
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output:
      matches.length > 0
        ? JSON.stringify({ tools: matches }, null, 2)
        : parsed.data.tool
          ? `Folded tool "${parsed.data.tool}" is not available in this session.`
          : `No folded tool matched "${parsed.data.query}". Try a broader keyword (e.g. "lsp", "session", "mcp", "media").`,
    isError: false,
    durationMs: 0,
  };
}

export async function handleReadToolOutputTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }

  if (executionContext?.userId && executionContext.userId !== userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: 'Current user does not own this session',
      isError: true,
      durationMs: 0,
    };
  }

  const parsed = readToolOutputToolDefinition.inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }

  const hasExplicitReference = Boolean(parsed.data.toolCallId ?? parsed.data.toolCallRef);
  // 只传选择参数（lineStart / jsonPath / charStart …）= 续读上一页的意图，
  // 此时回退到最近一次被引用的大输出，而不是直接判参数缺失。
  const useLatestReference = parsed.data.useLatestReferenced === true || !hasExplicitReference;
  const resolvedStored = parsed.data.toolCallId
    ? getSessionToolResultByCallId({
        sessionId,
        userId,
        toolCallId: parsed.data.toolCallId,
      })
    : parsed.data.toolCallRef
      ? getSessionToolResultByReference({
          sessionId,
          userId,
          toolCallRef: parsed.data.toolCallRef,
        })
      : useLatestReference
        ? getLatestReferencedToolResult({ sessionId, userId })
        : null;
  if (!resolvedStored) {
    const output = parsed.data.toolCallId
      ? `Tool result ${parsed.data.toolCallId} was not found in the current session`
      : parsed.data.useLatestReferenced === true
        ? [
            'No large referenced tool result was found in the current session.',
            'If the current session history already contains a toolCallId, call read_tool_output with that toolCallId instead of useLatestReferenced=true.',
          ].join(' ')
        : [
            '本次调用未提供 toolCallId / toolCallRef，已回退到「最近一次被引用的大输出」，但当前会话中没有可回退的记录。',
            '若当前会话历史里出现了 toolCallId，请显式传 toolCallId；超长调用 ID 传 toolCallRef。',
          ].join(' ');
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output,
      isError: true,
      durationMs: 0,
    };
  }

  // 超限工具结果可能已把全文落盘（tool-output-spill）：优先用 spill 文件，
  // 否则退回数据库里的截断输出。
  const spilledOutput = readSpilledToolOutput(sessionId, resolvedStored.toolCallId);
  const effectiveOutput = spilledOutput ?? resolvedStored.output;
  const serializedOutput = (() => {
    if (typeof effectiveOutput === 'string') {
      return effectiveOutput;
    }
    try {
      return JSON.stringify(effectiveOutput);
    } catch {
      return String(effectiveOutput);
    }
  })();

  const sizeBytes = Buffer.byteLength(serializedOutput, 'utf8');
  const response = buildReadToolOutputResponse({
    toolCallId: resolvedStored.toolCallId,
    output: effectiveOutput,
    isError: resolvedStored.isError,
    request: parsed.data,
    sizeBytes,
  });
  const latestReferenceNote = !hasExplicitReference
    ? `已自动解析为最近一个被引用的大输出：${resolvedStored.toolCallId}。${response.note ? ` ${response.note}` : ''}`
    : response.note;
  // 落盘取回时补一句来源说明，便于模型理解「这里能拿到超过持久化上限的全文」。
  const noteParts = [spilledOutput ? '（全文来自落盘文件）' : '', latestReferenceNote ?? ''].filter(
    (part) => part.length > 0,
  );
  const note = noteParts.length > 0 ? noteParts.join(' ') : undefined;
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      ...response,
      note,
    },
    isError: false,
    durationMs: 0,
  };
}

/**
 * `session_checkpoint`：只写当前会话 metadata 的进度快照。
 *
 * 权限层已按低风险 `allow` 放行；这里仍强制用**当前会话**（不接受模型传 session
 * id），避免子代理 / 委派场景把检查点写到别的会话。
 */
export async function handleSessionCheckpointTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: `Session owner not found for session ${sessionId}`,
      isError: true,
      durationMs: 0,
    };
  }

  const parsed = sessionCheckpointInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }

  const checkpoint = writeSessionCheckpoint({
    checkpoint: parsed.data,
    sessionId,
    updatedBy: 'agent',
    userId,
  });
  if (!checkpoint) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: '目标会话不存在或不属于当前账号。',
      isError: true,
      durationMs: 0,
    };
  }

  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: JSON.stringify({ checkpoint, ok: true }),
    isError: false,
    durationMs: 0,
  };
}
