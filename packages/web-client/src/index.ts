// allow: SIZE_OK — package barrel export surface; entries are intentionally centralized.
export { GatewayWebSocketClient } from './gateway/gateway-ws.js';
export { GatewaySSEClient } from './gateway/gateway-sse.js';
export {
  CLIENT_SYNTHETIC_STREAM_ERROR_CODES,
  isClientSyntheticStreamErrorCode,
} from './gateway/client-stream-error-codes.js';
export type { ClientSyntheticStreamErrorCode } from './gateway/client-stream-error-codes.js';
export {
  createClientErrorReporter,
  CLIENT_ERROR_REPORT_TIMEOUT_MS,
} from './session/client-errors.js';
export type {
  ClientErrorReporter,
  ClientStreamErrorReportOutcome,
  ClientStreamErrorReportResult,
  ReportClientStreamErrorInput,
} from './session/client-errors.js';
export {
  AuthRequestRejectedError,
  TwoFactorRequiredError,
  TwoFactorSetupRequiredError,
  changeAccount,
  changePassword,
  login,
  refreshAccessToken,
  logout,
  verifyLoginTotp,
  beginLoginTotpSetup,
  confirmLoginTotpSetup,
  getTwoFactorStatus,
  beginTwoFactorSetup,
  enableTwoFactor,
  disableTwoFactor,
  regenerateTwoFactorRecoveryCodes,
  setRemoteTwoFactorPolicy,
  getTwoFactorTrustedSources,
  setTwoFactorTrustedSources,
} from './gateway/auth.js';
export type {
  AccountChangeResult,
  TokenPair,
  TotpSetupBundle,
  TwoFactorStatus,
  TotpConfirmResult,
  TwoFactorTrustedSources,
} from './gateway/auth.js';
export { getPairingQr, loginWithDesktopDefault, loginWithPairingToken } from './gateway/pairing.js';
export type { PairingQrResponse } from './gateway/pairing.js';
export type {
  GatewayStreamEvent,
  StreamChunkHandler,
  StreamEventHandler,
  SendMessageOptions,
} from './gateway/gateway-ws.js';
export { createCommandsClient } from './session/commands.js';
export type { CommandsClient, CommandsListResult } from './session/commands.js';
export { createNotificationsClient } from './infra/notifications.js';
export type {
  NotificationKind,
  NotificationPreferenceChannel,
  NotificationPreferenceEventType,
  NotificationPreferenceRecord,
  NotificationRecord,
  NotificationsClient,
  NotificationsListResult,
  NotificationStatus,
  NotificationView,
} from './infra/notifications.js';
export { createNotificationEventsConnection } from './infra/notification-events.js';
export type {
  ComposerQueueChangedFrame,
  ComposerQueueChangeReason,
  NotificationChangedEvent,
  NotificationChangeReason,
  NotificationEventsConnection,
  NotificationEventsHandlers,
  NotificationEventsSnapshot,
  NotificationEventsStatus,
  WorkspaceFilesChangeReason,
  WorkspaceFilesChangedFrame,
  SessionCheckpointChangedFrame,
  SessionCheckpointFramePhase,
  SessionCheckpointFrameValue,
  SessionReviewChangedFrame,
  SessionReviewChangeReason,
  SessionStateChangedFrame,
  SessionTurnOutcomeFrameValue,
} from './infra/notification-events.js';
export { createSessionExtensionsClient } from './session/session-extensions.js';
export type {
  SessionExtensionDecisionResult,
  SessionExtensionInheritance,
  SessionExtensionMcpSummary,
  SessionExtensionOperationDetail,
  SessionExtensionOperationStatus,
  SessionExtensionOperationSummary,
  SessionExtensionProposalResult,
  SessionExtensionScope,
  SessionExtensionSecretMeta,
  SessionExtensionSkillSummary,
  SessionExtensionState,
  SessionExtensionsClient,
} from './session/session-extensions.js';
export { createCapabilitiesClient } from './session/capabilities.js';
export type {
  CapabilitiesClient,
  CapabilitiesListResult,
  ChannelCapabilityCatalogCounts,
  ChannelCapabilityCatalogToolGroupCounts,
  ChannelCapabilityPreviewInput,
  ChannelCapabilityPreviewPermissions,
  SessionCapabilitiesResult,
  SessionMcpServerDetail,
} from './session/capabilities.js';
export { RESOURCE_USAGE_DEFAULTS, createResourcesClient } from './session/resources.js';
export type {
  ResourceAgentCatalogEntry,
  ResourceCatalog,
  ResourceCatalogEntry,
  ResourceCommandCatalogEntry,
  ResourceArea,
  ResourceExtensionCatalogEntry,
  ResourceFeature,
  ResourceIntegrationMode,
  ResourceMcpCatalogEntry,
  ResourcesClient,
  ResourcesListResult,
  ResourceSkillCatalogEntry,
  ResourceTextCatalogEntry,
  ResourceUsageKind,
  ResourceVisibility,
  UploadResourceInput,
} from './session/resources.js';
export { createAgentsClient } from './session/agents.js';
export type { AgentsClient, AgentsListResult } from './session/agents.js';
export { createTeamClient } from './team/team.js';
export type {
  CreateTeamSessionInput,
  CreateTeamThreadInput,
  ImportTeamWorkspaceSessionInput,
  TeamSessionTemplateSourceKind,
  CreateTeamWorkspaceInput,
  CreateTeamMemberInput,
  CreateTeamMessageInput,
  CreateTeamSessionShareInput,
  CreateTeamTaskInput,
  TeamAuditLogRecord,
  TeamClient,
  TeamMemberRecord,
  TeamMemberSlotInput,
  TeamMessageRecord,
  TeamRuntimeReadModel,
  TeamRuntimeLoadResult,
  TeamRuntimeDiagnostics,
  TeamRuntimeAlertControlActionResult,
  TeamRuntimeAlertControlRecord,
  TeamRuntimeReconcileStaleThreadsResult,
  TeamRuntimePauseAllResult,
  TeamRuntimeResumeAllResult,
  TeamRuntimeRoleInstanceRecord,
  TeamRuntimePlanningProgressRecord,
  TeamRuntimeTaskGroupRecord,
  TeamRuntimeSessionRecord,
  TeamToolCallRecord,
  TeamUsageRecord,
  SharedSessionDetailLoadResult,
  SharedSessionPresenceLoadResult,
  TeamWorkspaceDetailLoadResult,
  TeamWorkspaceListLoadResult,
  TeamWorkspaceSnapshotLoadResult,
  TeamInitActionResult,
  TeamSessionShareRecord,
  TeamTaskRecord,
  TeamWorkspaceDetail,
  TeamWorkspaceSnapshot,
  TeamWorkspaceSummary,
  TeamWorkspaceVisibility,
  UpdateTeamWorkspaceInput,
  UpdateTeamTaskInput,
} from './team/team.js';
export { createTeamPhaseAClient } from './team/team-phase-a.js';
export type {
  AgentPersonaRecord,
  ConstitutionRecord,
  ConstitutionLoadResult,
  ConstitutionTemplate,
  ConstitutionTemplatesLoadResult,
  ConvergeDeviation,
  ConvergeResult,
  DefaultSoul,
  ForceApplyStateLoadResult,
  ForceApplyState,
  InstructionStackPreviewLoadResult,
  InstructionStackPreview,
  LayerCapabilitySummary,
  LayerToolsetCategory,
  LayerCapabilitiesLoadResult,
  PersonaLoadResult,
  MemoryWriteBlocked,
  PersonaResponse,
  RateLimited,
  SoulRoleLayer,
  TeamArtifactsListResult,
  TeamPhaseAClient,
  TeamWorkspaceKnowledgeListResult,
  TeamWorkspaceKnowledgeRecord,
  TeamWorkspaceKnowledgeRoleLayer,
  TeamWorkspaceKnowledgeSource,
  TeamWorkspaceKnowledgeType,
  UpsertTeamWorkspaceKnowledgeInput,
  UpsertTeamWorkspaceKnowledgeResult,
  UserMemoryLoadResult,
  UserMemoryRecord,
  VersionConflict,
} from './team/team-phase-a.js';
export { createWorkflowsClient } from './infra/workflows.js';
export type {
  AssignTeamModelCandidate,
  AssignTeamModelsInput,
  AssignTeamModelsResult,
  CreateWorkflowTemplateInput,
  EvaluatePromptInput,
  OptimizePromptInput,
  PromptCandidate,
  PromptCompareEvaluationInput,
  PromptEvaluationResponse,
  PromptEvaluationSnapshot,
  PromptEvaluationTestCase,
  PromptEvaluationType,
  PromptIterateEvaluationInput,
  PromptOnlyEvaluationInput,
  PromptOptimizerResult,
  PromptPatchOperation,
  PromptPatchOperationType,
  PromptResultEvaluationInput,
  TranslationResult,
  TranslationTaskInput,
  UpdateWorkflowTemplateInput,
  WorkflowTemplateMetadata,
  WorkflowTeamTemplateMetadata,
  WorkflowTeamTemplateModelRef,
  WorkflowTeamTemplateModelStrategy,
  WorkflowTeamTemplateRoleBinding,
  WorkflowTemplateRequiredRole,
  WorkflowTemplateScale,
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowTemplateListResult,
  WorkflowTemplateRecord,
  WorkflowsClient,
} from './infra/workflows.js';
export { createPermissionsClient } from './session/permissions.js';
export type {
  CreatePermissionRequestPayload,
  PendingPermissionRequest,
  PermissionDecision,
  PermissionReplyPayload,
  PermissionRequestBase,
  PermissionsClient,
} from './session/permissions.js';
export {
  createPendingPermissionRequestSnapshot,
  dedupePendingPermissionRequests,
  findFirstPendingPermission,
  isPendingPermissionRequest,
  toPendingPermissionRequests,
} from './session/permissions.js';
export { createQuestionsClient, normalizePendingQuestionRequest } from './session/questions.js';
export type {
  PendingQuestionItem,
  PendingQuestionOption,
  PendingQuestionRequest,
  QuestionReplyResult,
  QuestionsClient,
} from './session/questions.js';
export { createDialogueModeClient } from './session/dialogue-mode.js';
export type { ConfirmClarifySwitchResult, DialogueModeClient } from './session/dialogue-mode.js';
export { createPromptOverridesClient } from './session/prompt-overrides.js';
export type {
  DialogueModePromptView,
  PromptOverrideSnapshot,
  PromptOverridesClient,
} from './session/prompt-overrides.js';
export {
  COMPOSER_INPUT_HISTORY_MAX_ENTRIES,
  COMPOSER_INPUT_HISTORY_TEXT_MAX_LENGTH,
  createComposerInputHistoryClient,
} from './session/composer-input-history.js';
export type { ComposerInputHistoryClient } from './session/composer-input-history.js';
export { createSubCallOutputClient } from './session/sub-call-output.js';
export type {
  SubCallOutputBatchEntry,
  SubCallOutputBatchResult,
  SubCallOutputClient,
  SubCallOutputRecord,
} from './session/sub-call-output.js';
export { createComposerQueueClient } from './session/composer-queue.js';
export type {
  ComposerQueueAttachment,
  ComposerQueueBatchClaim,
  ComposerQueueClaimRejectionReason,
  ComposerQueueClaimResult,
  ComposerQueueClient,
  ComposerQueueDeliveryMode,
  ComposerQueueItem,
  EnqueueComposerQueueInput,
  EnqueueComposerQueueResult,
  UpdateComposerQueueAttachmentsInput,
} from './session/composer-queue.js';
export {
  createSessionsClient,
  createMultiAttachStream,
  isNoopRollbackReceipt,
  SESSIONS_LIST_PAGE_LIMIT,
} from './session/sessions.js';
export { getSessionWorkflowRuntime } from './session/workflow-runtime.js';
export type { SessionWorkflowRuntimeSource } from './session/workflow-runtime.js';
export type {
  DeleteSessionBlockReason,
  DeleteSessionErrorData,
  DeleteSessionResult,
  MultiAttachCallbacks,
  RollbackReceipt,
  Session,
  SessionActiveStream,
  SessionRunQueueState,
  SessionBackupRestorePreviewResult,
  SessionFileBackupTarget,
  SessionFileChangesProjection,
  SessionFileChangesQueryOptions,
  SessionFileChangesSummary,
  SessionFileDiffEntry,
  SessionFileContentRevertInput,
  SessionFileContentRevertResult,
  SessionFileReviewDecision,
  SessionFileReviewInput,
  SessionFileReviewResult,
  SessionImportInput,
  SessionImportResult,
  SessionMessageRatingRecord,
  SessionMessageRatingValue,
  SessionMessagesPage,
  SessionLoadResult,
  SessionRecoveryReadModel,
  SessionRecoveryLoadResult,
  SessionStatusReadModel,
  SessionRestoreApplyInput,
  SessionRestoreApplyResult,
  SessionSearchResult,
  SessionRestoreHashValidation,
  SessionRestorePreviewInput,
  SessionRestorePreviewResult,
  SessionRestoreWorkspaceConflict,
  SessionRestoreWorkspaceReview,
  SessionSnapshot,
  SessionSnapshotCompareOptions,
  SessionSnapshotComparisonEntry,
  SessionSnapshotComparisonResult,
  SessionSnapshotQueryOptions,
  SessionSnapshotRestorePreviewDiff,
  SessionSnapshotRestorePreviewResult,
  SessionSnapshotScopeKind,
  SharedSessionCommentRecord,
  SharedSessionCommentActionResult,
  SharedSessionDetailActionResult,
  SharedSessionDetailRecord,
  SharedSessionPermission,
  SharedSessionPresenceRecord,
  SharedSessionSummaryRecord,
  SessionTask,
  SessionTodo,
  SessionTodoLanes,
  SessionTruncateMessagesResult,
  SessionWorkspaceBinding,
  SessionWorktreeCleanupResult,
  SessionWorktreeCreateInput,
  SessionWorktreeCreateJob,
  SessionWorktreeCreateJobStatus,
  SessionWorktreeCreateJobStep,
  SessionWorktreeImportResult,
  SessionWorktreeIncludeResult,
  SessionWorktreeInspection,
  SessionWorktreeProvisionRollback,
  SessionWorktreeUncommittedCopyResult,
  SessionTurnDiffFileSummary,
  SessionTurnDiffReadModel,
  SessionTurnsPage,
  SessionTurnSummaryRecord,
  SessionListPage,
  SessionsClient,
  SessionsListOptions,
  StopChildrenResult,
  StopChildrenSkipReason,
} from './session/sessions.js';
export { acquireRefresh, withTokenRefresh } from './gateway/token-refresh.js';
export type { TokenStore } from './gateway/token-refresh.js';
export { authHeader, jsonAuthHeaders, HttpError } from './gateway/http.js';
export type { JsonErrorData } from './gateway/http.js';

