/**
 * 子调用 preview 的可读化 —— **实现在 `@openAwork/shared`**。
 *
 * 判据必须与移动端逐字一致（`apps/mobile/src/chat/run-code-display.ts` 消费同一个
 * 函数）：两端展示的是同一份网关数据，各写一份必然漂移。这里只做转发，让 web 侧
 * 的引用路径保持稳定。
 */
export {
  decodeEscapedText,
  summarizeCallPreview,
  type CallPreviewKind,
  type CallPreviewSummary,
} from '@openAwork/shared';
