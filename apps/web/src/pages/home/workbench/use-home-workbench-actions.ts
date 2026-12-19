import { useNavigate } from 'react-router';
import type { NavigateFunction } from 'react-router';
import { createSessionsClient, createTeamClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';
import { requestSessionListRefresh } from '../../../utils/session/session-list-events.js';
import { buildTeamSessionRoute } from '../../../utils/session/team-session-route.js';
import type { WorkbenchProjectOption } from './home-workbench.types.js';

const MAX_TASK_TITLE_LENGTH = 80;

export function buildWorkbenchTaskTitle(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_TASK_TITLE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_TASK_TITLE_LENGTH - 1)}…`;
}

interface CreateWorkbenchTaskDeps {
  readonly accessToken: string | null;
  readonly gatewayUrl: string;
  readonly navigate: NavigateFunction;
  readonly addSessionTab: (sessionId: string, title: string, workspacePath?: string) => string;
}

export interface CreateWorkbenchTaskInput {
  readonly text: string;
  readonly project: WorkbenchProjectOption;
}

async function createWorkbenchTask(
  deps: CreateWorkbenchTaskDeps,
  input: CreateWorkbenchTaskInput,
): Promise<boolean> {
  const text = input.text.trim();
  if (!text) {
    toast('先写下要开始的任务', 'error');
    return false;
  }
  if (!deps.accessToken || !deps.gatewayUrl) {
    toast('当前未连接网关，无法创建任务', 'error');
    return false;
  }

  const title = buildWorkbenchTaskTitle(text);
  try {
    if (input.project.kind === 'team' && input.project.teamWorkspaceId) {
      const teamClient = createTeamClient(deps.gatewayUrl);
      const session = await teamClient.createSession(
        deps.accessToken,
        input.project.teamWorkspaceId,
        {
          title,
          source: { kind: 'blank' },
          ...(input.project.path ? { workingDirectory: input.project.path } : {}),
        },
      );
      if (!session.id) {
        throw new Error('创建团队会话失败');
      }
      requestSessionListRefresh();
      void preloadRouteModuleByPath('/team');
      void deps.navigate(buildTeamSessionRoute(input.project.teamWorkspaceId, session.id));
      toast(`已在「${input.project.label}」创建团队任务`, 'success');
      return true;
    }

    const sessionsClient = createSessionsClient(deps.gatewayUrl);
    const session = await sessionsClient.create(deps.accessToken, {
      title,
      ...(input.project.path ? { metadata: { workingDirectory: input.project.path } } : {}),
      resolveModelConfig: { useDefaultModel: true, useDefaultThinking: true },
    });
    if (!session.id) {
      throw new Error('创建会话失败');
    }
    deps.addSessionTab(session.id, title, input.project.path ?? undefined);
    requestSessionListRefresh();
    void preloadRouteModuleByPath('/chat');
    void deps.navigate(`/chat/${session.id}`);
    toast(`已创建任务「${title}」`, 'success');
    return true;
  } catch (caught: unknown) {
    const message =
      caught instanceof Error && caught.message.trim().length > 0
        ? caught.message
        : '创建任务失败，请稍后重试';
    toast(message, 'error');
    return false;
  }
}

export function useHomeWorkbenchActions(): {
  readonly createTask: (input: CreateWorkbenchTaskInput) => Promise<boolean>;
} {
  const navigate = useNavigate();
  const accessToken = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const addSessionTab = useUIStateStore((state) => state.addSessionTab);

  return {
    createTask: (input) =>
      createWorkbenchTask({ accessToken, gatewayUrl, navigate, addSessionTab }, input),
  };
}