// 新增的资源域客户端
export { createWorkspaceClient } from './infra/workspace.js';
export type {
  FileTreeNode,
  WorkspaceClient,
  WorkspaceFileContent,
  WorkspaceFileStat,
  WorkspaceFileWriteResult,
  WorkspaceFileReadOptions,
  WorkspaceFileWriteOptions,
  WorkspaceTreeReadOptions,
  WorkspaceFileSearch,
  WorkspaceFileSearchLoadResult,
  WorkspaceRootsLoadResult,
  WorkspaceReviewChange,
  WorkspaceReviewDiffResponse,
  WorkspaceReviewStatusLoadResult,
  WorkspaceReviewStatusResponse,
  WorkspaceRootsResponse,
  WorkspaceSearchHit,
  WorkspaceTreeLoadResult,
  WorkspaceBatchDeleteEntryResult,
  WorkspaceBatchDeleteResult,
  WorkspaceValidateResult,
  WorkspaceWorktreeEntry,
  WorkspaceWorktreeGcEntry,
  WorkspaceWorktreeGcInput,
  WorkspaceWorktreeGcResponse,
  WorkspaceWorktreeListResponse,
  WorkspaceWorktreeRemoveResult,
  SessionWorkspaceUpdateResponse,
} from './infra/workspace.js';

