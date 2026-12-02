import type { MessageContent, RunEvent } from '@openAwork/shared';

const INTERNAL_ASSISTANT_EVENT_SOURCE = 'openawork_internal';

type AssistantEventKind =
  'agent' | 'audit' | 'compaction' | 'mcp' | 'permission' | 'skill' | 'task' | 'tool';

type AssistantEventStatus = 'error' | 'paused' | 'running' | 'success';

interface AssistantEventPayload {
  kind: AssistantEventKind;
  message: string;
  status: AssistantEventStatus;
  title: string;
}

export function buildAssistantEventMessageContent(event: RunEvent): MessageContent[] | null {
  if (event.type === 'compaction') {
    const detailParts = [event.summary];
    if (typeof event.compactedMessages === 'number') {
      detailParts.push(`新增压缩：${event.compactedMessages} 条`);
    }
    if (typeof event.representedMessages === 'number') {
      detailParts.push(`累计覆盖：${event.representedMessages} 条`);
    }

    return [
      {
        type: 'text',
        text: JSON.stringify({
          type: 'compaction',
          payload: {
            title: 'compact',
            summary: detailParts.filter((item) => item.trim().length > 0).join('\n'),
            trigger: event.trigger,
            ...(event.phase ? { phase: event.phase } : {}),
          },
        }),
      },
    ];
  }

  const text = createAssistantEventText(event);
  return text ? [{ type: 'text', text }] : null;
}

function createAssistantEventText(event: RunEvent): string | null {
  // 用户轮**永远不得**被镜像成 assistant 消息。
  //
  // 之前是靠「没有对应分支 → 落到末尾 return null」这个**偶然**结果正确的：一旦将来
  // 给某条新分支加了宽松的匹配条件（或新增了兜底卡片），用户刚发的那句话就会以
  // `role='assistant'` 的身份再落一条消息 —— 历史里凭空多出「助手重复了用户的话」，
  // 而且它会随快照水合一直留着。用户轮的正文已经在 `message_v2` 里有一份（
  // `persistStreamUserMessage`），这里显式返回 null 把这个不变量钉死。
  if (event.type === 'user_message') {
    return null;
  }

  if (event.type === 'permission_asked' || event.type === 'permission_replied') {
    return null;
  }

  if (event.type === 'question_asked' || event.type === 'question_replied') {
    return null;
  }

  if (event.type === 'task_update') {
    const messageParts: string[] = [];
    if (event.assignedAgent) {
      messageParts.push(`代理：${event.assignedAgent}`);
    }
    if (event.errorMessage) {
      messageParts.push(`错误：${event.errorMessage}`);
    } else if (event.result) {
      messageParts.push(`结果：${event.result}`);
    }
    if (event.reason) {
      messageParts.push(`原因：${formatTaskTerminalReason(event.reason)}`);
    }
    if ('parentTaskId' in event && typeof event.parentTaskId === 'string') {
      messageParts.push(`父任务：${event.parentTaskId}`);
    }
    if (event.parentSessionId) {
      messageParts.push(`父会话：${event.parentSessionId}`);
    }
    if (event.sessionId) {
      messageParts.push(`会话：${event.sessionId}`);
    }

    return createAssistantEventCardContent({
      kind: classifyAssistantEventKind(
        event.assignedAgent ? `${event.label} ${event.assignedAgent}` : event.label,
      ),
      title: `任务${formatTaskStatusLabel(event.status)}${event.reason === 'timeout' ? '（超时）' : ''} · ${event.label}`,
      message: messageParts.join('\n'),
      status:
        event.status === 'failed'
          ? 'error'
          : event.status === 'cancelled'
            ? 'paused'
            : event.status === 'pending'
              ? 'paused'
              : event.status === 'done'
                ? 'success'
                : 'running',
    });
  }

  if (event.type === 'session_child') {
    return createAssistantEventCardContent({
      kind: classifyAssistantEventKind(event.title ?? event.sessionId),
      title: '已创建子会话',
      message: [event.title, event.sessionId].filter((item) => Boolean(item)).join('\n'),
      status: 'success',
    });
  }

  if (event.type === 'audit_ref') {
    return createAssistantEventCardContent({
      kind: event.toolName ? classifyAssistantEventKind(event.toolName) : 'audit',
      title: '已记录审计引用',
      message: [event.toolName ? `工具：${event.toolName}` : '', `审计 ID：${event.auditLogId}`]
        .filter((item) => item.length > 0)
        .join('\n'),
      status: 'success',
    });
  }

  return null;
}

function createAssistantEventCardContent(payload: AssistantEventPayload): string {
  return JSON.stringify({
    source: INTERNAL_ASSISTANT_EVENT_SOURCE,
    type: 'assistant_event',
    payload,
  });
}

function classifyAssistantEventKind(text: string): AssistantEventKind {
  const normalized = text.trim().toLowerCase();
  if (normalized.includes('mcp') || normalized.includes('context7')) {
    return 'mcp';
  }
  if (normalized.includes('skill') || normalized.includes('技能')) {
    return 'skill';
  }
  if (
    normalized.includes('agent') ||
    normalized.includes('代理') ||
    normalized.includes('subagent') ||
    normalized.includes('oracle')
  ) {
    return 'agent';
  }
  if (normalized.includes('audit') || normalized.includes('审计')) {
    return 'audit';
  }
  if (normalized.includes('压缩') || normalized.includes('compact')) {
    return 'compaction';
  }
  if (normalized.includes('任务') || normalized.includes('task')) {
    return 'task';
  }
  return 'tool';
}

function formatTaskStatusLabel(
  status: Extract<RunEvent, { type: 'task_update' }>['status'],
): string {
  if (status === 'in_progress') return '进行中';
  if (status === 'done') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  return '待开始';
}

function formatTaskTerminalReason(reason: string): string {
  if (reason === 'timeout') return '执行超时';
  if (reason === 'cancelled') return '用户取消';
  return reason;
}
