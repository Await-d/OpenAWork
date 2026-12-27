/**
 * bash 域 handler(261009-tool-sandbox 拆分 P2 / T-11)。
 *
 * 由 `tool-sandbox.ts::executeGatewayManagedToolImpl` 原位搬出,零行为变更:
 * bash / interactive_bash / run_bash_in_background / bash_output / bash_kill
 * 分支体逐字保留。派发顺序仍由门面的 if 链决定(本模块不参与顺序决策)。
 */

import type { ToolCallResult } from '@openAwork/agent-core';
import { assertSessionWorkingDirectory } from '../../../workspace/workspace-safety.js';
import { bashToolDefinition, deriveBashDescription, runBashCommand } from '../../bash-tools.js';
import {
  interactiveBashToolDefinition,
  runInteractiveBashCommand,
} from '../../interactive-bash-tools.js';
import {
  dispatchBashKill,
  dispatchBashOutput,
  dispatchRunBashInBackground,
} from '../../run-background-bash-tools.js';
import { dispatchRemoteRunBashInBackground } from '../../ssh-background-bash.js';
import type { SandboxHandlerContext } from '../context.js';
import { getSessionOwnerUserId } from '../session-context.js';
import { formatValidationIssues } from '../task-background.js';
import { assertExecutorInteractiveShellAllowed } from '../../shell-write-scope-guard.js';

export async function handleBashTool(ctx: SandboxHandlerContext): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, signal, executionContext } = ctx;
  const parsed = bashToolDefinition.inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatValidationIssues(parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }

  // Resolve owner user id for session_terminals bookkeeping. Falls
  // back to the session row if the execution context didn't thread
  // a userId explicitly (e.g. some non-stream call paths).
  const ownerUserId = executionContext?.userId ?? getSessionOwnerUserId(sessionId) ?? undefined;

  const bashStartAt = Date.now();
  const output = await runBashCommand(parsed.data, {
    signal,
    sessionId,
    ...(executionContext?.onPartialOutput
      ? { onPartialOutput: executionContext.onPartialOutput }
      : {}),
    ...(ownerUserId
      ? {
          tracking: {
            sessionId,
            userId: ownerUserId,
            toolName: 'bash',
            kind: 'foreground' as const,
            ...(executionContext?.clientRequestId
              ? { clientRequestId: executionContext.clientRequestId }
              : {}),
            ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
            ...(parsed.data.description
              ? { description: parsed.data.description }
              : { description: deriveBashDescription(parsed.data.command) }),
          },
        }
      : {}),
  });
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output,
    // `benignExit` 是「退出码 1 不属于失败」的权威判定，由 `runBashCommand` 内部
    // 用 `isBenignExitOne` 算出后随结果下发——这里只读，不重算（两份判定迟早错位）。
    //
    // 只看 `exitCode !== 0` 会让同一条命令拿到两个相反结论：顶层 `ls | grep x`
    // 带着 `benignExit: true`、排障包判成「语义正常」，而 `run_code` 的
    // `invokeTool` 见 `isError === true` 直接抛错，把整段编排脚本打断。模型写的
    // 「grep 没匹配就换条路」因此必然失败，还要多烧几轮重试。
    isError: output.exitCode !== 0 && !output.benignExit,
    durationMs: Date.now() - bashStartAt,
  };
}

export async function handleInteractiveBashTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  const parsedTmux = interactiveBashToolDefinition.inputSchema.safeParse(rawInput);
  if (!parsedTmux.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatValidationIssues(parsedTmux.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  const workingDirectory = assertSessionWorkingDirectory(sessionId);
  try {
    assertExecutorInteractiveShellAllowed({ sessionId });
  } catch (error) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: error instanceof Error ? error.message : String(error),
      isError: true,
      durationMs: 0,
    };
  }
  const ownerUserId = executionContext?.userId ?? getSessionOwnerUserId(sessionId) ?? undefined;
  const output = await runInteractiveBashCommand(parsedTmux.data.tmux_command, {
    sessionId,
    ...(ownerUserId ? { userId: ownerUserId } : {}),
    workingDirectory,
    ...(executionContext?.clientRequestId
      ? { clientRequestId: executionContext.clientRequestId }
      : {}),
    toolCallId: request.toolCallId,
  });
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output,
    isError: typeof output === 'string' && output.startsWith('Error:'),
    durationMs: 0,
  };
}

export async function handleRunBashInBackgroundTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  const ownerUserId = executionContext?.userId ?? getSessionOwnerUserId(sessionId) ?? undefined;
  if (!ownerUserId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: 'run_bash_in_background 无法解析会话 owner，请稍后再试。',
      isError: true,
      durationMs: 0,
    };
  }

  const dispatchContext = {
    sessionId,
    userId: ownerUserId,
    ...(executionContext?.clientRequestId
      ? { clientRequestId: executionContext.clientRequestId }
      : {}),
    toolCallId: request.toolCallId,
  };

  // SSH 绑定会话：命令必须起在远端 PTY 上。分类上 `run_bash_in_background` 属于
  // `SSH_REMOTE_EXECUTABLE_TOOLS`，因此 `sshResolution` 一定是解析过的 —— ready 走
  // 远端，unavailable 已在外层被拒（不会走到这里），`unbound` 落回本地。
  //
  // 这里不在 `ssh-remote-execution.ts` 的 `dispatchRemoteTool` 里分支，是为了
  // 避免 `ssh-remote-execution → ssh-background-bash → ssh-remote-execution` 的
  // 循环依赖（后者要用它的 `resolveRemotePath` / `SshRemoteExecutionContext`）。
  if (ctx.sshResolution?.kind === 'ready') {
    const remote = await dispatchRemoteRunBashInBackground({
      context: dispatchContext,
      ssh: ctx.sshResolution.context,
      rawInput,
    });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: remote.ok ? remote.output : remote.error,
      isError: !remote.ok,
      durationMs: 0,
    };
  }

  const result = await dispatchRunBashInBackground({
    context: dispatchContext,
    rawInput,
  });
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: result.ok ? result.output : result.error,
    isError: !result.ok,
    durationMs: 0,
  };
}

export async function handleBashOutputTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  const ownerUserId = executionContext?.userId ?? getSessionOwnerUserId(sessionId) ?? undefined;
  if (!ownerUserId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: 'bash_output 无法解析会话 owner，请稍后再试。',
      isError: true,
      durationMs: 0,
    };
  }
  const result = dispatchBashOutput({
    context: {
      sessionId,
      userId: ownerUserId,
      ...(executionContext?.clientRequestId
        ? { clientRequestId: executionContext.clientRequestId }
        : {}),
      toolCallId: request.toolCallId,
    },
    rawInput,
  });
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: result.ok ? result.output : result.error,
    isError: !result.ok,
    durationMs: 0,
  };
}

export async function handleBashKillTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput, executionContext } = ctx;
  const ownerUserId = executionContext?.userId ?? getSessionOwnerUserId(sessionId) ?? undefined;
  if (!ownerUserId) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: 'bash_kill 无法解析会话 owner，请稍后再试。',
      isError: true,
      durationMs: 0,
    };
  }
  const result = dispatchBashKill({
    context: {
      sessionId,
      userId: ownerUserId,
      ...(executionContext?.clientRequestId
        ? { clientRequestId: executionContext.clientRequestId }
        : {}),
      toolCallId: request.toolCallId,
    },
    rawInput,
  });
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: result.ok ? result.output : result.error,
    isError: !result.ok,
    durationMs: 0,
  };
}
