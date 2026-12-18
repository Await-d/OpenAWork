/**
 * 「简洁」档组头的**活动标签** —— 与参考实现（opencode compact）对齐的文案形态。
 *
 * ## 与 `summarizeExecutionSegment` 的两条刻意差异
 *
 * 1. **按「最要紧的活动」排序，而不是按出现顺序**：参考实现的组头读起来像一句话
 *    （「编辑了 2 个文件 · 1 条命令」），主活动在前。这里用
 *    `edit > run > tool > explore` 的优先级（与参考实现同一顺序）：折叠头只有一行、
 *    长了会被省略号截断，**顺序决定了用户看得到什么**——一个改了 3 个文件又跑了 20
 *    条命令的回合，把「运行了 20 次命令」排前面等于把最该知道的改动挤出去。
 * 2. **不含思考**：参考实现的组头只描述「做了什么」，思考时长出现在组内的「思考」行
 *    （`ThoughtRunRow`）。两处都写会让同一件事在折叠态与展开态各说一遍；纯思考段更是
 *    会出现「组头『思考 3.9s』+ 展开后『思考 3.9s』」的逐字重复。
 *
 * ## 词表不另立（一处例外）
 *
 * 可分组桶的文案取 `naturalLanguageGroupSummary`（与工具 pill、文字摘要共用同一份）。
 * 另写一套词表的后果是折叠头与展开后的条目各说各的——这与
 * `summarize-execution-segment.ts` 头注释里那条口径是同一条。
 *
 * 例外是 `resolveGroupKey` 认不得的那批工具（`run_code` / 后台终端族 / 管理类……）：
 * 共享词表只给得出「调用了 N 次工具」，所以按**工具名**分桶后查
 * `UNGROUPED_TOOL_LABELS`（措辞仍沿用 `naturalLanguageSummary` 的单工具词表）。
 * 词表里没有的工具回退通用文案，**不得摊英文标识符**。
 *
 * ## 只读契约
 *
 * 纯函数，只读入参、不修改任何对象；结果仅用于渲染。
 */

import { naturalLanguageGroupSummary } from '../tool-call/shared/natural-language-summary.js';
import { resolveGroupKey } from '../tool-call/shared/group-consecutive-tools.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';

/** 与 `summarizeExecutionSegment` 同值：折叠头最多列出的工具桶数量。 */
const MAX_TOOL_BUCKETS = 3;

/** 活动大类。顺序即折叠头里的呈现优先级（参考实现同序）。 */
type ActivityMode = 'edit' | 'run' | 'tool' | 'explore';

const MODE_PRIORITY: readonly ActivityMode[] = ['edit', 'run', 'tool', 'explore'];

/**
 * 桶键 → 活动大类。
 *
 * 未列出的桶一律归 `tool`（保守：宁可排在「使用了…」里，也不要把未知活动硬塞进
 * 「编辑了…」而谎报改动）。
 */
const BUCKET_MODE: Readonly<Record<string, ActivityMode>> = {
  edit: 'edit',
  multi_edit: 'edit',
  multiedit: 'edit',
  write: 'edit',
  patch: 'edit',
  bash: 'run',
  interactive_bash: 'run',
  run_bash_in_background: 'run',
  execute: 'run',
  read: 'explore',
  grep: 'explore',
  glob: 'explore',
  list: 'explore',
  web: 'explore',
  mcp: 'tool',
  skill: 'tool',
  lsp: 'tool',
  session: 'tool',
  task: 'tool',
  todo: 'tool',
  other: 'tool',
};

/**
 * 未登记桶的工具名 → 计数文案。
 *
 * 为什么需要它：`resolveGroupKey` 只认「可分组」的那批工具（read / bash / edit /
 * mcp / lsp …），其余（`run_code` / `run_bash_in_background` / 后台终端族 /
 * 管理类 / 媒体族……）全部落进同一个 `other` 桶，折叠头只能说「调用了 12 次工具」——
 * 用户看不出这一轮到底干了什么（参考实现会点名工具）。
 *
 * 这里的键是**小写工具名**，措辞与 `naturalLanguageSummary` 的单工具摘要同一套
 * 词表（「已执行了代码」→「执行了 N 次代码」）：两处各写一套词，同一个工具在折叠头
 * 与展开后就会叫两个名字。
 *
 * 没登记的工具仍回退到 `naturalLanguageGroupSummary('other', n)`（「调用了 N 次工具」）
 * ——宁可笼统，也不要在这里摊一个英文标识符（`naturalLanguageSummary` 的覆盖守卫
 * 就是防这个）。
 */
interface UngroupedToolLabel {
  mode: ActivityMode;
  label: (count: number) => string;
}