export { createGitClient, DEFAULT_GIT_DIFF_SCOPE } from './infra/git.js';
export type {
  GitBlameLineView,
  GitBlameResultView,
  GitBranchEntryView,
  GitBranchListView,
  GitBranchView,
  GitAbortResultView,
  GitChangeEntryView,
  GitCommitEntryView,
  GitCommitFilesView,
  GitCommitFileView,
  GitConflictFileView,
  GitConflictSideView,
  GitConflictStateView,
  GitClient,
  GitCommitResultView,
  GitConflictKindView,
  GitDiffScopeView,
  GitDiffView,
  GitDiscardResultView,
  GitDiscardUndoView,
  GitFileStatusView,
  GitHunkView,
  GitFetchResultView,
  GitIgnoreResultView,
  GitRemoteListView,
  GitRemoteView,
  GitLogPageView,
  GitOperationView,
  GitPreflightView,
  GitRepoView,
  GitStatusAvailable,
  GitStatusUnavailable,
  GitStatusView,
  GitSubmoduleStateView,
  GitSwitchResultView,
} from './infra/git.js';

export { createUsageClient } from './infra/usage.js';
export type {
  UsageBreakdownResponse,
  UsageClient,
  UsageCostBreakdownItem,
  UsageMonthlyRecord,
  UsageRecordsResponse,
} from './infra/usage.js';

