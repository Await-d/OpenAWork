export type WorkbenchTaskKind = 'chat' | 'team';

export type WorkbenchTaskStatus = 'needs' | 'running' | 'idle' | 'completed';

export type WorkbenchFilter = 'all' | 'needs' | 'running' | 'done';

export type WorkbenchNeedsType = 'question' | 'resume' | 'review' | 'failure';

export type WorkbenchTone = 'coral' | 'amber' | 'lilac' | 'mint' | 'sky' | 'slate' | 'yellow';

export type WorkbenchGroupKind = 'pending' | 'pinned' | 'project';

export type WorkbenchColumnKey = 'left' | 'center' | 'right';

export interface WorkbenchNeeds {
  readonly type: WorkbenchNeedsType;
  readonly label: string;
  readonly detail: string;
  readonly actionLabel: string;
  readonly count: number;
}

export interface WorkbenchTask {
  readonly id: string;
  readonly kind: WorkbenchTaskKind;
  readonly title: string;
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly projectTone: WorkbenchTone;
  readonly updatedAt: string;
  readonly status: WorkbenchTaskStatus;
  readonly statusLabel: string;
  readonly snippet: string;
  readonly route: string;
  readonly needs: WorkbenchNeeds | null;
  readonly pinned: boolean;
  readonly workspacePath: string | null;
  readonly teamWorkspaceId: string | null;
  readonly searchText: string;
}

export interface WorkbenchProjectOption {
  readonly key: string;
  readonly label: string;
  readonly kind: WorkbenchTaskKind;
  readonly path: string | null;
  readonly teamWorkspaceId: string | null;
  readonly tone: WorkbenchTone;
}

export interface WorkbenchGroup {
  readonly id: string;
  readonly kind: WorkbenchGroupKind;
  readonly title: string;
  readonly hint: string;
  readonly tone: WorkbenchTone;
  readonly tasks: readonly WorkbenchTask[];
  readonly projectKey: string | null;
}

export interface WorkbenchColumn {
  readonly key: WorkbenchColumnKey;
  readonly groups: readonly WorkbenchGroup[];
}

export interface WorkbenchFilterCounts {
  readonly all: number;
  readonly needs: number;
  readonly running: number;
  readonly done: number;
}

export interface WorkbenchData {
  readonly tasks: readonly WorkbenchTask[];
  readonly projects: readonly WorkbenchProjectOption[];
  readonly groups: readonly WorkbenchGroup[];
  readonly counts: WorkbenchFilterCounts;
}

export interface WorkbenchFilters {
  readonly filter: WorkbenchFilter;
  readonly projectKey: string;
  readonly search: string;
}

export interface FilteredWorkbenchData {
  readonly groups: readonly WorkbenchGroup[];
  readonly counts: WorkbenchFilterCounts;
  readonly scopedTaskCount: number;
  readonly visibleTaskCount: number;
}

export interface WorkbenchChatSessionInput {
  readonly id: string;
  readonly title: string | null;
  readonly updated_at: string;
  readonly state_status?: 'idle' | 'running' | 'paused';
  readonly last_turn_status?: 'completed' | 'cancelled' | 'error' | null;
  readonly metadata_json?: string;
}

export interface WorkbenchTeamSessionInput {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly stateStatus: string;
  readonly workspacePath: string | null;
  readonly teamWorkspaceId: string | null;
  readonly paused?: boolean;
}

export interface WorkbenchTeamWorkspaceInput {
  readonly id: string;
  readonly name: string;
  readonly defaultWorkingRoot?: string | null;
}

export interface WorkbenchRuntimeSessionInput {
  readonly id: string;
  readonly parentSessionId: string | null;
}

export interface WorkbenchRuntimeClarificationInput {
  readonly id: string;
  readonly sessionId: string;
  readonly status: string;
  readonly question: string;
  readonly createdAt?: number;
}

export interface WorkbenchRuntimeHandoffInput {
  readonly id: string;
  readonly fromSessionId: string;
  readonly toRoleLayer?: string | null;
  readonly state: string;
  readonly paused?: boolean;
  readonly failureReason?: string | null;
  readonly payload?: unknown;
}

export interface WorkbenchRuntimeInput {
  readonly sessions?: readonly WorkbenchRuntimeSessionInput[];
  readonly clarifications?: readonly WorkbenchRuntimeClarificationInput[];
  readonly handoffs?: readonly WorkbenchRuntimeHandoffInput[];
}

export interface BuildWorkbenchDataInput {
  readonly sessions: readonly WorkbenchChatSessionInput[];
  readonly teamSessions: readonly WorkbenchTeamSessionInput[];
  readonly workspaces: readonly WorkbenchTeamWorkspaceInput[];
  readonly runtime: WorkbenchRuntimeInput | null;
  readonly pinnedSessionIds: readonly string[];
}
