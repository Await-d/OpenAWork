import { useRef } from 'react';
import type React from 'react';
import type { PromptOptimizerResult } from '@openAwork/web-client';
import { useHorizontalOverflow } from '../../../hooks/use-horizontal-overflow.js';
import type { ReasoningEffort } from '../../conversation-runtime/messages/support.js';
import type { SavedChatImageDefaults } from '../../../utils/chat/chat-session-defaults.js';
import type { ComposerOptimizeError } from './composer-optimize-error.js';
import { PromptSnippetsTrigger } from '../prompt-snippets/PromptSnippetsTrigger.js';
import { ComposerAgentChip, type ComposerAgentChipDescriptor } from './ComposerAgentChip.js';
import { ChatComposerFeatureToggles } from './ChatComposerFeatureToggles.js';
import { ChatComposerModelControls } from './ChatComposerModelControls.js';
import {
  ChatComposerPrimaryActions,
  type ComposerBusyState,
  type ComposerStopCapability,
} from './ChatComposerPrimaryActions.js';

export interface ChatComposerToolbarProps {
  readonly activeProviderId: string;
  readonly activeProviderName?: string;
  readonly activeProviderType?: string;
  readonly activeModelTooltip?: string;
  /** 当前模型显示名，用于模型按钮上的可读标签。 */
  readonly activeModelLabel?: string;
  /** 代理切换入口；仅当存在多个可选代理时由上层提供。 */
  readonly agentChip?: ComposerAgentChipDescriptor;
  readonly activeModelSupportsThinking: boolean;
  readonly thinkingEnabled: boolean;
  readonly reasoningEffort?: ReasoningEffort;
  readonly modelPickerRef: React.RefObject<HTMLButtonElement | null>;
  readonly modelSettingsRef: React.RefObject<HTMLButtonElement | null>;
  readonly showModelPicker: boolean;
  readonly showModelSettings: boolean;
  readonly showModelPickerButton: boolean;
  readonly showModelSettingsButton: boolean;
  readonly showWebSearchButton: boolean;
  readonly showImageGenerationButton: boolean;
  readonly showVoiceButton: boolean;
  readonly showAttachmentButton: boolean;
  /** 工具条左侧的「审批方式」档位选择器插槽；未提供时整个入口不渲染。 */
  readonly permissionModeControl?: React.ReactNode;
  readonly streaming: boolean;
  readonly imageGenerationBusy: boolean;
  readonly canSubmit: boolean;
  readonly webSearchEnabled: boolean;
  readonly showVoice: boolean;
  readonly imageGenerationMode: boolean;
  readonly hasConfiguredImageModel: boolean;
  readonly imageGenerationDefaults: SavedChatImageDefaults;
  readonly imageModelLabel: string;
  readonly imagePluginEnabled: boolean;
  readonly input: string;
  readonly stoppingStream: boolean;
  /** 已提交、尚未进入流式的窗口期（会话创建 / 附件上传中）。 */
  readonly submitPending: boolean;
  readonly sessionBusyState: ComposerBusyState;
  readonly effectiveStopCapability: ComposerStopCapability;
  readonly showStopAction: boolean;
  readonly showQueueAction: boolean;
  readonly queuedMessageCount: number;
  readonly characterCountControl?: React.ReactNode;
  readonly optimizeError: ComposerOptimizeError | null;
  readonly optimizeLoading: boolean;
  readonly optimizeResult: PromptOptimizerResult | null;
  readonly gatewayUrl?: string;
  readonly snippetsToken?: string | null;
  readonly onInsertAtCursor?: (text: string) => void;
  readonly onRunOptimizePrompt?: () => void;
  readonly onClearOptimizeResult: () => void;
  readonly onClearOptimizeError: () => void;
  readonly onQueueMessage?: () => void | Promise<void>;
  readonly onSend: () => void | Promise<void>;
  readonly onStop: () => void | Promise<void>;
  readonly onToggleModelPicker: () => void;
  readonly onToggleModelSettings: () => void;
  readonly onToggleWebSearch: () => void;
  readonly onToggleVoice: () => void;
  readonly onRequestFiles: () => void;
  readonly onToggleImageGenerationMode: () => void;
  readonly onUpdateImageGenerationDefaults: (updates: Partial<SavedChatImageDefaults>) => void;
}

