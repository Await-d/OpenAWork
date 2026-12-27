export * from './shared-ui-brand.js';
export * from './shared-ui-dialogs.js';
export * from './shared-ui-inline.js';
export * from './shared-ui-mcp.js';
export * from './shared-ui-skills.js';
export * from './shared-ui-provider.js';
export * from './shared-ui-file-icons.js';

// 设计 token 是一组纯常量（无副作用、无依赖），没有值得替身的行为，
// 直接转发真实实现，避免 mock 与 packages/shared-ui/src/tokens.ts 逐渐漂移。
export { tokens } from '../../../../../packages/shared-ui/src/tokens.js';
export type { Tokens } from '../../../../../packages/shared-ui/src/tokens.js';

// ImagePreview 同为纯展示组件（仅依赖 react + tokens），转发真实实现才能让
// composer 附件预览的接线测试覆盖真实交互契约（点击 / 键盘 / aria-label）。
export { ImagePreview } from '../../../../../packages/shared-ui/src/chat/ImagePreview.js';
export type { ImagePreviewProps } from '../../../../../packages/shared-ui/src/chat/ImagePreview.js';

// VideoPlayer / AudioPlayer 是媒体渲染的真实交互组件（原生 <video>/<audio> + 自绘控件 +
// 可访问进度条），没有值得替身的行为：转发真实实现，媒体卡片的接线测试才能覆盖真实的
// seek / 键盘 / aria 契约。二者静态依赖只有 react —— hls.js 是 VideoPlayer 内部的动态
// import（非 HLS 分支不会加载），转发不会把重依赖拖进测试环境。
export { VideoPlayer } from '../../../../../packages/shared-ui/src/chat/VideoPlayer.js';
export type { VideoPlayerProps } from '../../../../../packages/shared-ui/src/chat/VideoPlayer.js';
export { AudioPlayer } from '../../../../../packages/shared-ui/src/chat/AudioPlayer.js';
export type { AudioPlayerProps } from '../../../../../packages/shared-ui/src/chat/AudioPlayer.js';

// SubagentNoticeRow 同为纯展示组件（仅依赖 react + shared 类型 + tokens），
// 转发真实实现才能让「通知按时间位置渲染」的接线测试覆盖真实行渲染。
export { SubagentNoticeRow } from '../../../../../packages/shared-ui/src/chat/SubagentNoticeRow.js';
export type { SubagentNoticeRowProps } from '../../../../../packages/shared-ui/src/chat/SubagentNoticeRow.js';

// 子代理工具名判定与子会话 id 提取是纯函数（无副作用、无依赖），转发真实实现，
// 保证消息流子代理卡片的可点击性 / 预览跳转接线测试覆盖真实判定口径。
export {
  extractSubagentSessionIdFromText,
  isSubagentToolName,
  resolveSubagentSessionIdFromToolOutput,
  SUBAGENT_TOOL_NAMES,
} from '../../../../../packages/shared-ui/src/tools/subagent-tool-names.js';
export type { SubagentToolName } from '../../../../../packages/shared-ui/src/tools/subagent-tool-names.js';

// diff / 文件预览共用的高亮工具是纯函数（无副作用）：转发真实实现，
// `FileContentPreview` 会直接调用它们（组件本身仍由 shared-ui-inline mock 替身）。
export {
  detectLanguage,
  highlightCodeLines,
  parseSnapshotDiffRows,
  summarizeSnapshotDiff,
  summarizeUnifiedDiff,
  toUnifiedDisplayRows,
} from '../../../../../packages/shared-ui/src/tools/UnifiedCodeDiff.js';

// 工具视觉状态判定是纯函数（只依赖入参），ToolGlyph 是纯内联 SVG：一并转发真实
// 实现，避免未手写 mock 的测试文件在 import 时拿到 undefined（渲染期直接崩掉）。
export {
  resolveToolStatusMeta,
  resolveToolVisualStatus,
  ToolGlyph,
} from '../../../../../packages/shared-ui/src/tools/tool-visual-meta.js';