const UNGROUPED_TOOL_LABELS: Readonly<Record<string, UngroupedToolLabel>> = {
  // ── 代码执行 / 后台终端 ──
  run_code: { mode: 'run', label: (n) => `执行了 ${n} 次代码` },
  execute: { mode: 'run', label: (n) => `执行了 ${n} 次代码` },
  interactive_bash: { mode: 'run', label: (n) => `运行了 ${n} 次命令` },
  run_bash_in_background: { mode: 'run', label: (n) => `运行了 ${n} 次后台命令` },
  bash_output: { mode: 'run', label: (n) => `读取了 ${n} 次后台终端输出` },
  bash_kill: { mode: 'run', label: (n) => `终止了 ${n} 次后台终端` },
  background_output: { mode: 'run', label: (n) => `读取了 ${n} 次后台任务输出` },
  background_cancel: { mode: 'run', label: (n) => `取消了 ${n} 次后台任务` },
  read_tool_output: { mode: 'tool', label: (n) => `读取了 ${n} 次工具输出` },
  batch: { mode: 'tool', label: (n) => `并行执行了 ${n} 次工具` },
  tool_search: { mode: 'tool', label: (n) => `搜索了 ${n} 次工具` },
  tool_invoke: { mode: 'tool', label: (n) => `调用了 ${n} 次折叠工具` },
  // ── 子代理 / 提问 / 计划模式 ──
  subagent: { mode: 'tool', label: (n) => `委派了 ${n} 次子代理` },
  question: { mode: 'tool', label: (n) => `向用户提问了 ${n} 次` },
  askuserquestion: { mode: 'tool', label: (n) => `向用户提问了 ${n} 次` },
  enterplanmode: { mode: 'tool', label: (n) => `切换了 ${n} 次计划模式` },
  exitplanmode: { mode: 'tool', label: (n) => `切换了 ${n} 次计划模式` },
  // ── 桌面 / 图像 ──
  computer_use: { mode: 'tool', label: (n) => `执行了 ${n} 次电脑操作` },
  desktop_control: { mode: 'tool', label: (n) => `执行了 ${n} 次电脑操作` },
  desktop_automation: { mode: 'tool', label: (n) => `执行了 ${n} 次电脑操作` },
  look_at: { mode: 'explore', label: (n) => `查看了 ${n} 次图像` },
  // ── 代码搜索 / 补丁 / 工作区 ──
  codesearch: { mode: 'explore', label: (n) => `搜索了 ${n} 次代码` },
  patch: { mode: 'edit', label: (n) => `应用了 ${n} 次补丁` },
  workspace_review_status: { mode: 'explore', label: (n) => `查看了 ${n} 次工作区状态` },
  workspace_review_diff: { mode: 'explore', label: (n) => `查看了 ${n} 次文件差异` },
  workspace_review_revert: { mode: 'edit', label: (n) => `还原了 ${n} 次工作区变更` },
  workspace_create_directory: { mode: 'edit', label: (n) => `创建了 ${n} 个目录` },
  // ── 管理类 ──
  memory_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次记忆` },
  plugin_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次插件` },
  schedule_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次定时任务` },
  agent_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次子代理` },
  skill_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次技能` },
  team_workspace_manage: { mode: 'tool', label: (n) => `管理了 ${n} 次团队工作区` },
  mcp_manage_servers: { mode: 'tool', label: (n) => `管理了 ${n} 次 MCP 服务器` },
  models: { mode: 'tool', label: (n) => `搜索了 ${n} 次可用模型` },
  // ── 媒体 ──
  generate_image: { mode: 'tool', label: (n) => `生成了 ${n} 张图片` },
  generate_audio: { mode: 'tool', label: (n) => `生成了 ${n} 段语音` },
  convert_media: { mode: 'tool', label: (n) => `转换了 ${n} 次媒体格式` },
  extract_media_info: { mode: 'tool', label: (n) => `读取了 ${n} 次媒体信息` },
  extract_video_frame: { mode: 'tool', label: (n) => `提取了 ${n} 次视频画面` },
};

/** 未登记桶的桶键前缀（与可分组桶键区分开）。 */
const UNGROUPED_TOOL_PREFIX = 'tool:';

/**
 * 未登记工具 → 桶键（按工具名分桶：不同工具不再被并成同一个「其他」）。
 *
 * **只给词表里有的工具分桶**：词表外的工具一律回落到共享的 `other` 桶（由调用方兜底），
 * 否则两个词表外的工具会各占一个桶、都渲染成「调用了 1 次工具」，折叠头变成
 * 「调用了 1 次工具 · 调用了 1 次工具」——比合并成「调用了 2 次工具」更糟。
 */
function ungroupedToolBucket(toolName: string): string | undefined {
  const name = toolName.trim().toLowerCase();
  if (name.length === 0) return undefined;
  if (!UNGROUPED_TOOL_LABELS[name]) return undefined;
  return `${UNGROUPED_TOOL_PREFIX}${name}`;
}

/** 取未登记工具的文案表项（可分组桶键返回 `undefined`）。 */
function readUngroupedToolLabel(bucketKey: string): UngroupedToolLabel | undefined {
  if (!bucketKey.startsWith(UNGROUPED_TOOL_PREFIX)) return undefined;
  return UNGROUPED_TOOL_LABELS[bucketKey.slice(UNGROUPED_TOOL_PREFIX.length)];
}

/** 桶键 → 大类（未知桶按 `tool`）。 */
function modeOfBucket(bucketKey: string): ActivityMode {
  const ungrouped = readUngroupedToolLabel(bucketKey);
  if (ungrouped) return ungrouped.mode;
  return BUCKET_MODE[bucketKey] ?? 'tool';
}

/**
 * 组头的活动标签：`编辑了 2 个文件 · 运行了 3 次命令`。
 *
 * 只统计工具桶——**思考不计入**（见文件头第 2 条）。段内一个工具都没有时回退到
 * 「N 条记录」/「执行过程」，与 `summarizeExecutionSegment` 同一套兜底：折叠头
 * 不允许渲染成空行（空行会被当成「点了没反应」）。
 */
export function summarizeActivityLabel(items: readonly ExecutionProcessItem[]): string {
  // 保序计数：同一桶的第一次出现决定它在同优先级内的先后。
  const buckets = new Map<string, number>();

  for (const item of items) {
    if (item.type === 'tool-single') {
      // 未登记工具按**工具名**分桶（而不是全部并进 `other`）：`run_code` 的 12 次
      // 与 `memory_manage` 的 1 次是两件事，并桶后只能说「调用了 13 次工具」。
      const key =
        resolveGroupKey(item.part.toolName, item.part.kind) ??
        ungroupedToolBucket(item.part.toolName) ??
        'other';
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
      continue;
    }
    if (item.type === 'tool-group') {
      buckets.set(item.groupKey, (buckets.get(item.groupKey) ?? 0) + item.calls.length);
    }
  }

  if (buckets.size === 0) {
    const eventCount = items.filter((item) => item.type === 'event').length;
    return eventCount > 0 ? `${eventCount} 条记录` : '执行过程';
  }

  const ranked = [...buckets.entries()]
    .map(([key, count], index) => ({ key, count, index, mode: modeOfBucket(key) }))
    .sort((a, b) => {
      const byMode = MODE_PRIORITY.indexOf(a.mode) - MODE_PRIORITY.indexOf(b.mode);
      return byMode !== 0 ? byMode : a.index - b.index;
    });

  const parts = ranked.slice(0, MAX_TOOL_BUCKETS).map(({ key, count }) => {
    // 未登记工具按名字点名（「执行了 12 次代码」），其余走共享词表。
    const ungrouped = readUngroupedToolLabel(key);
    if (ungrouped) return ungrouped.label(count);
    return naturalLanguageGroupSummary(key, count);
  });
  if (ranked.length > MAX_TOOL_BUCKETS) {
    parts.push(`等 ${ranked.length - MAX_TOOL_BUCKETS} 类操作`);
  }

  return parts.join(' · ');
}

/** 活动标签的一段：「动词」+「内容」（参考实现的 verb / detail 两段结构）。 */
export interface ActivityLabelPart {
  /** 语法骨架：「编辑了」「读取了」「运行了」……（渲染为 muted）。 */
  verb: string;
  /** 真正要扫的信息：「2 个文件」「3 次命令」……（渲染为 base 文本色）。 */
  detail: string;
}

/**
 * 把 `summarizeActivityLabel` 的整串标签切成「动词 / 内容」两段。
 *
 * 参考实现里组头是 `verb`（muted）+ `detail`（base）两个节点，整行染成 muted 时
 * 语法骨架与真正的信息权重相同，扫读必须逐字读完。切分按 `· ` 分段、每段取第一个
 * 「…了」作为动词——与 `naturalLanguageGroupSummary` 的句式一一对应（它产出的每段
 * 都是「动词短语 + 数量」）。
 *
 * 认不出句式的段（如 `2 条记录`、`执行过程` 兜底文案）原样作为 `detail`，
 * `verb` 为空字符串：宁可少一层配色，也不要猜一个不存在的动词。
 */
export function splitActivityLabelParts(label: string): ActivityLabelPart[] {
  if (label.length === 0) return [];

  return label
    .split(' · ')
    .map((segment) => {
      const text = segment.trim();
      if (text.length === 0) return [];
      // `…了` 后面可能紧跟一个空格（「读取了 3 个文件」）也可能没有（「执行了 3 次技能」）
      const matched = /^(\S+?了)\s*(.*)$/.exec(text);
      if (!matched) return [{ verb: '', detail: text }];
      return [{ verb: matched[1] ?? '', detail: (matched[2] ?? '').trim() }];
    })
    .flat();
}
