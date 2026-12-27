/**
 * 空闲态输入建议的数据源：读取当前工作区浅层文件树 + package.json，
 * 交给 `runtime/data/workspace-suggestion-hints.ts` 推导真实工作区相关的建议。
 *
 * 只在建议气泡可见（空闲态）时启用，避免无谓的工作区请求；切换工作区 /
 * 会话或离开空闲态时通过 AbortController 取消在途请求。
 */

import { useEffect, useState } from 'react';
import {
  createWorkspaceClient,
  type WorkspaceClient,
  type WorkspaceFileReadOptions,
} from '@openAwork/web-client';
import { useWorkspaceReadIdentity } from '../../../stores/ui/uiState.js';
import {
  buildWorkspaceSuggestionHints,
  type WorkspaceSuggestionHint,
} from '../runtime/data/workspace-suggestion-hints.js';

export interface UseTeamWorkspaceSuggestionsOptions {
  readonly enabled: boolean;
  readonly workspacePath: string | null;
  readonly workspaceLabel?: string | null;
  readonly gatewayUrl: string | null;
  readonly token: string | null;
  readonly sessionId?: string | null;
}

export interface UseTeamWorkspaceSuggestionsResult {
  /** 当前建议是否由真实工作区内容推导（false 时 UI 回退内置示例）。 */
  readonly grounded: boolean;
  readonly loading: boolean;
  readonly suggestions: readonly WorkspaceSuggestionHint[];
}

interface LoadWorkspaceSuggestionHintsInput {
  readonly client: WorkspaceClient;
  readonly token: string;
  readonly workspacePath: string;
  readonly workspaceLabel: string | null | undefined;
  readonly identity: WorkspaceFileReadOptions;
  readonly signal: AbortSignal;
}

interface LoadWorkspaceSuggestionHintsResult {
  readonly grounded: boolean;
  readonly suggestions: readonly WorkspaceSuggestionHint[];
}

const EMPTY_RESULT: LoadWorkspaceSuggestionHintsResult = {
  grounded: false,
  suggestions: [],
};

interface LoadedState {
  readonly key: string | null;
  readonly grounded: boolean;
  readonly suggestions: readonly WorkspaceSuggestionHint[];
}

const EMPTY_LOADED_STATE: LoadedState = {
  key: null,
  grounded: false,
  suggestions: [],
};

function buildRequestKey(input: {
  enabled: boolean;
  workspacePath: string | null;
  workspaceLabel: string | null | undefined;
  gatewayUrl: string | null;
  token: string | null;
  sessionId: string | null | undefined;
  sshConnectionId: string | null;
}): string | null {
  if (!input.enabled || !input.workspacePath || !input.gatewayUrl || !input.token) {
    return null;
  }
  return [
    input.workspacePath,
    input.sessionId ?? '',
    input.sshConnectionId ?? '',
    input.workspaceLabel ?? '',
    input.gatewayUrl,
    input.token,
  ].join('\u0000');
}

async function loadWorkspaceSuggestionHints(
  input: LoadWorkspaceSuggestionHintsInput,
): Promise<LoadWorkspaceSuggestionHintsResult> {
  try {
    const treeResult = await input.client.fetchTreeResult(input.token, input.workspacePath, {
      depth: 1,
      signal: input.signal,
      ...input.identity,
    });
    if (!treeResult.ok) {
      return EMPTY_RESULT;
    }

    const packageNode = treeResult.nodes.find(
      (node) => node.type === 'file' && node.name === 'package.json',
    );
    let packageJsonText: string | null = null;
    if (packageNode) {
      const fileResult = await input.client.readFileResult(input.token, packageNode.path, {
        signal: input.signal,
        ...input.identity,
      });
      if (fileResult.ok && fileResult.file) {
        packageJsonText = fileResult.file.content;
      }
    }

    const hints = buildWorkspaceSuggestionHints({
      entries: treeResult.nodes,
      packageJsonText,
      workspaceLabel: input.workspaceLabel,
      workspacePath: input.workspacePath,
    });
    if (hints.length === 0) {
      return EMPTY_RESULT;
    }
    return { grounded: true, suggestions: hints };
  } catch {
    return EMPTY_RESULT;
  }
}

export function useTeamWorkspaceSuggestions(
  options: UseTeamWorkspaceSuggestionsOptions,
): UseTeamWorkspaceSuggestionsResult {
  const { enabled, workspacePath, workspaceLabel, gatewayUrl, token, sessionId } = options;
  const readIdentity = useWorkspaceReadIdentity();
  const sshConnectionId = readIdentity.sshConnectionId;
  const [loaded, setLoaded] = useState<LoadedState>(EMPTY_LOADED_STATE);
  const requestKey = buildRequestKey({
    enabled,
    gatewayUrl,
    sessionId,
    sshConnectionId,
    token,
    workspaceLabel,
    workspacePath,
  });

  useEffect(() => {
    if (!requestKey || !workspacePath || !gatewayUrl || !token) {
      setLoaded(EMPTY_LOADED_STATE);
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();
    const client = createWorkspaceClient(gatewayUrl);
    const identity: WorkspaceFileReadOptions = {
      ...(sessionId ? { sessionId } : {}),
      ...(sshConnectionId ? { sshConnectionId } : {}),
      workspaceRoot: workspacePath,
    };

    void loadWorkspaceSuggestionHints({
      client,
      token,
      workspacePath,
      workspaceLabel,
      identity,
      signal: controller.signal,
    }).then((result) => {
      if (cancelled) return;
      setLoaded({
        key: requestKey,
        grounded: result.grounded,
        suggestions: result.suggestions,
      });
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [gatewayUrl, requestKey, sessionId, sshConnectionId, token, workspaceLabel, workspacePath]);

  if (requestKey === null) {
    return { grounded: false, loading: false, suggestions: [] };
  }
  if (loaded.key !== requestKey) {
    // 新工作区 / 新会话尚在取数：不要先闪一帧旧建议或内置静态示例。
    return { grounded: false, loading: true, suggestions: [] };
  }
  return { grounded: loaded.grounded, loading: false, suggestions: loaded.suggestions };
}
