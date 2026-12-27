import type { CommandDescriptor, CommandResultCard, RunEvent } from '@openAwork/shared';
import { createCommandsClient, createRandomUuid } from '@openAwork/web-client';
import { toComposerSlashToken } from '../../../../components/conversation-runtime/messages/support.js';
import type { SlashCommandItem } from '../../../../components/conversation-runtime/messages/support.js';

interface ExecuteServerCommandParams {
  command: CommandDescriptor;
  currentSessionId: string | null;
  gatewayUrl: string;
  rawInput: string;
  token: string | null;
  unavailableMessage: string;
  unavailableTitle: string;
  onCard: (card: CommandResultCard) => void;
  onEvents: (events: RunEvent[]) => void;
  onOpenRightPanel: () => void;
  /**
   * 会话归属校验（同步真相，通常是 `activeSessionRef.current === sessionId`）。
   *
   * `onEvents` / `onCard` 写的是**当前转录**，而这两个回调在 `await` 之后才触发 ——
   * 请求在途期间用户完全可以切到另一个会话。切走后仍落库，就会把原会话的压缩卡片
   * 写进新会话（现场表现：切过去的会话从没压缩过，却挂着「已压缩上下文」；而且这份
   * 污染会被 `sessionViewCache` 一起缓存，切回来还在）。
   *
   * 丢弃是安全的：服务端已经在原会话上执行完毕，切回时 `/recovery` 快照会带来真实
   * 状态。必须保留的只有 `await` 之前发出的乐观事件（那属于原会话，此刻仍在原会话上）。
   */
  isSessionActive: (sessionId: string) => boolean;
}

function isCompactionCommand(command: CommandDescriptor): boolean {
  return command.action.kind === 'compact_session';
}

function buildCommandRunId(sessionId: string, commandId: string, executionId: string): string {
  return `command:${sessionId}:${commandId}:${executionId}`;
}

function buildOptimisticCommandEvents(
  command: CommandDescriptor,
  sessionId: string,
  executionId: string,
): RunEvent[] {
  if (!isCompactionCommand(command)) {
    return [];
  }

  const runId = buildCommandRunId(sessionId, command.id, executionId);
  return [
    {
      type: 'compaction',
      summary: '正在压缩会话上下文。',
      trigger: 'manual',
      phase: 'started',
      cause: 'manual',
      strategy: 'runtime_replace',
      runId,
      eventId: `${sessionId}:${command.id}:${executionId}:compaction:started`,
      occurredAt: Date.now(),
    },
  ];
}

function buildCommandFailureEvents(
  command: CommandDescriptor,
  sessionId: string,
  executionId: string,
  message: string,
): RunEvent[] {
  if (!isCompactionCommand(command)) {
    return [];
  }

  const runId = buildCommandRunId(sessionId, command.id, executionId);
  return [
    {
      type: 'compaction',
      summary: message,
      trigger: 'manual',
      phase: 'failed',
      cause: 'manual',
      strategy: 'runtime_replace',
      runId,
      eventId: `${sessionId}:${command.id}:${executionId}:compaction:request-failed`,
      occurredAt: Date.now(),
    },
  ];
}

function buildCommandFailureCard(command: CommandDescriptor, message: string): CommandResultCard {
  if (isCompactionCommand(command)) {
    return {
      type: 'status',
      title: '压缩未完成',
      message,
      tone: 'warning',
    };
  }

  return {
    type: 'status',
    title: `${resolveCommandDisplayLabel(command)} 执行失败`,
    message,
    tone: 'warning',
  };
}

function resolveCommandDisplayLabel(command: CommandDescriptor): string {
  if (command.action.kind === 'compact_session') {
    return 'compact';
  }

  return command.label;
}

export function createServerSlashCommandItem(command: CommandDescriptor): SlashCommandItem {
  return {
    id: command.id,
    kind: 'slash',
    source: 'command',
    type: 'insert',
    label: resolveCommandDisplayLabel(command),
    description: command.description ?? '',
    badgeLabel: '命令',
    token: toComposerSlashToken(command.label),
    insertText: `${command.label} `,
    // 服务端命令没有参数补全，选中即等于「执行它」。不这样标，菜单点选就只是把
    // `/xxx ` 补进输入框，用户看到「输入框多了一行、什么也没发生」，会当成点了没反应。
    sendOnSelect: true,
    onSelect: async () => undefined,
  };
}

export async function executeServerCommand(params: ExecuteServerCommandParams): Promise<void> {
  const sid = params.currentSessionId;
  if (!sid) {
    params.onCard({
      type: 'status',
      title: params.unavailableTitle,
      message: params.unavailableMessage,
      tone: 'warning',
    });
    return;
  }
  params.onOpenRightPanel();

  const executionId = isCompactionCommand(params.command) ? createRandomUuid() : undefined;
  const optimisticEvents = executionId
    ? buildOptimisticCommandEvents(params.command, sid, executionId)
    : [];
  if (optimisticEvents.length > 0) {
    params.onEvents(optimisticEvents);
  }

  // 以下所有回调都发生在 `await` 之后：先把「这条命令属于哪个会话」问一次，
  // 已切走就整段丢弃（理由见 `isSessionActive` 的注释）。
  const canLandInCurrentSession = () => params.isSessionActive(sid);

  try {
    const result = await createCommandsClient(params.gatewayUrl).execute(
      params.token ?? '',
      sid,
      params.command.id,
      {
        rawInput: params.rawInput,
        ...(executionId ? { executionId } : {}),
      },
    );

    if (!canLandInCurrentSession()) {
      return;
    }

    params.onEvents(result.events);

    if (result.card && !isCompactionCommand(params.command)) {
      params.onCard(result.card);
    }
  } catch (error) {
    if (!canLandInCurrentSession()) {
      return;
    }

    const message = error instanceof Error ? error.message : '执行命令失败。';
    const failureEvents = executionId
      ? buildCommandFailureEvents(params.command, sid, executionId, message)
      : [];
    if (failureEvents.length > 0) {
      params.onEvents(failureEvents);
    }
    if (!isCompactionCommand(params.command)) {
      params.onCard(buildCommandFailureCard(params.command, message));
    }
  }
}
