import type { UnifiedComposerFeatures } from './UnifiedComposer.js';

/** 宿主可开关的 composer 扩展能力（chat / team 共用契约）。 */
export interface ConversationComposerExtras {
  imageGeneration?: boolean;
  skillRecommendation?: boolean;
  multiSelect?: boolean;
  bookmarks?: boolean;
  promptTemplate?: boolean;
  commandPalette?: boolean;
  dialogueModeToggle?: boolean;
  permissionMode?: boolean;
  agentSwitch?: boolean;
  voice?: boolean;
}

export interface ComposerFeatureOptions {
  /** Web 搜索插件可用时由宿主传入 true；缺省关闭。 */
  webSearchAvailable?: boolean;
  /** 队列面板是否暴露「立刻发送」；要求宿主能处理运行中注入的 user 消息。 */
  queuedMessageSteering?: boolean;
  /** 是否允许通过 extras.permissionMode 开启审批方式档位选择器；缺省允许。 */
  permissionModeAvailable?: boolean;
}

/**
 * 由 extras + 宿主能力派生 `UnifiedComposerFeatures`。
 *
 * chat / team 共用这一份推导，避免两端各自维护一份 feature 列表后漂移
 * （历史教训：team 副本把 webSearch / permissionMode / queuedMessageSteering
 * 写死，chat 后续新增能力时 team 不会自动跟上）。
 */
export function buildComposerFeatures(
  extras: ConversationComposerExtras | undefined,
  options: ComposerFeatureOptions = {},
): UnifiedComposerFeatures {
  const ex = extras ?? {};
  return {
    attachments: true, // 附件是基础能力，不通过 extras 控制
    voice: ex.voice ?? false,
    modelPicker: true,
    modelSettings: true,
    webSearch: options.webSearchAvailable ?? false,
    permissionMode: (options.permissionModeAvailable ?? true) && (ex.permissionMode ?? false),
    imageGen: ex.imageGeneration ?? false,
    promptOptimize: true,
    slashCommands: true,
    mentions: true,
    agentSwitch: ex.agentSwitch ?? false,
    queuedMessages: true,
    queuedMessageSteering: options.queuedMessageSteering ?? false,
  };
}
