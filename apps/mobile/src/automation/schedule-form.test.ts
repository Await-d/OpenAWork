import { describe, expect, it } from 'vitest';
import type { CronJobRecord } from '@openAwork/web-client';
import {
  buildCreateCronJobInput,
  buildUpdateCronJobInput,
  emptyMobileScheduleDraft,
  formatEpochMsToLocalDateTime,
  parseLocalDateTimeToEpochMs,
  resolveLocalTimeZone,
  scheduleDraftFromJob,
  splitEveryDuration,
  type MobileScheduleDraft,
} from './schedule-form';

const NOW = Date.parse('2026-12-19T10:00:00Z');

function draft(overrides: Partial<MobileScheduleDraft> = {}): MobileScheduleDraft {
  return {
    ...emptyMobileScheduleDraft(),
    name: ' 每日同步 ',
    prompt: ' 汇总今日变更 ',
    tz: 'Asia/Shanghai',
    ...overrides,
  };
}

function job(overrides: Partial<CronJobRecord> = {}): CronJobRecord {
  return {
    id: 'job-1',
    name: '每日同步',
    schedule_kind: 'cron',
    schedule_at: null,
    schedule_every: null,
    schedule_expr: '0 9 * * *',
    schedule_tz: 'Asia/Shanghai',
    prompt: '汇总今日变更',
    enabled: true,
    delete_after_run: false,
    delivery_mode: 'desktop',
    delivery_target: null,
    last_fired_at: null,
    fire_count: 0,
    scheduleKind: 'cron',
    scheduleDisplay: '每天 09:00',
    status: 'enabled',
    running: false,
    fireCount: 0,
    lastFiredAt: null,
    nextFireAt: null,
    lastExecution: null,
    ...overrides,
  } as CronJobRecord;
}

describe('resolveLocalTimeZone', () => {
  it('返回非空时区', () => {
    expect(resolveLocalTimeZone().length).toBeGreaterThan(0);
  });
});

describe('parseLocalDateTimeToEpochMs', () => {
  it('解析本地时间并拒绝非法日期', () => {
    const parsed = parseLocalDateTimeToEpochMs('2026-12-20 09:30');
    expect(parsed).not.toBeNull();
    expect(new Date(parsed!).getHours()).toBe(9);
    expect(new Date(parsed!).getMinutes()).toBe(30);
    expect(parseLocalDateTimeToEpochMs('2026-02-30 09:30')).toBeNull();
    expect(parseLocalDateTimeToEpochMs('not-a-date')).toBeNull();
  });
});

describe('formatEpochMsToLocalDateTime / splitEveryDuration', () => {
  it('epoch 毫秒与本地表单时间可逆', () => {
    const ms = new Date(2026, 11, 20, 9, 30, 0, 0).getTime();
    expect(formatEpochMsToLocalDateTime(ms)).toBe('2026-12-20 09:30');
    expect(parseLocalDateTimeToEpochMs(formatEpochMsToLocalDateTime(ms))).toBe(ms);
    expect(formatEpochMsToLocalDateTime(Number.NaN)).toBe('');
  });

  it('间隔毫秒优先拆成可整除的最大单位', () => {
    expect(splitEveryDuration(2 * 86_400_000)).toEqual({ everyValue: '2', everyUnit: 'days' });
    expect(splitEveryDuration(2 * 3_600_000)).toEqual({ everyValue: '2', everyUnit: 'hours' });
    expect(splitEveryDuration(90_000)).toEqual({ everyValue: '1.5', everyUnit: 'minutes' });
    expect(splitEveryDuration(null)).toEqual({ everyValue: '30', everyUnit: 'minutes' });
  });
});

