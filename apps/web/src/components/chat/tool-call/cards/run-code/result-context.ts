/**
 * 结论区的「这次执行」说明与键名人话副标。
 *
 * ## 为什么需要它
 *
 * 结论区现在直接铺一份 JSON：`{ count: 19, sample: [...] }`。用户看到的是「19」，
 * 但不知道 19 **是什么的单位**、这次到底**在做什么**。PTC 的一轮执行可能跑十几次
 * 子调用，结论只是最后 `return` 的那个对象——脱离了上下文，它就是一串没有主语的
 * 数字。
 *
 * ## 为什么是「结构化事实」而不是自然语言
 *
 * demo 里那句「glob 扫 apps/web/src 下全部 .ts / .tsx，统计文件数与类型分布」是人
 * 写的。程序**生成不出**这种句子：它需要理解代码意图，而这里只有工具名、参数摘要和
 * 结论字段名。硬凑自然语言的结果是**猜**，猜错比不显示更糟——用户会据此认为脚本干的
 * 是另一件事。
 *
 * 所以这里只陈述能证明的事实：**跑了哪个工具、带什么参数、结论有哪些字段**。
 * 不写「统计」「汇总」「检查」这类动词，那是模型总结正文该干的事。
 *
 * ## 副标只覆盖顶层键
 *
 * 深层键名往往是数据字段（`files[0].path`），给每个都加中文副标会让树变成双语对照表，
 * 反而更难扫。顶层键回答的是「这次返回了什么结构」，那才是缺上下文的地方。
 */

import { summarizeCallPreview } from './preview-summary.js';

/** 一次子调用里描述目标所需的最小信息。 */
export interface RunCodeContextCall {
  tool: string;
  preview: string;
}

/** 参数摘要的最大展示长度。超出的部分截断——上下文行是一句话，不是参数清单。 */
const CONTEXT_PREVIEW_MAX_CHARS = 48;

/** 结论字段最多列几个。再多就不是「结构说明」而是「字段清单」了。 */
const CONTEXT_RESULT_KEYS_MAX = 6;

/**
 * 常见结论键的中文副标。
 *
 * 只收**高频且无歧义**的键。刻意不收 `data` / `value` / `result` 这类泛称——它们在
 * 不同脚本里含义完全不同，标成「数据」等于没标。
 */
const RESULT_KEY_LABELS: Record<string, string> = {
  // 计数与集合
  count: '数量',
  total: '总数',
  length: '长度',
  items: '条目',
  list: '列表',
  files: '文件',
  paths: '路径',
  rows: '行',
  // 结果与错误
  ok: '成功',
  success: '成功',
  errors: '错误',
  failures: '失败',
  message: '消息',
  summary: '摘要',
  sample: '样例',
  samples: '样例',
  preview: '预览',
  // 分组
  byKind: '按类型',
  byType: '按类型',
  byStatus: '按状态',
  byTool: '按工具',
  // 位置
  path: '路径',
  root: '根目录',
  cwd: '工作目录',
  scannedRoot: '扫描根',
  name: '名称',
  // 状态与规模
  status: '状态',
  size: '大小',
  durationMs: '耗时',
  elapsedMs: '耗时',
  truncated: '已截断',
  omitted: '已省略',
  skipped: '已跳过',
  additions: '新增行',
  deletions: '删除行',
};

/**
 * 键名 → 中文副标。未收录返回 `undefined`（调用方据此不渲染副标）。
 *
 * 大小写不敏感：脚本里的键名常写成 `Count` / `Total`，那是同一个东西。
 *
 * **必须走 `Object.hasOwn`**：直接下标访问会拿到原型链上的成员——
 * `RESULT_KEY_LABELS['toString']` 返回的是一个**函数**（不是 undefined），
 * 于是「未收录」被误判成「有副标」，React 会把函数当子节点渲染并报
 * `Functions are not valid as a React child`。而 `toString` / `constructor` /
 * `valueOf` 都是模型完全可能 `return` 的键名（例如统计对象的 toString 覆盖）。
 */
export function describeResultKey(key: string): string | undefined {
  if (Object.hasOwn(RESULT_KEY_LABELS, key)) return RESULT_KEY_LABELS[key];
  const lower = key.toLowerCase();
  return Object.hasOwn(RESULT_KEY_LABELS, lower) ? RESULT_KEY_LABELS[lower] : undefined;
}

/**
 * 首个子调用的目标描述：`glob **\/*.ts`。没有参数摘要时只写工具名。
 *
 * 摘要必须先**压成一行**再截断：网关的 `summarizeCallPreview` 会原样保留换行
 * （多行路径列表、多行命令），不压就会让上下文行折成两行、把卡片撑高——而它只是
 * 一句注解。同理也不能先截断再压：那样换行会被算进长度预算，白占几个字符。
 */
function formatCallTarget(call: RunCodeContextCall): string {
  // \`preview\` 是网关的 **JSON.stringify 前 300 字符**，不是给人读的摘要：\`edit\` 的
  // \`before\`（整份原文件）排第一个键，直接截它只会得到「改动前那段文件的开头」——
  // 完全不是「这次执行的目标」。\`summarizeCallPreview\` 已经解决了这件事（优先取
  // \`path\` / \`filePath\`，无路径时列键名），复用它的 \`inline\`。
  const summary = summarizeCallPreview(call.preview).inline;
  // 摘要仍可能带换行（多行路径列表），压成一行才能当注解用。
  const preview = summary.replace(/\s+/g, ' ').trim();
  if (preview.length === 0) return call.tool;
  const clipped =
    preview.length > CONTEXT_PREVIEW_MAX_CHARS
      ? `${preview.slice(0, CONTEXT_PREVIEW_MAX_CHARS)}…`
      : preview;
  return `${call.tool} ${clipped}`;
}

/**
 * 生成结论区的上下文说明。
 *
 * 返回空串表示**无从说明**，调用方不渲染这一行：
 * - 没有任何子调用（纯计算脚本，`return 1 + 1` 这种）——它本来就没有「执行了什么」；
 * - 也没有结论字段可列（结论不是对象）。
 *
 * 宁可少一行，也不要写「执行了 0 次子调用」这种把「没有」说成「有」的句子。
 *
 * **不报次数**：卡片头部的 `headerMeta` 已经写了「N 个子调用」，这里再写一遍就是
 * 同一张卡里两处相同数字。两处各司其职——头部回答「跑了多少次」，这里回答
 * 「跑的是什么、结论有哪些字段」。
 */
export function buildResultContext(input: {
  calls: readonly RunCodeContextCall[];
  resultKeys: readonly string[];
}): string {
  const first = input.calls[0];
  if (!first) return '';

  const parts: string[] = [formatCallTarget(first)];

  const keys = input.resultKeys.slice(0, CONTEXT_RESULT_KEYS_MAX);
  if (keys.length > 0) {
    const more = input.resultKeys.length > CONTEXT_RESULT_KEYS_MAX ? ' 等' : '';
    parts.push(`结论字段 ${keys.join(' / ')}${more}`);
  }

  return parts.join(' · ');
}
