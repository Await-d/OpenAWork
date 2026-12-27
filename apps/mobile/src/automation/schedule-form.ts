import type { DeliveryMode, ScheduledTaskUpdateInput } from '@openAwork/shared';
import type { CreateCronJobInput, CronJobRecord, CronScheduleKind } from '@openAwork/web-client';

export type ScheduleDeliveryMode = 'desktop' | 'session' | 'none';
/** 表单可选投递方式；`channel` 仅用于回填既有渠道任务并保持原值。 */
export type ScheduleDraftDeliveryMode = ScheduleDeliveryMode | DeliveryMode;

export interface MobileScheduleDraft {
  atLocal: string;
  cronExpr: string;
  deleteAfterRun: boolean;
  deliveryMode: ScheduleDraftDeliveryMode;
  deliveryTarget: string;
  enabled: boolean;
  everyUnit: 'minutes' | 'hours' | 'days';
  everyValue: string;
  kind: CronScheduleKind;
  name: string;
  prompt: string;
  tz: string;
  workingFolder: string;
}

export type MobileScheduleUpdateInput = Omit<ScheduledTaskUpdateInput, 'delivery_mode'> & {
  delivery_mode?: ScheduleDeliveryMode;
};

const UNIT_MS: Readonly<Record<MobileScheduleDraft['everyUnit'], number>> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

export function resolveLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.length > 0 ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function emptyMobileScheduleDraft(): MobileScheduleDraft {
  return {
    atLocal: '',
    cronExpr: '0 9 * * *',
    deleteAfterRun: false,
    deliveryMode: 'desktop',
    deliveryTarget: '',
    enabled: true,
    everyUnit: 'minutes',
    everyValue: '30',
    kind: 'cron',
    name: '',
    prompt: '',
    tz: resolveLocalTimeZone(),
    workingFolder: '',
  };
}

/** 解析 `YYYY-MM-DD HH:mm` / `YYYY-MM-DDTHH:mm` 的本地墙上时间。 */
export function parseLocalDateTimeToEpochMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.getTime();
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