export { createCronClient } from './infra/cron.js';
export type {
  CreateCronJobInput,
  CronClient,
  CronExecutionRecord,
  CronJobRecord,
  CronJobsResponse,
  CronJobStatus,
  CronScheduleKind,
} from './infra/cron.js';

export { createPluginsClient } from './infra/plugins.js';
export type {
  GatewayPluginInfo,
  GatewayPluginState,
  PluginGithubInstallResponse,
  PluginInstallResponse,
  PluginListResponse,
  PluginMarketDetail,
  PluginMarketEntry,
  PluginMarketListing,
  PluginMarketSource,
  PluginReloadResponse,
  PluginUiOverlay,
  PluginUiOverlayState,
  PluginUiOverlaysResponse,
  PluginsClient,
} from './infra/plugins.js';

export { createHooksClient } from './infra/hooks.js';
export type {
  GatewayHookSourceLayer,
  GatewayHooksDiscovery,
  GatewayHooksTrust,
  GatewayHookSpec,
  HooksClient,
  HooksClientOptions,
} from './infra/hooks.js';

export { createHealthClient, isGatewayHealthy } from './infra/health.js';
export { createMessageLimitsClient } from './infra/message-limits.js';
export { createSessionAutoDeleteClient } from './infra/session-auto-delete.js';
export { createStorageMaintenanceClient } from './infra/storage-maintenance.js';
export type {
  StorageDirectoryUsage,
  StorageMaintenanceClient,
  StorageOverview,
  StoragePruneCounts,
  StoragePrunePreview,
  StoragePruneResult,
  StorageTableUsage,
} from './infra/storage-maintenance.js';
export { createDispatchesClient } from './infra/dispatches.js';
export type { DispatchesClient } from './infra/dispatches.js';
export { createTaskPoolClient } from './infra/task-pool.js';
export type {
  ListTaskPoolOptions,
  TaskPoolClient,
  TaskPoolCountsView,
  TaskPoolItemView,
  TaskPoolKind,
  TaskPoolPageView,
  TaskPoolStatusBucket,
} from './infra/task-pool.js';
export type { MessageLimitsClient, MessageLimitsSnapshot } from './infra/message-limits.js';
export type {
  SessionAutoDeleteBounds,
  SessionAutoDeleteClient,
  SessionAutoDeleteConfigSource,
  SessionAutoDeletePreviewInput,
  SessionAutoDeleteSettings,
  SessionAutoDeleteSnapshot,
  SessionAutoDeleteSweepOutcome,
  SessionAutoDeleteSweepResult,
} from './infra/session-auto-delete.js';
export type { HealthClient } from './infra/health.js';

