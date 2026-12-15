/**
 * 消息正文里会漏出两类"外壳"，它们对读者没有意义，却在两条渲染路径上原样显示：
 *
 * 1. `<system-reminder>…</system-reminder>` —— 网关注入的能力块 / 提示块。
 *    它们本该只存在于发给模型的 prompt 里（持久化时标记 `synthetic: true`，
 *    由 `message-content.ts` 在抽取正文时过滤掉）。一旦某个 part 没被标记成
 *    synthetic，或者内容走了恢复/导入通道，这整块就会作为用户正文显示出来。
 *
 * 2. `<parameter name="…">…</parameter>` —— 工具参数信封。里面的**正文是用户
 *    该看的内容**，所以只剥标签、保留内容；绝不能像 reasoning 标签那样整段
 *    折叠进"思考"面板，那等于把答案藏起来。
 *
 * 助手侧走 markdown 管线（`transform-inline-reasoning-tags.ts` 复用这里的参数
 * 信封剥离），用户侧走纯文本渲染（`collapsible-user-content.tsx`），两边必须
 * 用同一份规则，否则同一段内容会出现"助手干净、用户脏"的不一致。
 */

const SYSTEM_REMINDER_BLOCK_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

/** 落单的开/闭标签（截断、嵌套异常、流式未闭合）也要清掉。 */
const SYSTEM_REMINDER_TAG_RE = /<\/?system-reminder\s*>/gi;

const PARAMETER_OPEN_TAG_RE = /<\s*parameter(?:\s+[^>]*)?>/gi;
const PARAMETER_CLOSE_TAG_RE = /<\s*\/\s*parameter\s*>/gi;

/**
 * 剥掉工具参数信封的标签，保留其中的正文。
 */
export function stripParameterEnvelopeTags(text: string): string {
  if (!text) return text;
  return text.replace(PARAMETER_OPEN_TAG_RE, '').replace(PARAMETER_CLOSE_TAG_RE, '');
}

/**
 * 删掉 `<system-reminder>` 块与残留标签。
 */
export function stripSystemReminderTags(text: string): string {
  if (!text) return text;
  return text.replace(SYSTEM_REMINDER_BLOCK_RE, '').replace(SYSTEM_REMINDER_TAG_RE, '');
}

/**
 * 消息正文的对外清洗入口：去掉纯内部状态，只留下读者该看的内容。
 *
 * 先剥 system reminder：它整块删除，避免其内部的 `<parameter>` 之类被后续
 * 规则当成正文处理后留下残渣。
 */
export function stripMessageEnvelopes(text: string): string {
  if (!text) return text;
  return stripSystemReminderTags(stripParameterEnvelopeTags(text)).trim();
}
