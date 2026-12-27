import { cleanUserFacingTaskTitle } from '@openAwork/shared';
/**
 * team-instruction/view-model · 团队内置指令（各层专属工具）的可视化视图模型。
 *
 * 团队五层通过内置指令交互（`reply_direct` / `route_to_orchestrate` /
 * `submit_artifact` / `dispatch_package` / `submit_execution_result` ...），它们的
 * 输出只是「一句确认 + JSON data」，通用字段表既读不懂也看不出层级流转。
 *
 * 这里把每个指令的入参/输出归一化成统一的卡片视图：
 *   - 层级 / 动作标题 / 一行摘要；
 *   - 关键字段（键值对）；
 *   - 列表段（澄清问题 / 违反条款 / 评审项 / checklist / 文件）；
 *   - 长文本块（回复内容 / 产物正文预览 / 摘要）；
 *   - 进度条（report_progress）。
 *
 * 纯函数、无 React 依赖；所有字符串都做长度上界，避免超大产物内容直接塞进 DOM。
 */

export const TEAM_INSTRUCTION_TOOL_NAMES = [
  'reply_direct',
  'route_to_orchestrate',
  'request_user_input',
  'cancel_downstream',
  'push_notification',
  'submit_artifact',
  'request_clarification',
  'dispatch_package',
  'constitution_check',
  'escalate_to_user',
  'quality_review',
  'report_progress',
  'mark_completed',
  'mark_failed',
  'submit_patch',
  'submit_execution_result',
  'submit_review',
] as const;

export type TeamInstructionToolName = (typeof TEAM_INSTRUCTION_TOOL_NAMES)[number];

/** 历史协议名仍可能出现在旧消息里。 */
const TEAM_INSTRUCTION_ALIASES: Readonly<Record<string, TeamInstructionToolName>> = {
  submit_review_report: 'submit_review',
};

export type TeamInstructionLayerKey =
  'reception' | 'pm1' | 'pm2' | 'executor' | 'reviewer' | 'team';

export type TeamInstructionTone = 'default' | 'muted' | 'info' | 'success' | 'warning' | 'danger';

export interface TeamInstructionMeta {
  readonly name: TeamInstructionToolName;
  readonly layer: TeamInstructionLayerKey;
  readonly layerLabel: string;
  readonly layerColor: string;
  readonly actionTitle: string;
  /**
   * 复用既有 `ToolIcon` 图标的工具名（它按工具名解析 SVG）；传一个已有同类
   * 图标的工具名，而不是把团队指令再往 shared-ui 塞一套图标。
   */
  readonly iconToolName: string;
}

const LAYER_STYLE: Readonly<Record<TeamInstructionLayerKey, { label: string; color: string }>> = {
  reception: { label: '接待层', color: 'var(--accent)' },
  pm1: { label: '规划层', color: 'var(--chart-7)' },
  pm2: { label: '管控层', color: 'var(--chart-5)' },
  executor: { label: '执行层', color: 'var(--success)' },
  reviewer: { label: '评审层', color: 'var(--warning)' },
  team: { label: '协作', color: 'var(--fg-muted)' },
};

const META_BY_NAME: Readonly<
  Record<
    TeamInstructionToolName,
    {
      layer: TeamInstructionLayerKey;
      actionTitle: string;
      iconToolName: string;
      layerLabel?: string;
    }
  >