export { createListeningPortsClient } from './infra/ports.js';
export type {
  ListeningPortsClient,
  ListeningPortsSnapshotView,
  ListeningPortSource,
  ListeningPortTerminalRef,
  ListeningPortView,
} from './infra/ports.js';

export { createGatewayStorageClient } from './infra/system.js';
export type {
  GatewayBootstrapConfig,
  GatewayRuntimeConfig,
  GatewayStorageClient,
  GatewayStorageInfo,
  GatewayStoragePathSource,
  StorageMigrationResult,
  StorageRollbackResult,
} from './infra/system.js';

export { createDesktopAutomationClient } from './infra/desktop-automation.js';
export type {
  DesktopAutomationBrowserAvailability,
  DesktopAutomationClient,
  DesktopAutomationContentResult,
  DesktopAutomationScrollDirection,
  DesktopAutomationScreenshotResult,
  DesktopAutomationSnapshot,
  DesktopAutomationSnapshotResult,
  DesktopAutomationStatus,
  DesktopAutomationWaitInput,
} from './infra/desktop-automation.js';

export { createBrowserLiveClient } from './infra/browser-live.js';
export type {
  BrowserInstallState,
  BrowserInstallStatus,
  BrowserLiveCallbacks,
  BrowserLiveClient,
  BrowserLiveConnection,
  BrowserLiveScreenshotResult,
  BrowserLiveStatus,
} from './infra/browser-live.js';

