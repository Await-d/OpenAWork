import { resolveToolStatusMeta, type resolveToolVisualStatus } from '@openAwork/shared-ui';
import {
  naturalLanguageSummary,
  type NaturalLanguageSummaryOptions,
} from './natural-language-summary.js';

type VisualStatus = ReturnType<typeof resolveToolVisualStatus>;

/**
 * 工具名 → 展示名。
 *
 * 默认**原样返回**：`read` / `bash` / `grep` 这类短名用户已经认得，且与文档 / 提示词
 * 一致，翻译反而增加对不上的成本。
 *
 * 只映射「原名是英文驼峰或内部名、直接摊出来对中文用户毫无意义」的那几个：
 * 提问工具（Claude Code 呈报名 `AskUserQuestion` / 网关内部名 `question`，原本在消息流里
 * 显示成一行 `AskUserQuestion`，与摘要「已向用户提问（2 题）」并列时格外扎眼），
 * 以及 `run_code`——产品口径统一称「PTC 模式」，与它的工具卡标题保持一致。
 */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  question: '提问',
  askuserquestion: '提问',
  run_code: 'PTC 模式',
  // 审批请求的 `tool_name` 落库的是**权限类别**，不是工具名
  // （`createPendingPermissionRequest(sessionId, category, …)`：同类别工具共享授权）。
  // 类别 id 与工具名不总一致 —— `code_exec` ← `run_code`、`task_run` ← `subagent`，
  // 不映射就会在审批弹窗标题上摊一个英文技术 id（现场：PTC 审批弹窗标题写着
  // `code_exec`，用户看不出这是什么）。只映射「类别 id 与工具名不同」的那几个。
  code_exec: 'PTC 模式',
  task_run: '子代理',
  custom: '自定义工具',
  unclassified: '未分类工具',
};

export function toolDisplayName(toolName: string): string {
  const name = toolName.trim();
  if (!name || name.toLowerCase() === 'tool') return '工具调用';
  return TOOL_DISPLAY_NAMES[name.toLowerCase()] ?? name;
}

/** 仅转换生成摘要开头的已知动作，不改写路径、工具名或输出中的「已/了」。 */
export function toolCallSummary(
  toolName: string,
  input: Record<string, unknown>,
  output: unknown,
  status: VisualStatus,
  options: NaturalLanguageSummaryOptions = {},
): string {
  if (toolDisplayName(toolName) === '工具调用') return '工具调用';
  const summary = naturalLanguageSummary(toolName, input, output, {
    ...options,
    skillStatus: status,
  });
  if (status === 'completed' || toolName.trim().toLowerCase() === 'skill') return summary;
  return summary.replace(
    /^(?:已)?(查看|列举|搜索|执行|读取|创建|编辑|应用|还原|运行|取消|抓取|发送|回复|提醒|更新|删除|调用|进入|退出|获取|重命名|移动|同步|克隆|概览|并行执行|检测|向用户提问|重置|添加|移除|启用|停用|安装|卸载|重新加载|索引|查找|分析|查询)了?/,
    '$1',
  );
}

const STATUS_LABELS: Record<VisualStatus, string> = {
  running: '执行中…',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  paused: '已暂停',
  pending: '待执行',
  idle: '未开始',
};

export function ToolCallStatus({ status, toolName }: { status: VisualStatus; toolName: string }) {
  return (
    <span className="tool-call-status-label" data-status={status}>
      {status === 'paused' ? resolveToolStatusMeta(status, toolName).label : STATUS_LABELS[status]}
    </span>
  );
}
