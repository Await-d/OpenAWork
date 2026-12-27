import { resolveToolStatusMeta, type resolveToolVisualStatus } from '@openAwork/shared-ui';
import {
  naturalLanguageSummary,
  type NaturalLanguageSummaryOptions,
} from './natural-language-summary.js';

type VisualStatus = ReturnType<typeof resolveToolVisualStatus>;

/**
 * `run_code` 在**消息渲染**里的显示名（唯一来源：工具卡标题 / 折叠行摘要 /
 * 审批弹窗标题都读这一个常量）。
 *
 * 为什么消息列表里不再叫「PTC 模式」：PTC 是内部缩写（Programmatic Tool Calling），
 * 用户从两个英文字母加「模式」二字里读不出「模型写了一小段代码、代码自己去调工具」
 * 这层含义；而列表里每一张 `run_code` 卡都顶着同一行字样，读不懂的词会被反复看到。
 *
 * **会话顶栏那个开关保持叫「PTC 模式」**（见 `pages/chat-page/mode/RunCodeToggle.tsx`）：
 * 它表达的是「本会话允许不允许这个能力」，与工具卡标题不是同一类文案，产品口径上
 * 刻意不动。所以顶栏与消息列表目前**有意**不同名，不是漏改。
 *
 * 移动端 `apps/mobile/src/chat/activity-labels.ts` 有一份**同值**常量（跨端不复用
 * shared-ui），改名时两处必须一起改。
 */
export const RUN_CODE_DISPLAY_NAME = '运行代码';

/**
 * 工具名 → 展示名。
 *
 * 默认**原样返回**：`read` / `bash` / `grep` 这类短名用户已经认得，且与文档 / 提示词
 * 一致，翻译反而增加对不上的成本。
 *
 * 只映射「原名是英文驼峰或内部名、直接摊出来对中文用户毫无意义」的那几个：
 * 提问工具（Claude Code 呈报名 `AskUserQuestion` / 网关内部名 `question`，原本在消息流里
 * 显示成一行 `AskUserQuestion`，与摘要「已向用户提问（2 题）」并列时格外扎眼），
 * 以及 `run_code`——产品口径统一称「运行代码」，与它的工具卡标题保持一致。
 */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  question: '提问',
  askuserquestion: '提问',
  run_code: RUN_CODE_DISPLAY_NAME,
  // 审批请求的 `tool_name` 落库的是**权限类别**，不是工具名
  // （`createPendingPermissionRequest(sessionId, category, …)`：同类别工具共享授权）。
  // 类别 id 与工具名不总一致 —— `code_exec` ← `run_code`、`task_run` ← `subagent`，
  // 不映射就会在审批弹窗标题上摊一个英文技术 id（现场：`run_code` 的审批弹窗
  // 标题写着 `code_exec`，用户看不出这是什么）。只映射「类别 id 与工具名不同」的那几个。
  code_exec: RUN_CODE_DISPLAY_NAME,
  task_run: '子代理',
  custom: '自定义工具',
  unclassified: '未分类工具',
  // 团队五层内置指令（LLM-facing 专属工具）：折叠摘要 / 审批弹窗标题等兜底路径
  // 不能把 `reply_direct` / `dispatch_package` 这类英文内部名直接摊给用户。
  reply_direct: '直接回复',
  route_to_orchestrate: '派发规划',
  request_user_input: '向用户追问',
  cancel_downstream: '取消下游任务',
  push_notification: '推送通知',
  submit_artifact: '提交产物',
  request_clarification: '请求澄清',
  dispatch_package: '派发任务',
  constitution_check: '宪法检查',
  escalate_to_user: '升级用户',
  quality_review: '质量评审',
  report_progress: '进度汇报',
  mark_completed: '标记完成',
  mark_failed: '标记失败',
  submit_patch: '提交补丁',
  submit_execution_result: '提交执行结果',
  submit_review: '提交评审',
  submit_review_report: '提交评审',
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