export { createDesktopControlClient } from './infra/desktop-control.js';
export type {
  DesktopControlActionResult,
  DesktopControlCapabilities,
  DesktopControlCapability,
  DesktopControlClickAction,
  DesktopControlClickInput,
  DesktopControlClient,
  DesktopControlHotkeyInput,
  DesktopControlKeyInput,
  DesktopControlMouseButton,
  DesktopControlScreenshotInput,
  DesktopControlScrollInput,
  DesktopControlStatus,
  DesktopControlTypeInput,
  DesktopControlWaitInput,
} from './infra/desktop-control.js';

export { createBotsClient } from './infra/bots.js';
export type {
  AssignToBotInput,
  BotAuditLogView,
  BotAutonomySettingsView,
  BotDetailView,
  BotGroupMemberView,
  BotGroupMessageReplyView,
  BotGroupView,
  BotHomeItemView,
  BotHomeResponseView,
  BotHomeView,
  BotMemoryRevisionView,
  BotRequestDirection,
  BotRequestKind,
  BotRequestStatus,
  BotRequestView,
  BotStatus,
  BotTriggerType,
  BotTriggerView,
  BotView,
  BotWhoCanAskRuleView,
  BotWhoCanAskSubjectType,
  BotsClient,
  CreateBotGroupInput,
  CreateBotInput,
  CreateBotRequestInput,
  CreateBotTriggerInput,
  ListBotRequestsParams,
  SendBotGroupMessageInput,
  SendBotGroupMessageResultView,
  UpdateBotAutonomyInput,
  UpdateBotGroupInput,
  UpdateBotInput,
} from './infra/bots.js';

