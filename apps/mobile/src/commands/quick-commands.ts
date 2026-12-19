import type { CommandAction, CommandExecutionResult } from '@openAwork/shared';

export function formatCommandExecutionResult(result: CommandExecutionResult): string {
  const card = result.card;
  if (card) {
    if (card.type === 'status') {
      return card.message.trim().length > 0 ? `${card.title}\n${card.message}` : card.title;
    }
    return `${card.title}\n${card.summary}`;
  }
  return result.events.length > 0 ? `命令已执行（${result.events.length} 个事件）` : '命令已执行';
}

export function resolveClientCommandRoute(action: CommandAction): string | null {
  switch (action.kind) {
    case 'navigate':
      return action.to === '/chat' ? '/sessions/new' : action.to;
    case 'create_session':
      return '/sessions/new';
    case 'open_companion_panel':
      return '/settings/companion';
    default:
      return null;
  }
}