/** 把 epoch 毫秒格式化为本地 `YYYY-MM-DD HH:mm`，与一次性输入框格式一致。 */
export function formatEpochMsToLocalDateTime(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(
    date.getHours(),
  )}:${padTwo(date.getMinutes())}`;
}

/** 把 `schedule_every` 毫秒拆分回表单值，优先选能整除的最大单位。 */
export function splitEveryDuration(everyMs: number | null | undefined): {
  everyValue: string;
  everyUnit: MobileScheduleDraft['everyUnit'];
} {
  if (typeof everyMs !== 'number' || !Number.isFinite(everyMs) || everyMs <= 0) {
    return { everyValue: '30', everyUnit: 'minutes' };
  }
  if (everyMs % UNIT_MS.days === 0) {
    return { everyValue: String(everyMs / UNIT_MS.days), everyUnit: 'days' };
  }
  if (everyMs % UNIT_MS.hours === 0) {
    return { everyValue: String(everyMs / UNIT_MS.hours), everyUnit: 'hours' };
  }
  return {
    everyValue: String(everyMs / UNIT_MS.minutes),
    everyUnit: 'minutes',
  };
}

/** 把网关任务记录映射为编辑表单草稿，保留未在表单直接编辑的原始字段。 */
export function scheduleDraftFromJob(job: CronJobRecord): MobileScheduleDraft {
  const every = splitEveryDuration(job.schedule_every);
  return {
    atLocal: job.schedule_at !== null ? formatEpochMsToLocalDateTime(job.schedule_at) : '',
    cronExpr: job.schedule_expr ?? '',
    deleteAfterRun: job.delete_after_run,
    deliveryMode: job.delivery_mode,
    deliveryTarget: job.delivery_target ?? '',
    enabled: job.enabled,
    everyUnit: every.everyUnit,
    everyValue: every.everyValue,
    kind: job.schedule_kind,
    name: job.name,
    prompt: job.prompt,
    tz: job.schedule_tz || resolveLocalTimeZone(),
    workingFolder: typeof job['working_folder'] === 'string' ? job['working_folder'].trim() : '',
  };
}

function validateBaseDraft(draft: MobileScheduleDraft): {
  name: string;
  prompt: string;
  tz: string;
} {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  if (name.length === 0) throw new Error('请填写任务名称。');
  if (prompt.length === 0) throw new Error('请填写任务提示词（到点要执行什么）。');
  return { name, prompt, tz: draft.tz.trim() || 'UTC' };
}

function resolveCronExpr(draft: MobileScheduleDraft): string {
  const expr = draft.cronExpr.trim();
  if (expr.length === 0) throw new Error('请填写 5 段 cron 表达式（分 时 日 月 周）。');
  if (expr.split(/\s+/).length !== 5) {
    throw new Error('cron 表达式必须是 5 段：分 时 日 月 周。');
  }
  return expr;
}

function resolveEveryMs(draft: MobileScheduleDraft): number {
  const value = Number(draft.everyValue);
  if (!Number.isFinite(value) || value <= 0) throw new Error('间隔必须是大于 0 的数字。');
  const every = Math.round(value * UNIT_MS[draft.everyUnit]);
  if (every < 60_000) throw new Error('间隔不能小于 1 分钟（避免高频空转）。');
  return every;
}

function resolveWorkingFolder(draft: MobileScheduleDraft): string | null {
  const workingFolder = draft.workingFolder.trim();
  if (workingFolder.length === 0) return null;
  if (!(workingFolder.startsWith('/') || /^[A-Za-z]:[\\/]/.test(workingFolder))) {
    throw new Error('工作区路径必须是绝对路径（以 / 或盘符开头）。');
  }
  return workingFolder;
}

function resolveDeliveryTarget(draft: MobileScheduleDraft): string {
  const target = draft.deliveryTarget.trim();
  if (draft.deliveryMode === 'session' && target.length === 0) {
    throw new Error('选择「投递到指定会话」时必须填写目标会话 id。');
  }
  return target;
}

export function buildCreateCronJobInput(
  draft: MobileScheduleDraft,
  nowMs: number = Date.now(),
): CreateCronJobInput {
  const { name, prompt, tz } = validateBaseDraft(draft);
  const deliveryMode = draft.deliveryMode;
  if (deliveryMode === 'channel') {
    throw new Error('新建定时任务不支持直接选择渠道投递。');
  }
  const deliveryTarget = resolveDeliveryTarget(draft);
  const workingFolder = resolveWorkingFolder(draft);

  const base = {
    delivery_mode: deliveryMode,
    ...(deliveryMode === 'session' ? { delivery_target: deliveryTarget } : {}),
    enabled: true,
    name,
    prompt,
    schedule_tz: tz,
    working_folder: workingFolder,
  };

  if (draft.kind === 'cron') {
    return { ...base, schedule_expr: resolveCronExpr(draft), schedule_kind: 'cron' };
  }

  if (draft.kind === 'every') {
    return { ...base, schedule_every: resolveEveryMs(draft), schedule_kind: 'every' };
  }

  const at = parseLocalDateTimeToEpochMs(draft.atLocal);
  if (at === null) throw new Error('请按 YYYY-MM-DD HH:mm 填写一次性触发时间。');
  if (at <= nowMs) throw new Error('一次性触发时间必须是未来时间。');
  return { ...base, schedule_at: at, schedule_kind: 'at' };
}

/**
 * 构建 `PATCH /cron/jobs/:id` 的局部更新载荷。
 *
 * 只提交与原始记录相比有变化的字段：这样表单没有暴露的字段（agent_id / model /
 * working_folder / session_id / plugin_id / plugin_chat_id 等）会被服务端原样保留；
 * 渠道任务未切换投递方式时也不会把 `delivery_mode: channel` 改坏；已过期的一次性
 * 任务仅改名/启停时不会触发网关的「未来时间」校验。
 */
export function buildUpdateCronJobInput(
  draft: MobileScheduleDraft,
  job: CronJobRecord,
  nowMs: number = Date.now(),
): MobileScheduleUpdateInput {
  const { name, prompt, tz } = validateBaseDraft(draft);
  const patch: MobileScheduleUpdateInput = {};

  if (name !== job.name) patch.name = name;
  if (prompt !== job.prompt) patch.prompt = prompt;
  if (tz !== job.schedule_tz) patch.schedule_tz = tz;
  const rawWorkingFolder = draft.workingFolder.trim();
  const originalWorkingFolder =
    typeof job['working_folder'] === 'string' ? job['working_folder'].trim() || null : null;
  const workingFolder = rawWorkingFolder.length > 0 ? rawWorkingFolder : null;
  if (workingFolder !== originalWorkingFolder) {
    // 只在工作区实际变化时校验：历史任务的旧值若不合规，不应阻塞改名/改调度。
    resolveWorkingFolder(draft);
    patch.working_folder = workingFolder;
  }

  const kindChanged = draft.kind !== job.schedule_kind;
  if (kindChanged) patch.schedule_kind = draft.kind;

  if (draft.kind === 'cron') {
    const expr = resolveCronExpr(draft);
    if (kindChanged || expr !== job.schedule_expr) patch.schedule_expr = expr;
    if (kindChanged) {
      patch.schedule_at = null;
      patch.schedule_every = null;
    }
  } else if (draft.kind === 'every') {
    const every = resolveEveryMs(draft);
    if (kindChanged || every !== job.schedule_every) patch.schedule_every = every;
    if (kindChanged) {
      patch.schedule_at = null;
      patch.schedule_expr = null;
    }
  } else {
    const originalAtLocal =
      job.schedule_at !== null ? formatEpochMsToLocalDateTime(job.schedule_at) : null;
    const atChanged = kindChanged || draft.atLocal.trim() !== originalAtLocal;
    if (atChanged) {
      const at = parseLocalDateTimeToEpochMs(draft.atLocal);
      if (at === null) throw new Error('请按 YYYY-MM-DD HH:mm 填写一次性触发时间。');
      if (at <= nowMs) throw new Error('一次性触发时间必须是未来时间。');
      patch.schedule_at = at;
    }
    if (kindChanged) {
      patch.schedule_every = null;
      patch.schedule_expr = null;
    }
  }

  if (draft.deliveryMode === 'channel') {
    if (job.delivery_mode !== 'channel') {
      throw new Error('当前任务不支持渠道投递。');
    }
    // 渠道投递由渠道配置维护：保持原值，不发送 delivery_mode / delivery_target。
  } else {
    const mode = draft.deliveryMode;
    const target = resolveDeliveryTarget(draft);
    if (mode !== job.delivery_mode) patch.delivery_mode = mode;
    if (mode === 'session') {
      if (mode !== job.delivery_mode || target !== (job.delivery_target ?? '')) {
        patch.delivery_target = target;
      }
    } else if (mode !== job.delivery_mode && job.delivery_target !== null) {
      patch.delivery_target = null;
    }
  }

  if (draft.enabled !== job.enabled) patch.enabled = draft.enabled;
  if (draft.deleteAfterRun !== job.delete_after_run) {
    patch.delete_after_run = draft.deleteAfterRun;
  }

  return patch;
}