export { createCompareClient } from './infra/compare.js';
export type {
  CompareCandidateInput,
  CompareCandidateResultView,
  CompareClient,
  CompareLimitsView,
  CompareModelOptionView,
  CompareRunInput,
  CompareRunView,
  CompetitionCandidateStateView,
  CompetitionCandidateStatusView,
  CompetitionChooseResultView,
  CompetitionCleanupResultView,
  CompetitionDiffFileView,
  CompetitionDiffSummaryView,
  CompetitionPermissionModeView,
  CompetitionRecordView,
  CompetitionStatusView,
  StartCompetitionInput,
} from './infra/compare.js';

export { createHostsClient } from './infra/hosts.js';
export type {
  BindSessionHostInput,
  BindSessionHostResult,
  HostKind,
  HostStatus,
  HostSummary,
  HostsClient,
} from './infra/hosts.js';

export { createSshClient } from './infra/ssh.js';
export type {
  CreateSSHConnectionInput,
  SSHAuthType,
  SSHBindingEntry,
  SSHDialogEntry,
  SSHClient,
  SSHConnectionEntry,
  SSHFileEntry,
  SSHFilePreview,
  UpdateSSHConnectionInput,
  UpsertSSHDialogInput,
} from './infra/ssh.js';

export { createGitHubClient } from './infra/github.js';
export type { CreateGitHubTriggerInput, GitHubClient, GitHubTrigger } from './infra/github.js';

export { createChannelsClient } from './infra/channels.js';
export type {
  ChannelConversationCreateResponse,
  ChannelConversationSummary,
  ChannelConversationsResponse,
  ChannelDescriptorListResponse,
  ChannelDiagnostics,
  ChannelListResponse,
  ChannelMutationResponse,
  ChannelTargetsResponse,
  ChannelsClient,
} from './infra/channels.js';

export { createArtifactsClient } from './infra/artifacts.js';
export type {
  ArtifactSessionArtifactsResponse,
  ArtifactVersionsResponse,
  ArtifactsClient,
  CreateArtifactInput,
  ImageGenerationArtifactRef,
  ImageGenerationInput,
  ImageGenerationPartialImage,
  ImageGenerationResponseArtifact,
  ImageGenerationStreamError,
  ImageGenerationStreamHandlers,
  RevertArtifactInput,
  UpdateArtifactInput,
  UploadSessionArtifactInput,
} from './infra/artifacts.js';

export { createSseFrameParser } from './gateway/sse-frames.js';
export type { ParsedSseFrame, SseFrameParser } from './gateway/sse-frames.js';

export { createRandomUuid } from './utils/random-uuid.js';

export { createSessionTerminalsClient, openTerminalSocket } from './session/session-terminals.js';
export type {
  ListSessionTerminalsOptions,
  SessionTerminalView,
  SessionTerminalsClient,
  ShellProfileOption,
  TerminalSocket,
  TerminalSocketExit,
  TerminalSocketHandlers,
  TerminalSocketOutput,
  TerminalSocketSnapshot,
} from './session/session-terminals.js';

export { createTeamRuntimeClient } from './team/team-runtime.js';
export type {
  InteractionAgentRewriteRequest,
  InteractionAgentRewriteResponse,
  TeamLeaderDispatchRequest,
  TeamLeaderDispatchResponse,
  TeamLeaderDispatchedTask,
  TeamLeaderRosterMember,
  TeamRuntimeClient,
} from './team/team-runtime.js';

export { createTeamInboundClient } from './team/team-inbound.js';
export type {
  CancelSignalPayload,
  ClarificationAnswerPayload,
  EscalationRequestPayload,
  InboundMessageType,
  InboundPayloadByType,
  InboundSubmitRequest,
  InboundSubmitResponse,
  PauseSignalPayload,
  ProgressReportPayload,
  TeamInboundClient,
  UserInputPayload,
} from './team/team-inbound.js';