> = {
  reply_direct: {
    layer: 'reception',
    actionTitle: '直接回复',
    iconToolName: 'question',
  },
  route_to_orchestrate: {
    layer: 'reception',
    actionTitle: '派发规划',
    iconToolName: 'subagent',
  },
  request_user_input: {
    layer: 'reception',
    actionTitle: '向用户追问',
    iconToolName: 'question',
  },
  cancel_downstream: {
    layer: 'reception',
    actionTitle: '取消下游任务',
    iconToolName: 'task',
  },
  push_notification: {
    layer: 'reception',
    actionTitle: '推送通知',
    iconToolName: 'question',
  },
  submit_artifact: {
    layer: 'pm1',
    actionTitle: '提交产物',
    iconToolName: 'todowrite',
  },
  request_clarification: {
    layer: 'pm1',
    actionTitle: '请求澄清',
    iconToolName: 'question',
  },
  dispatch_package: {
    layer: 'pm2',
    actionTitle: '派发任务',
    iconToolName: 'subagent',
  },
  constitution_check: {
    layer: 'pm2',
    actionTitle: '宪法检查',
    iconToolName: 'todowrite',
  },
  escalate_to_user: {
    layer: 'pm2',
    actionTitle: '升级用户',
    iconToolName: 'question',
  },
  quality_review: {
    layer: 'pm2',
    actionTitle: '质量评审',
    iconToolName: 'todowrite',
  },
  report_progress: {
    layer: 'team',
    actionTitle: '进度汇报',
    iconToolName: 'task',
    layerLabel: '执行 / 评审',
  },
  mark_completed: {
    layer: 'team',
    actionTitle: '标记完成',
    iconToolName: 'todowrite',
    layerLabel: '协作',
  },
  mark_failed: {
    layer: 'team',
    actionTitle: '标记失败',
    iconToolName: 'todowrite',
    layerLabel: '协作',
  },
  submit_patch: {
    layer: 'executor',
    actionTitle: '提交补丁',
    iconToolName: 'write',
  },
  submit_execution_result: {
    layer: 'executor',
    actionTitle: '提交执行结果',
    iconToolName: 'todowrite',
  },
  submit_review: {
    layer: 'reviewer',
    actionTitle: '提交评审',
    iconToolName: 'todowrite',
  },
};

export const TEAM_INSTRUCTION_METAS: readonly TeamInstructionMeta[] =
  TEAM_INSTRUCTION_TOOL_NAMES.map((name) => {
    const meta = META_BY_NAME[name];
    const layerStyle = LAYER_STYLE[meta.layer];
    return {
      name,
      layer: meta.layer,
      layerLabel: meta.layerLabel ?? layerStyle.label,
      layerColor: layerStyle.color,
      actionTitle: meta.actionTitle,
      iconToolName: meta.iconToolName,
    };
  });

const META_BY_NORMALIZED_NAME = new Map<string, TeamInstructionMeta>(
  TEAM_INSTRUCTION_METAS.map((meta) => [meta.name, meta]),
);

export function normalizeTeamInstructionName(toolName: string): TeamInstructionToolName | null {
  const normalized = toolName.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (META_BY_NORMALIZED_NAME.has(normalized)) {
    return normalized as TeamInstructionToolName;
  }
  return TEAM_INSTRUCTION_ALIASES[normalized] ?? null;
}

export function resolveTeamInstructionMeta(toolName: string): TeamInstructionMeta | null {
  const name = normalizeTeamInstructionName(toolName);
  return name ? (META_BY_NORMALIZED_NAME.get(name) ?? null) : null;
}

export function isTeamInstructionToolName(toolName: string): boolean {
  return normalizeTeamInstructionName(toolName) !== null;
}

export interface TeamInstructionDetail {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
  readonly tone?: TeamInstructionTone;
}

export interface TeamInstructionListEntry {
  readonly id?: string;
  readonly title: string;
  readonly detail?: string;
  readonly meta?: string;
  readonly tone?: TeamInstructionTone;
}

export interface TeamInstructionSection {
  readonly title: string;
  readonly entries: readonly TeamInstructionListEntry[];
  readonly mono?: boolean;
}

export interface TeamInstructionTextBlock {
  readonly label: string;
  readonly content: string;
}

export interface TeamInstructionOutcome {
  readonly label: string;
  readonly tone: TeamInstructionTone;
}

export interface TeamInstructionView {
  readonly meta: TeamInstructionMeta;
  /** 折叠行的一行摘要（已压缩空白并截断）。 */
  readonly headline: string;
  readonly outcome?: TeamInstructionOutcome;
  readonly details: readonly TeamInstructionDetail[];
  readonly sections: readonly TeamInstructionSection[];
  readonly text?: TeamInstructionTextBlock;
  readonly progress?: { readonly percent: number; readonly label: string };
  readonly resultMessage?: string;
  readonly rawInput: string;
  readonly rawOutput: string;
}

