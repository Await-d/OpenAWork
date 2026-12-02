export function buildLocalReasoningBlockKey(content: string, index: number): string {
  const stableSeed =
    content
      .replace(/\r\n?/gu, '\n')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? 'reasoning';

  return `${stableSeed.slice(0, 48)}-${index}`;
}

/**
 * 行首 markdown 标记：标题 `###`、无序列表 `- `、有序列表 `1. `、引用 `> `、代码围栏 ```。
 * 预览是**一行纯文本**，把这些符号原样露出来只是噪声（`- 先读入口` 读起来像减号）。
 */
const MARKDOWN_LINE_PREFIX = /^(?:`{3,}\S*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/u;

/**
 * 折叠占位行（`HiddenReasoningNotice`）右侧那句「最新一句」预览。
 *
 * 取**最后一个非空行**而不是首行：流式期间它始终跟着最新思考走，与思考块折叠态的
 * 贴底窗口（`reasoning-window.ts` 的 `column-reverse`）同一取向——收起时看到的
 * 也是「想到哪儿了」。行内空白折成单空格，超长部分交给 CSS 省略号截断（文本本身
 * 不裁切，因此 `title` 悬停能看到完整一句）。
 */
export function resolveReasoningPreviewLine(content: string): string {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const collapsed = (lines[index] ?? '').replace(/\s+/gu, ' ').trim();
    if (collapsed.length === 0) {
      continue;
    }
    const stripped = collapsed.replace(MARKDOWN_LINE_PREFIX, '').trim();
    return stripped.length > 0 ? stripped : collapsed;
  }
  return '';
}

export function getLocalReasoningLabel(options: {
  index: number;
  streaming: boolean;
  total: number;
}): string {
  const base = 'Thinking:';
  return options.total > 1 ? `${base} ${options.index + 1}` : base;
}

/**
 * 思考耗时的紧凑文案（`12ms` / `3.4s` / `1m 20s`）。
 *
 * 无效值（未提供 / 负数 / NaN）返回 `null`，由调用方决定兜底文案：
 * 思考块尾部徽标用「思考完成」，执行过程摘要只用「思考」二字。
 * 两个调用方共用这一份格式化，不要各自手抄一遍秒/分换算。
 */
export function formatReasoningDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    const formatted = seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2);
    return `${formatted}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds - minutes * 60);
  return `${minutes}m ${remainingSeconds}s`;
}

export function shouldStreamLocalReasoningBlock(options: {
  ended?: boolean;
  hasActiveToolCall: boolean;
  hasAssistantText: boolean;
  index: number;
  streaming: boolean;
  total: number;
}): boolean {
  if (!options.streaming || options.total <= 0) {
    return false;
  }

  if (options.ended) {
    return false;
  }

  if (options.hasAssistantText || options.hasActiveToolCall) {
    return false;
  }

  return options.index === options.total - 1;
}