export function ChatComposerToolbar(props: ChatComposerToolbarProps) {
  /**
   * 左侧功能组在「平板 / 矮视口」档是**单行横向滚动**（见 ChatComposer.css 的
   * min-width:768 + max-height:1100 档）。基类本来就把滚动条藏掉了
   * （`scrollbar-width: none`），溢出时按钮会静默消失在右边缘——现场反馈就是
   * 「输入框里有的功能按钮看不见了」。这里只负责给出「已经溢出」这个判据，
   * 由样式挂右侧渐隐，让用户知道还能往右拖。
   *
   * 重测依据（revision）取左侧组的可见条目数：显示偏好一改，条目数变化，
   * 而容器宽度不变，ResizeObserver 收不到通知。
   */
  const toolbarLeftRef = useRef<HTMLDivElement>(null);
  const toolbarLeftItemCount =
    1 +
    (props.showWebSearchButton ? 1 : 0) +
    (props.showImageGenerationButton ? 1 : 0) +
    (props.showVoiceButton ? 1 : 0) +
    (props.showAttachmentButton ? 1 : 0) +
    (props.gatewayUrl && props.onInsertAtCursor ? 1 : 0);
  const toolbarLeftOverflowing = useHorizontalOverflow(toolbarLeftRef, toolbarLeftItemCount);
  // 执行配置组（代理 + 模型 / 思考等级）：两者都没有时整组不渲染，
  // 避免在工具条里留一个空的 flex 项多占一个 gap。
  const showOptionsGroup =
    Boolean(props.agentChip) || props.showModelPickerButton || props.showModelSettingsButton;

  return (
    <div className="composer-toolbar">
      <div
        className="composer-toolbar-left"
        ref={toolbarLeftRef}
        data-overflowing={toolbarLeftOverflowing ? 'true' : 'false'}
      >
        {props.permissionModeControl}
        <ChatComposerFeatureToggles
          showWebSearchButton={props.showWebSearchButton}
          showImageGenerationButton={props.showImageGenerationButton}
          showVoiceButton={props.showVoiceButton}
          showAttachmentButton={props.showAttachmentButton}
          streaming={props.streaming}
          imageGenerationBusy={props.imageGenerationBusy}
          webSearchEnabled={props.webSearchEnabled}
          showVoice={props.showVoice}
          imageGenerationMode={props.imageGenerationMode}
          hasConfiguredImageModel={props.hasConfiguredImageModel}
          imageGenerationDefaults={props.imageGenerationDefaults}
          imageModelLabel={props.imageModelLabel}
          imagePluginEnabled={props.imagePluginEnabled}
          onToggleWebSearch={props.onToggleWebSearch}
          onToggleVoice={props.onToggleVoice}
          onRequestFiles={props.onRequestFiles}
          onToggleImageGenerationMode={props.onToggleImageGenerationMode}
          onUpdateImageGenerationDefaults={props.onUpdateImageGenerationDefaults}
        />
        {props.gatewayUrl && props.onInsertAtCursor && (
          <PromptSnippetsTrigger
            gatewayUrl={props.gatewayUrl}
            token={props.snippetsToken ?? null}
            disabled={props.streaming || props.imageGenerationBusy}
            onInject={props.onInsertAtCursor}
          />
        )}
      </div>
      {/* 当前执行配置（代理 + 模型 / 思考等级）独立成组：宽屏与主操作成组排在
          右端，窄屏下由 520 断点把它与主操作分列第二行两端，避免模型设置按钮
          与发送 / 停止按钮紧贴（见 ChatComposer.css 的 520 断点）。 */}
      {showOptionsGroup && (
        <div className="composer-toolbar-options">
          {props.agentChip && (
            <ComposerAgentChip
              label={props.agentChip.label}
              overridden={props.agentChip.overridden}
              onCycle={props.agentChip.onCycle}
            />
          )}
          <ChatComposerModelControls
            activeProviderId={props.activeProviderId}
            activeProviderName={props.activeProviderName}
            activeProviderType={props.activeProviderType}
            activeModelTooltip={props.activeModelTooltip}
            activeModelLabel={props.activeModelLabel}
            activeModelSupportsThinking={props.activeModelSupportsThinking}
            thinkingEnabled={props.thinkingEnabled}
            reasoningEffort={props.reasoningEffort}
            modelPickerRef={props.modelPickerRef}
            modelSettingsRef={props.modelSettingsRef}
            showModelPicker={props.showModelPicker}
            showModelSettings={props.showModelSettings}
            showModelPickerButton={props.showModelPickerButton}
            showModelSettingsButton={props.showModelSettingsButton}
            onToggleModelPicker={props.onToggleModelPicker}
            onToggleModelSettings={props.onToggleModelSettings}
          />
        </div>
      )}
      <div className="composer-toolbar-right">
        {props.characterCountControl}
        <ChatComposerPrimaryActions
          input={props.input}
          streaming={props.streaming}
          imageGenerationMode={props.imageGenerationMode}
          imageGenerationBusy={props.imageGenerationBusy}
          canSubmit={props.canSubmit}
          stoppingStream={props.stoppingStream}
          submitPending={props.submitPending}
          sessionBusyState={props.sessionBusyState}
          effectiveStopCapability={props.effectiveStopCapability}
          showStopAction={props.showStopAction}
          showQueueAction={props.showQueueAction}
          queuedMessageCount={props.queuedMessageCount}
          optimizeError={props.optimizeError}
          optimizeLoading={props.optimizeLoading}
          optimizeResult={props.optimizeResult}
          onRunOptimizePrompt={props.onRunOptimizePrompt}
          onClearOptimizeResult={props.onClearOptimizeResult}
          onClearOptimizeError={props.onClearOptimizeError}
          onQueueMessage={props.onQueueMessage}
          onSend={props.onSend}
          onStop={props.onStop}
        />
      </div>
    </div>
  );
}