const MAX_DETAIL_CHARS = 1_600;
const MAX_TEXT_BLOCK_CHARS = 6_000;
const MAX_RAW_CHARS = 8_000;
const MAX_HEADLINE_CHARS = 140;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function readTrimmed(record: Record<string, unknown>, key: string): string {
  return readString(record, key).trim();
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function clipText(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}\n…（内容较长，仅显示前 ${max} 字符）`;
}

function collapseLine(text: string, max = MAX_HEADLINE_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length === 0) return '';
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function clipRaw(value: string): string {
  if (value.length <= MAX_RAW_CHARS) return value;
  return `${value.slice(0, MAX_RAW_CHARS)}\n…（原始数据过长，已截断）`;
}

function stringifyRaw(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return clipRaw(value);
  try {
    return clipRaw(JSON.stringify(value, null, 2));
  } catch {
    return clipRaw(String(value));
  }
}

interface ParsedInstructionOutput {
  readonly message: string;
  readonly data: Record<string, unknown> | null;
  readonly rawText: string;
}

/**
 * 解析内置指令的工具输出。
 *
 * 网关把内置指令结果拼成 `${message}\n${JSON.stringify(data)}` 字符串；历史消息 /
 * 直接 API 形态也可能是对象或完整 JSON 字符串。失败输出可能是 `❌ ...` 或裸错误串。
 */
export function parseTeamInstructionOutput(output: unknown): ParsedInstructionOutput {
  if (output === undefined || output === null) {
    return { message: '', data: null, rawText: '' };
  }

  const unwrapObject = (
    record: Record<string, unknown>,
    rawText: string,
  ): ParsedInstructionOutput => {
    const message = readTrimmed(record, 'message');
    const dataCandidate = record['data'];
    if (message.length > 0 || isRecord(dataCandidate)) {
      return {
        message,
        data: isRecord(dataCandidate) ? dataCandidate : record,
        rawText,
      };
    }
    return { message: '', data: record, rawText };
  };

  if (isRecord(output)) {
    return unwrapObject(output, stringifyRaw(output));
  }

  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (trimmed.length === 0) {
      return { message: '', data: null, rawText: '' };
    }

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          return unwrapObject(parsed, clipRaw(trimmed));
        }
      } catch {
        // 不是合法 JSON：按纯文本处理。
      }
    }

    const lastNewline = trimmed.lastIndexOf('\n');
    if (lastNewline > 0) {
      const tail = trimmed.slice(lastNewline + 1).trim();
      if (tail.startsWith('{') || tail.startsWith('[')) {
        try {
          const parsed: unknown = JSON.parse(tail);
          if (isRecord(parsed)) {
            const head = trimmed
              .slice(0, lastNewline)
              .replace(/^❌\s*/, '')
              .trim();
            return { message: head, data: parsed, rawText: clipRaw(trimmed) };
          }
        } catch {
          // 尾部不是 JSON：按普通文本处理。
        }
      }
    }

    return {
      message: trimmed.replace(/^❌\s*/, '').trim(),
      data: null,
      rawText: clipRaw(trimmed),
    };
  }

  const raw = stringifyRaw(output);
  return { message: raw, data: null, rawText: raw };
}

function pushDetail(
  details: TeamInstructionDetail[],
  label: string,
  value: string,
  options: { mono?: boolean; tone?: TeamInstructionTone } = {},
): void {
  const normalized = value.trim();
  if (normalized.length === 0) return;
  details.push({
    label,
    value: clipText(normalized, MAX_DETAIL_CHARS),
    ...(options.mono ? { mono: true } : {}),
    ...(options.tone ? { tone: options.tone } : {}),
  });
}

function pushSection(
  sections: TeamInstructionSection[],
  title: string,
  entries: TeamInstructionListEntry[],
  options: { mono?: boolean } = {},
): void {
  if (entries.length === 0) return;
  sections.push({
    title,
    entries,
    ...(options.mono ? { mono: true } : {}),
  });
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case 'spec':
      return 'Spec · 功能规格';
    case 'plan':
      return 'Plan · 实施计划';
    case 'tasks':
      return 'Tasks · 任务清单';
    case 'patch':
      return 'Patch · 补丁';
    case 'implementation':
      return 'Implementation · 实现产物';
    default:
      return phase || '产物';
  }
}

function roleLabel(role: string): string {
  switch (role) {
    case 'executor':
      return '执行层 · executor';
    case 'reviewer':
      return '评审层 · reviewer';
    case 'planner':
      return '规划层 · planner';
    case 'researcher':
      return '研究 · researcher';
    default:
      return role || '未指定';
  }
}

function reviewDecisionLabel(
  verdict: string,
  decision: string,
): TeamInstructionOutcome | undefined {
  const normalizedDecision = decision.trim().toLowerCase();
  const normalizedVerdict = verdict.trim().toLowerCase();
  if (normalizedVerdict === 'pass') return { label: '评审通过', tone: 'success' };
  if (normalizedVerdict === 'fail') return { label: '评审未通过', tone: 'danger' };
  if (normalizedDecision === 'pass') return { label: '评审通过', tone: 'success' };
  if (normalizedDecision === 'needs_revision') return { label: '需要修改', tone: 'warning' };
  if (normalizedDecision === 'fail') return { label: '评审未通过', tone: 'danger' };
  return undefined;
}

function executionStatusLabel(status: string): TeamInstructionOutcome {
  switch (status) {
    case 'completed':
      return { label: '执行完成', tone: 'success' };
    case 'blocked':
      return { label: '执行阻塞', tone: 'warning' };
    case 'failed':
      return { label: '执行失败', tone: 'danger' };
    default:
      return { label: '已提交', tone: 'info' };
  }
}

interface BuildViewInput {
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
}

/** 把某次团队内置指令调用构建成卡片视图；非团队指令返回 null。 */
export function buildTeamInstructionView(input: BuildViewInput): TeamInstructionView | null {
  const meta = resolveTeamInstructionMeta(input.toolName);
  if (!meta) return null;

  const rawInput = isRecord(input.input) ? input.input : {};
  const parsed = parseTeamInstructionOutput(input.output);
  const data = parsed.data ?? {};
  const details: TeamInstructionDetail[] = [];
  const sections: TeamInstructionSection[] = [];
  let headline = meta.actionTitle;
  let outcome: TeamInstructionOutcome | undefined;
  let text: TeamInstructionTextBlock | undefined;
  let progress: TeamInstructionView['progress'] | undefined;

  const resultMessage = parsed.message.length > 0 ? clipText(parsed.message, 600) : undefined;

  switch (meta.name) {
    case 'reply_direct': {
      const content = readString(rawInput, 'text').trim();
      headline = collapseLine(content) || '直接回复用户';
      if (content.length > 0)
        text = { label: '回复内容', content: clipText(content, MAX_TEXT_BLOCK_CHARS) };
      break;
    }

    case 'route_to_orchestrate': {
      const sourceIntent = readTrimmed(rawInput, 'sourceIntent');
      const rewrittenIntent = readTrimmed(rawInput, 'rewrittenIntent');
      const recommendedRole = readTrimmed(rawInput, 'recommendedRole');
      const teamWorkspaceId = readTrimmed(rawInput, 'teamWorkspaceId');
      headline = collapseLine(rewrittenIntent || sourceIntent) || '派发到规划层';
      pushDetail(details, '原始意图', sourceIntent);
      pushDetail(details, '改写意图', rewrittenIntent);
      if (recommendedRole) pushDetail(details, '推荐角色', roleLabel(recommendedRole));
      pushDetail(details, '工作区', teamWorkspaceId, { mono: true });
      const handoffId = readTrimmed(data, 'handoffId');
      pushDetail(details, 'Handoff', handoffId, { mono: true });
      break;
    }

    case 'request_user_input': {
      const question = readTrimmed(rawInput, 'question');
      const options = readStringArray(rawInput['options']);
      headline = collapseLine(question) || '向用户追问';
      pushDetail(details, '问题', question);
      pushSection(
        sections,
        '可选项',
        options.map((option, index) => ({
          title: option,
          meta: `${index + 1}`,
        })),
      );
      break;
    }

    case 'cancel_downstream': {
      const handoffId = readTrimmed(rawInput, 'handoffId');
      const reason = readTrimmed(rawInput, 'reason');
      headline = collapseLine(reason || handoffId) || '取消下游任务';
      pushDetail(details, '目标 Handoff', handoffId, { mono: true });
      pushDetail(details, '取消原因', reason);
      break;
    }

    case 'push_notification': {
      const content = readString(rawInput, 'text').trim();
      const priority = readTrimmed(rawInput, 'priority') || 'info';
      outcome =
        priority === 'blocking'
          ? { label: '阻塞提醒', tone: 'warning' }
          : priority === 'silent'
            ? { label: '静默通知', tone: 'muted' }
            : { label: '普通通知', tone: 'info' };
      headline = collapseLine(content) || '推送通知';
      if (content.length > 0) {
        text = { label: '通知内容', content: clipText(content, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'submit_artifact': {
      const phase = readTrimmed(rawInput, 'phase');
      const title = readTrimmed(rawInput, 'title');
      const content = readString(rawInput, 'content').trim();
      outcome = { label: phaseLabel(phase), tone: 'info' };
      headline = collapseLine(title) || phaseLabel(phase);
      pushDetail(details, '产物阶段', phaseLabel(phase));
      pushDetail(details, '标题', title);
      pushDetail(details, '父产物', readTrimmed(rawInput, 'parentArtifactId'), { mono: true });
      pushDetail(details, '工作区', readTrimmed(rawInput, 'teamWorkspaceId'), { mono: true });
      pushDetail(details, '产物 ID', readTrimmed(data, 'artifactId'), { mono: true });
      if (content.length > 0) {
        text = { label: '产物内容预览', content: clipText(content, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'request_clarification': {
      const rawQuestions = Array.isArray(rawInput['questions']) ? rawInput['questions'] : [];
      const questions = rawQuestions.flatMap((question) => {
        if (!isRecord(question)) return [];
        const textValue = readTrimmed(question, 'question');
        if (textValue.length === 0) return [];
        return [
          {
            id: readTrimmed(question, 'id') || undefined,
            title: textValue,
            detail: readTrimmed(question, 'context') || undefined,
          },
        ];
      });
      outcome = { label: `${questions.length} 个问题`, tone: 'warning' };
      headline =
        collapseLine(questions[0]?.title ?? '') ||
        (questions.length > 0 ? `请求 ${questions.length} 个澄清问题` : '请求澄清');
      pushDetail(details, '来源会话', readTrimmed(rawInput, 'fromSessionId'), { mono: true });
      pushSection(sections, '澄清问题', questions);
      break;
    }

    case 'dispatch_package': {
      const taskId = readTrimmed(rawInput, 'taskId');
      const goal = readTrimmed(rawInput, 'goal');
      const role = readTrimmed(rawInput, 'role');
      const toolsets = readStringArray(rawInput['toolsets']);
      const ownedPaths = readStringArray(rawInput['ownedPaths']);
      const dependsOn = readStringArray(rawInput['dependsOn']);
      const parallel = readBoolean(rawInput, 'parallel');
      const context = readString(rawInput, 'context').trim();
      const artifactRefs = isRecord(rawInput['artifactRefs']) ? rawInput['artifactRefs'] : null;
      outcome = {
        label: role === 'reviewer' ? '派发评审' : role === 'executor' ? '派发执行' : '派发任务',
        tone: 'info',
      };
      const readableGoal = cleanUserFacingTaskTitle(goal, 80) || goal;
      headline =
        collapseLine(
          taskId && readableGoal ? `${taskId} · ${readableGoal}` : readableGoal || taskId,
        ) || '派发任务';
      pushDetail(details, '任务 ID', taskId, { mono: true });
      pushDetail(details, '目标角色', roleLabel(role));
      if (parallel !== undefined) pushDetail(details, '执行方式', parallel ? '并行 [P]' : '串行');
      if (toolsets.length > 0) pushDetail(details, '工具集', toolsets.join(' · '), { mono: true });
      pushDetail(details, '负责路径', ownedPaths.join('\n'), { mono: true });
      if (artifactRefs) {
        const refs = ['specId', 'planId', 'tasksId']
          .map((key) => {
            const value = readTrimmed(artifactRefs, key);
            return value ? `${key}=${value}` : '';
          })
          .filter((line) => line.length > 0);
        pushDetail(details, '关联产物', refs.join(' · '), { mono: true });
      }
      pushSection(
        sections,
        '依赖派发',
        dependsOn.map((id) => ({ title: id, tone: 'muted' })),
        { mono: true },
      );
      pushDetail(details, 'Handoff', readTrimmed(data, 'handoffId'), { mono: true });
      if (context.length > 0) {
        text = { label: '任务上下文', content: clipText(context, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'constitution_check': {
      const pass = readBoolean(rawInput, 'pass') === true;
      const violations = readStringArray(rawInput['violations']);
      outcome = pass
        ? { label: '检查通过', tone: 'success' }
        : { label: '检查未通过', tone: 'danger' };
      headline = pass ? '宪法检查通过' : `发现 ${violations.length} 项违反`;
      pushDetail(details, '计划产物', readTrimmed(rawInput, 'planArtifactId'), { mono: true });
      pushSection(
        sections,
        '违反条款',
        violations.map((violation) => ({ title: violation, tone: 'danger' })),
      );
      break;
    }

    case 'escalate_to_user': {
      const reason = readTrimmed(rawInput, 'reason');
      const context = readTrimmed(rawInput, 'context');
      const rawActions = Array.isArray(rawInput['suggestedActions'])
        ? rawInput['suggestedActions']
        : [];
      const actions = rawActions.flatMap((action) => {
        if (!isRecord(action)) return [];
        const label = readTrimmed(action, 'label');
        const actionValue = readTrimmed(action, 'action');
        if (label.length === 0 && actionValue.length === 0) return [];
        return [{ title: label || actionValue, detail: actionValue || undefined }];
      });
      outcome = { label: '升级用户', tone: 'warning' };
      headline = collapseLine(reason) || '升级到用户';
      pushDetail(details, '原因', reason);
      pushDetail(details, '上下文', context);
      pushSection(sections, '建议操作', actions);
      break;
    }

    case 'quality_review': {
      const passCount = readNumber(rawInput, 'passCount') ?? 0;
      const failCount = readNumber(rawInput, 'failCount') ?? 0;
      const summary = readTrimmed(rawInput, 'summary');
      const decision = readTrimmed(rawInput, 'decision');
      outcome =
        decision === 'accept'
          ? { label: '接收通过', tone: 'success' }
          : decision === 'request_retry'
            ? { label: '要求重试', tone: 'warning' }
            : decision === 'escalate'
              ? { label: '升级用户', tone: 'danger' }
              : { label: decision || '评审完成', tone: 'info' };
      headline = collapseLine(`${passCount} 通过 · ${failCount} 失败`) || summary || '质量评审';
      pushDetail(details, '通过数', String(passCount));
      pushDetail(details, '失败数', String(failCount));
      pushDetail(details, '决策', decision);
      if (summary.length > 0) {
        text = { label: '评审摘要', content: clipText(summary, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'report_progress': {
      const progressText = readTrimmed(rawInput, 'progressText');
      const percentRaw = readNumber(rawInput, 'percent');
      const percent =
        percentRaw === undefined ? undefined : Math.min(100, Math.max(0, Math.round(percentRaw)));
      if (percent !== undefined) {
        progress = { percent, label: progressText || `${percent}%` };
        outcome = { label: `${percent}%`, tone: 'info' };
      }
      headline = collapseLine(progressText) || '汇报进度';
      if (progressText.length > 0) {
        pushDetail(details, '进度说明', progressText);
      }
      break;
    }

    case 'mark_completed': {
      const summary = readTrimmed(rawInput, 'summary');
      outcome = { label: '已完成', tone: 'success' };
      headline = collapseLine(summary) || '声明本次工作已完成';
      if (summary.length > 0) {
        text = { label: '完成摘要', content: clipText(summary, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'mark_failed': {
      const reason = readTrimmed(rawInput, 'reason');
      outcome = { label: '已失败', tone: 'danger' };
      headline = collapseLine(reason) || '声明本次工作失败';
      if (reason.length > 0) {
        text = { label: '失败原因', content: clipText(reason, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'submit_patch': {
      const phase = readTrimmed(rawInput, 'phase') || 'patch';
      const title = readTrimmed(rawInput, 'title');
      const content = readString(rawInput, 'content').trim();
      outcome = { label: phaseLabel(phase), tone: 'info' };
      headline = collapseLine(title) || phaseLabel(phase);
      pushDetail(details, '产物阶段', phaseLabel(phase));
      pushDetail(details, '标题', title);
      pushDetail(details, '产物 ID', readTrimmed(data, 'artifactId'), { mono: true });
      if (content.length > 0) {
        text = { label: '补丁内容预览', content: clipText(content, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'submit_execution_result': {
      const taskId = readTrimmed(rawInput, 'taskId');
      const status = readTrimmed(rawInput, 'status') || 'completed';
      const summary = readTrimmed(rawInput, 'summary');
      const content = readTrimmed(rawInput, 'content');
      const blockedReason = readTrimmed(rawInput, 'blockedReason');
      const changedFiles = readStringArray(rawInput['changedFiles']);
      const verification = readStringArray(rawInput['verification']);
      const rawChecklist = Array.isArray(rawInput['checklist']) ? rawInput['checklist'] : [];
      const checklist = rawChecklist.flatMap((item) => {
        if (!isRecord(item)) return [];
        const id = readTrimmed(item, 'id');
        const evidence = readTrimmed(item, 'evidence');
        if (id.length === 0 && evidence.length === 0) return [];
        const itemStatus = readTrimmed(item, 'status');
        const verified = readBoolean(item, 'verified') === true;
        const statusLabel =
          itemStatus === 'pass'
            ? '通过'
            : itemStatus === 'fail'
              ? '失败'
              : itemStatus === 'blocked'
                ? '阻塞'
                : '';
        return [
          {
            ...(id ? { id } : {}),
            title: evidence || id,
            meta: [statusLabel, verified ? '已核验' : '未核验']
              .filter((part) => part.length > 0)
              .join(' · '),
            tone:
              itemStatus === 'pass'
                ? ('success' as const)
                : itemStatus === 'fail'
                  ? ('danger' as const)
                  : itemStatus === 'blocked'
                    ? ('warning' as const)
                    : ('muted' as const),
          },
        ];
      });
      outcome = executionStatusLabel(status);
      headline = collapseLine(summary || content || taskId) || '提交执行结果';
      pushDetail(details, '任务 ID', taskId, { mono: true });
      pushDetail(details, '阻塞原因', blockedReason, {
        tone: blockedReason ? 'warning' : undefined,
      });
      pushDetail(details, '补充说明', content && content !== summary ? content : '');
      pushSection(sections, '验收清单', checklist);
      pushSection(
        sections,
        '改动文件',
        changedFiles.map((path) => ({ title: path })),
        { mono: true },
      );
      pushSection(
        sections,
        '验证项',
        verification.map((item) => ({ title: item })),
        { mono: true },
      );
      if (summary.length > 0 && summary !== headline) {
        text = { label: '执行摘要', content: clipText(summary, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }

    case 'submit_review': {
      const taskId = readTrimmed(rawInput, 'taskId');
      const verdict = readTrimmed(rawInput, 'verdict');
      const decision = readTrimmed(rawInput, 'decision');
      const overallReason = readTrimmed(rawInput, 'overallReason');
      const title = readTrimmed(rawInput, 'title');
      const content = readTrimmed(rawInput, 'content');
      const rawItems = Array.isArray(rawInput['items']) ? rawInput['items'] : [];
      const items = rawItems.flatMap((item) => {
        if (!isRecord(item)) return [];
        const id = readTrimmed(item, 'id');
        const reason = readTrimmed(item, 'reason');
        const status = readTrimmed(item, 'status');
        const fileRefs = readStringArray(item['fileRefs']);
        if (id.length === 0 && reason.length === 0) return [];
        return [
          {
            ...(id ? { id } : {}),
            title: reason || id,
            ...(fileRefs.length > 0 ? { meta: fileRefs.join(' · ') } : {}),
            tone:
              status === 'pass'
                ? ('success' as const)
                : status === 'fail'
                  ? ('danger' as const)
                  : ('muted' as const),
          },
        ];
      });
      outcome = reviewDecisionLabel(verdict, decision);
      const passCount = items.filter((item) => item.tone === 'success').length;
      const failCount = items.filter((item) => item.tone === 'danger').length;
      headline =
        collapseLine(overallReason) ||
        collapseLine(title) ||
        collapseLine(content) ||
        (items.length > 0 ? `${items.length} 项评审` : '提交评审报告');
      pushDetail(details, '任务 ID', taskId, { mono: true });
      if (items.length > 0) {
        pushDetail(details, '评审项', `${passCount} 通过 · ${failCount} 未通过`);
      }
      pushDetail(details, '评审结论', overallReason);
      if (title.length > 0 && title !== headline) pushDetail(details, '标题', title);
      pushSection(sections, '评审项', items);
      if (content.length > 0) {
        text = { label: '评审报告内容', content: clipText(content, MAX_TEXT_BLOCK_CHARS) };
      }
      break;
    }
  }

  return {
    meta,
    headline,
    ...(outcome ? { outcome } : {}),
    details,
    sections,
    ...(text ? { text } : {}),
    ...(progress ? { progress } : {}),
    ...(resultMessage ? { resultMessage } : {}),
    rawInput: stringifyRaw(rawInput),
    rawOutput: parsed.rawText,
  };
}