describe('buildCreateCronJobInput', () => {
  it('cron 模式裁剪字段并默认投递 desktop', () => {
    expect(buildCreateCronJobInput(draft(), NOW)).toEqual({
      delivery_mode: 'desktop',
      enabled: true,
      name: '每日同步',
      prompt: '汇总今日变更',
      schedule_expr: '0 9 * * *',
      schedule_kind: 'cron',
      schedule_tz: 'Asia/Shanghai',
      working_folder: null,
    });
  });

  it('校验名称、提示词与 cron 段数', () => {
    expect(() => buildCreateCronJobInput(draft({ name: ' ' }), NOW)).toThrow(/任务名称/);
    expect(() => buildCreateCronJobInput(draft({ prompt: '' }), NOW)).toThrow(/任务提示词/);
    expect(() => buildCreateCronJobInput(draft({ cronExpr: '* * * *' }), NOW)).toThrow(/5 段/);
  });

  it('every 模式换算毫秒并拒绝小于 1 分钟', () => {
    expect(
      buildCreateCronJobInput(draft({ kind: 'every', everyValue: '2', everyUnit: 'hours' }), NOW),
    ).toMatchObject({ schedule_every: 7_200_000, schedule_kind: 'every' });
    expect(() =>
      buildCreateCronJobInput(
        draft({ kind: 'every', everyValue: '0.5', everyUnit: 'minutes' }),
        NOW,
      ),
    ).toThrow(/不能小于 1 分钟/);
  });

  it('at 模式要求未来时间', () => {
    const input = buildCreateCronJobInput(draft({ kind: 'at', atLocal: '2099-01-01 08:00' }), NOW);
    expect(input.schedule_kind).toBe('at');
    expect(typeof input.schedule_at).toBe('number');
    expect(() =>
      buildCreateCronJobInput(draft({ kind: 'at', atLocal: '2000-01-01 08:00' }), NOW),
    ).toThrow(/未来时间/);
    expect(() => buildCreateCronJobInput(draft({ kind: 'at', atLocal: '' }), NOW)).toThrow(
      /YYYY-MM-DD HH:mm/,
    );
  });

  it('session 投递必须提供目标会话', () => {
    expect(() => buildCreateCronJobInput(draft({ deliveryMode: 'session' }), NOW)).toThrow(
      /目标会话/,
    );
    expect(
      buildCreateCronJobInput(
        draft({ deliveryMode: 'session', deliveryTarget: ' session-1 ' }),
        NOW,
      ),
    ).toMatchObject({ delivery_mode: 'session', delivery_target: 'session-1' });
  });

  it('工作区：创建携带 working_folder，编辑按变化写回，相对路径拒绝', () => {
    expect(
      buildCreateCronJobInput(draft({ workingFolder: ' /workspace/demo ' }), NOW).working_folder,
    ).toBe('/workspace/demo');
    expect(() => buildCreateCronJobInput(draft({ workingFolder: 'relative/path' }), NOW)).toThrow(
      /绝对路径/,
    );

    const original = job({ working_folder: '/workspace/old' });
    expect(
      buildUpdateCronJobInput(draft({ workingFolder: '/workspace/old' }), original, NOW),
    ).toEqual({});
    expect(
      buildUpdateCronJobInput(draft({ workingFolder: '/workspace/new' }), original, NOW),
    ).toMatchObject({ working_folder: '/workspace/new' });
  });

  it('新建模式拒绝渠道投递', () => {
    expect(() => buildCreateCronJobInput(draft({ deliveryMode: 'channel' }), NOW)).toThrow(
      /渠道投递/,
    );
  });
});

describe('scheduleDraftFromJob', () => {
  it('回填 cron 任务全部可编辑字段', () => {
    expect(
      scheduleDraftFromJob(
        job({
          delete_after_run: true,
          delivery_mode: 'session',
          delivery_target: 'session-9',
          enabled: false,
        }),
      ),
    ).toMatchObject({
      atLocal: '',
      cronExpr: '0 9 * * *',
      deleteAfterRun: true,
      deliveryMode: 'session',
      deliveryTarget: 'session-9',
      enabled: false,
      kind: 'cron',
      name: '每日同步',
      prompt: '汇总今日变更',
      tz: 'Asia/Shanghai',
    });
  });

  it('回填 every 与 at 任务并保留 channel 投递', () => {
    expect(
      scheduleDraftFromJob(
        job({ schedule_kind: 'every', schedule_every: 7_200_000, schedule_expr: null }),
      ),
    ).toMatchObject({ everyUnit: 'hours', everyValue: '2', kind: 'every' });

    const atMs = new Date(2026, 11, 20, 9, 30, 0, 0).getTime();
    expect(
      scheduleDraftFromJob(
        job({
          schedule_kind: 'at',
          schedule_at: atMs,
          schedule_expr: null,
          delivery_mode: 'channel',
        }),
      ),
    ).toMatchObject({
      atLocal: '2026-12-20 09:30',
      deliveryMode: 'channel',
      kind: 'at',
    });
  });
});