export {
  createTeamHandoffsClient,
  getEffectiveReviewDisposition,
  getStructuredReviewDisposition,
  inferReviewDispositionFromFailureReason,
  isHandledReviewDispositionPayload,
} from './team/team-handoffs.js';
export type {
  HandoffCancelResult,
  HandoffControlResult,
  HandoffRecord,
  HandoffPauseResult,
  HandoffReviewDisposition,
  HandoffReviewDispositionStatus,
  HandoffReviewAction,
  HandoffReviewActionResult,
  HandoffRoleLayer,
  HandoffResumeResult,
  HandoffState,
  TeamHandoffListBySessionResult,
  TeamHandoffsClient,
} from './team/team-handoffs.js';

export { createTeamWorkflowsClient } from './team/team-workflows.js';
export type {
  CreateTeamWorkflowResponse,
  TeamWorkflow,
  TeamWorkflowsListResult,
  TeamWorkflowsClient,
  TeamWorkflowWithDbId,
  UpdateTeamWorkflowResponse,
  WorkflowGate,
  WorkflowRoleLayer,
  WorkflowSource,
  WorkflowStep,
} from './team/team-workflows.js';

export { createSettingsClient } from './infra/settings.js';
export type {
  ChannelErrorAuditRecord,
  ChannelHealthRecord,
  ChannelTroubleshootingClearResult,
  ChannelTroubleshootingReport,
  SettingsCompactionPolicy,
  SettingsCompactionResponse,
  SettingsClient,
  SettingsDisplayPreferencesResponse,
  SettingsBrowserTab,
  SettingsBrowserTabsResponse,
  SettingsProvidersLoadResult,
  SettingsWorkspaceBookmark,
  SettingsWorkspaceStatePayload,
  SettingsWorkspaceStateResponse,
  SettingsWorkspaceStateWriteResponse,
} from './infra/settings.js';

export { createSkillsClient } from './infra/skills.js';
export type { SkillsClient } from './infra/skills.js';

export { createMemoriesClient } from './infra/memories.js';
export type {
  DecideProposalInput,
  DecideProposalResult,
  ListMemoriesQuery,
  ListMemoryRulesQuery,
  ListProposalsQuery,
  ListRevisionsQuery,
  MemoryRuleEntry,
  ProposeMemoryRuleInput,
  ProposeMemoryRuleResult,
  MemoriesClient,
  MemoryConfirmationKind,
  MemoryEntry,
  MemoryLifecycle,
  MemoryMaintenanceReport,
  MemoryPage,
  MemoryProposal,
  MemoryProposalAction,
  MemoryProposalCountStatus,
  MemoryProposalOrigin,
  MemoryProposalPayload,
  MemoryProposalRelation,
  MemoryProposalRelationKind,
  MemoryProposalStatus,
  MemoryRevisionOperation,
  MemoryRevisionOrigin,
  MemoryRevisionRecord,
  MemoryScope,
  MemoryScopeType,
  RollbackRevisionResult,
  UpdateMemoryInput,
} from './infra/memories.js';

export { createPromptSnippetsClient } from './infra/prompt-snippets.js';
export type {
  CreateGroupInput,
  CreateSnippetInput,
  PromptSnippet,
  PromptSnippetGroup,
  PromptSnippetVersion,
  PromptSnippetsClient,
  UpdateGroupInput,
  UpdateSnippetInput,
} from './infra/prompt-snippets.js';

export { createSnapshotTreesClient } from './session/snapshot-trees.js';
export type {
  RestoreApplyResult,
  RestorePreviewFile,
  RestorePreviewResult,
  RestoreResult,
  SnapshotTreeChainNode,
  SnapshotTreeDetail,
  SnapshotTreeEntry,
  SnapshotTreeFileEntry,
  SnapshotTreeScopeKind,
  SnapshotTreesClient,
} from './session/snapshot-trees.js';

export { createReviewCommentsClient } from './session/review-comments.js';
export type {
  CreateSessionReviewCommentInput,
  ListSessionReviewCommentsOptions,
  SessionReviewCommentAnchorStatus,
  SessionReviewCommentSide,
  SessionReviewCommentStatus,
  SessionReviewCommentView,
  SessionReviewCommentsClient,
  UpdateSessionReviewCommentInput,
} from './session/review-comments.js';