// 交互类工具（提问 / 计划确认 / 工具审批）「等待用户响应」流程提示的识别是纯函数
// （只依赖入参文案）：转发真实实现，避免工具状态与失败卡接管判定在测试里与真实口径漂移。
export { isPendingInteractionNoticeOutput } from '../../../../../packages/shared-ui/src/tools/pending-interaction-notice.js';
export type { DiffToken } from '../../../../../packages/shared-ui/src/tools/UnifiedCodeDiff.js';

// 思考档位权重与排序是纯常量 / 纯函数(无副作用):转发真实实现,
// 避免模型设置弹层的档位顺序在测试里与真实实现漂移。
export {
  REASONING_EFFORT_RANK,
  sortSupportedReasoningEfforts,
} from '../../../../../packages/shared-ui/src/models/model-reasoning-support.js';

// 模型选择器的过滤 / 分组 / 排序是纯函数（只依赖 fuzzysort，无副作用）：转发真实实现，
// 让模型弹层的接线测试覆盖真实的过滤与排序口径，而不是替身行为。
export {
  buildFilteredModelGroups,
  compareModelsByName,
} from '../../../../../packages/shared-ui/src/models/model-picker-search.js';
export type {
  ModelPickerGroup,
  ModelPickerModel,
  ModelPickerProvider,
  SearchableModelOption,
} from '../../../../../packages/shared-ui/src/models/model-picker-search.js';

// 动态导入失败判定是纯函数（无副作用、无依赖）：转发真实实现，
// 保证路由懒加载自愈与错误边界使用同一套判定口径。
export { isDynamicImportFailure } from '../../../../../packages/shared-ui/src/feedback/dynamic-import-failure.js';

// 使用真实归一化，避免空替身掩盖 diff 与兜底预览的优先级冲突。
export { resolveToolCallCardDisplayData } from '../../../../../packages/shared-ui/src/tools/ToolCallCard.js';
export {
  parseFileChangeResult,
  isIncompleteFileSnapshot,
  readFileSnapshot,
} from '../../../../../packages/shared-ui/src/tools/file-change-result.js';
export { parseJsonObjectTolerant } from '../../../../../packages/shared-ui/src/tools/truncated-json.js';

// IME 组合态判定是纯函数（只依赖入参，无副作用）：转发真实实现，
// 避免 composer 的键盘接线测试与真实判定口径（keyCode 229 / isComposing）漂移。
export { isImeComposingKeyboardEvent } from '../../../../../packages/shared-ui/src/utils/ime-composition.js';

// 剪贴板封装是纯函数（只依赖 DOM API，无副作用）：转发真实实现，让
// 「非安全上下文没有 navigator.clipboard」时的 execCommand 回退分支能被真实覆盖。
export { copyTextToClipboard } from '../../../../../packages/shared-ui/src/utils/copy-text-to-clipboard.js';

// 平台类型集合是纯数据派生（catalog → 类型数组），转发真实实现让
// 「新增平台自动包含」这条口径在测试里同样成立，避免替身漏掉新平台。
export { getProviderUiList } from '../../../../../packages/shared-ui/src/models/provider-catalog-ui.js';

// 弹窗外壳是「内容再长也关得掉」的唯一实现（只依赖 react + react-dom），
// **必须转发真实实现**：替身会给不出 `max-height` / 滚动区 / Esc 与遮罩关闭，
// 于是「长内容撑破弹窗」这类回归在 web 侧完全测不出来。
export {
  ModalShell,
  ModalHeader,
  ModalBody,
  ModalFooter,
  MODAL_SHELL_PADDING_PX,
  MODAL_SHELL_COMPACT_PADDING_PX,
} from '../../../../../packages/shared-ui/src/feedback/modal-shell.js';
export type {
  ModalShellProps,
  ModalSectionProps,
} from '../../../../../packages/shared-ui/src/feedback/modal-shell.js';

// 弹窗焦点管理 hook 同样转发真实实现：自建 dialog 的初始焦点 / Tab 陷阱 / 关闭归还
// 依赖它，替身会让这些行为在 web 侧测试里静默消失。
export { useModalFocusManagement } from '../../../../../packages/shared-ui/src/feedback/modal-focus.js';