describe('buildUpdateCronJobInput', () => {
  it('无改动时返回空 patch', () => {
    const original = job();
    expect(buildUpdateCronJobInput(scheduleDraftFromJob(original), original, NOW)).toEqual({});
  });

  it('只提交变化的字段并保留未编辑的 metadata 类字段', () => {
    const original = job();
    const patch = buildUpdateCronJobInput(
      draft({
        name: ' 新名称 ',
        prompt: ' 新提示词 ',
        tz: 'UTC',
        enabled: false,
        deleteAfterRun: true,
      }),
      original,
      NOW,
    );
    expect(patch).toEqual({
      delete_after_run: true,
      enabled: false,
      name: '新名称',
      prompt: '新提示词',
      schedule_tz: 'UTC',
    });
  });

  it('切换调度类型时清理旧类型字段并写入新字段', () => {
    const original = job();
    expect(
      buildUpdateCronJobInput(
        draft({ kind: 'every', everyValue: '2', everyUnit: 'hours' }),
        original,
        NOW,
      ),
    ).toEqual({
      schedule_at: null,
      schedule_every: 7_200_000,
      schedule_expr: null,
      schedule_kind: 'every',
    });

    const futureMs = new Date(2099, 0, 1, 8, 0, 0, 0).getTime();
    expect(
      buildUpdateCronJobInput(draft({ kind: 'at', atLocal: '2099-01-01 08:00' }), original, NOW),
    ).toEqual({
      schedule_at: futureMs,
      schedule_every: null,
      schedule_expr: null,
      schedule_kind: 'at',
    });
  });

  it('已过期的一次性任务仅改名不触发未来时间校验，改时间则校验', () => {
    const oldAt = new Date(2000, 0, 1, 8, 0, 0, 0).getTime();
    const original = job({
      schedule_kind: 'at',
      schedule_at: oldAt,
      schedule_expr: null,
    });
    const prefilled = scheduleDraftFromJob(original);
    expect(buildUpdateCronJobInput({ ...prefilled, name: '新名' }, original, NOW)).toEqual({
      name: '新名',
    });
    expect(() =>
      buildUpdateCronJobInput({ ...prefilled, atLocal: '2000-01-02 08:00' }, original, NOW),
    ).toThrow(/未来时间/);
  });

  it('投递方式变化时按语义提交目标会话字段', () => {
    const desktop = job();
    expect(
      buildUpdateCronJobInput(
        draft({ deliveryMode: 'session', deliveryTarget: ' session-1 ' }),
        desktop,
        NOW,
      ),
    ).toEqual({ delivery_mode: 'session', delivery_target: 'session-1' });

    const session = job({ delivery_mode: 'session', delivery_target: 'session-1' });
    expect(
      buildUpdateCronJobInput(
        { ...scheduleDraftFromJob(session), deliveryMode: 'none' },
        session,
        NOW,
      ),
    ).toEqual({ delivery_mode: 'none', delivery_target: null });
  });

  it('渠道任务未切换投递时保持 channel 不发送投递字段', () => {
    const channel = job({ delivery_mode: 'channel', delivery_target: null });
    const prefilled = scheduleDraftFromJob(channel);
    expect(prefilled.deliveryMode).toBe('channel');
    expect(buildUpdateCronJobInput({ ...prefilled, name: '改名' }, channel, NOW)).toEqual({
      name: '改名',
    });
  });

  it('校验必填字段、cron 段数与 session 目标', () => {
    const original = job();
    expect(() => buildUpdateCronJobInput(draft({ name: ' ' }), original, NOW)).toThrow(/任务名称/);
    expect(() => buildUpdateCronJobInput(draft({ prompt: ' ' }), original, NOW)).toThrow(
      /任务提示词/,
    );
    expect(() => buildUpdateCronJobInput(draft({ cronExpr: '* * * *' }), original, NOW)).toThrow(
      /5 段/,
    );
    expect(() =>
      buildUpdateCronJobInput(
        draft({ deliveryMode: 'session', deliveryTarget: ' ' }),
        original,
        NOW,
      ),
    ).toThrow(/目标会话/);
  });
});
