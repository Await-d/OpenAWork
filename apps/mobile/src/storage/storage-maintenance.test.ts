import { describe, expect, it } from 'vitest';
import {
  ADMIN_ONLY_PRUNE_MESSAGE,
  DEFAULT_PRUNE_DAYS,
  formatPruneCount,
  formatStorageBytes,
  formatStorageTimestamp,
  formatTableUsageRatio,
  describePruneRunNotice,
  describeStorageError,
  totalPruneCount,
  validatePruneDays,
} from './storage-maintenance';

describe('formatStorageBytes', () => {
  it('零与非法值都收敛成 0 B', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(-1)).toBe('0 B');
    expect(formatStorageBytes(Number.NaN)).toBe('0 B');
    expect(formatStorageBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });

  it('字节单位不加小数', () => {
    expect(formatStorageBytes(1)).toBe('1 B');
    expect(formatStorageBytes(999)).toBe('999 B');
  });

  it('超过 100 的数值舍弃小数', () => {
    expect(formatStorageBytes(1024)).toBe('1.0 KB');
    expect(formatStorageBytes(1536)).toBe('1.5 KB');
    expect(formatStorageBytes(120 * 1024)).toBe('120 KB');
  });

  it('按 1024 进制逐级换算且超出 TB 仍以 TB 计', () => {
    expect(formatStorageBytes(3 * 1024 ** 2)).toBe('3.0 MB');
    expect(formatStorageBytes(10.2 * 1024 ** 3)).toBe('10.2 GB');
    expect(formatStorageBytes(2 * 1024 ** 4)).toBe('2.0 TB');
    expect(formatStorageBytes(2048 * 1024 ** 4)).toBe('2048 TB');
  });
});

describe('validatePruneDays', () => {
  it('接受 3–365 的整数并裁剪首尾空白', () => {
    expect(validatePruneDays('30')).toEqual({ ok: true, days: 30 });
    expect(validatePruneDays(' 7 ')).toEqual({ ok: true, days: 7 });
    expect(validatePruneDays('3')).toEqual({ ok: true, days: 3 });
    expect(validatePruneDays('365')).toEqual({ ok: true, days: 365 });
    expect(validatePruneDays(DEFAULT_PRUNE_DAYS)).toEqual({ ok: true, days: 30 });
  });

  it('拒绝空值、越界与非法格式', () => {
    for (const input of ['', '   ', '2', '366', '3.5', '-5', 'abc', '1e2', '+7']) {
      const result = validatePruneDays(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('3–365');
    }
  });

  it('空字符串给出更直接的输入提示', () => {
    const result = validatePruneDays('');
    expect(result).toEqual({ ok: false, error: '请输入保留天数（3–365 的整数）' });
  });

  it('拒绝非整数 number 输入', () => {
    expect(validatePruneDays(30.5).ok).toBe(false);
    expect(validatePruneDays(Number.NaN).ok).toBe(false);
  });
});

describe('prune count helpers', () => {
  const counts = { sessionRunEvents: 120, sessionEntries: 30, sessionSnapshots: 5 };

  it('汇总三张表计数', () => {
    expect(totalPruneCount(counts)).toBe(155);
  });

  it('截断标记以 + 显示', () => {
    expect(formatPruneCount(120, false)).toBe('120 行');
    expect(formatPruneCount(120, true)).toBe('120+ 行');
    expect(formatPruneCount(Number.NaN, false)).toBe('0 行');
  });

  it('执行结果文案区分是否触到单次上限', () => {
    expect(describePruneRunNotice({ ...counts, exhausted: false })).toBe('已删除 155 行过程明细。');
    expect(describePruneRunNotice({ ...counts, exhausted: true })).toContain('触到单次上限');
    expect(describePruneRunNotice({ ...counts, exhausted: true })).toContain('请再执行一次');
  });
});

describe('describeStorageError', () => {
  it('403 优先返回网关的管理员权限文案', () => {
    const error = {
      status: 403,
      message: '执行历史明细清理 failed: 403',
      data: { error: ADMIN_ONLY_PRUNE_MESSAGE },
    };
    expect(describeStorageError(error, 'fallback')).toBe(ADMIN_ONLY_PRUNE_MESSAGE);
  });

  it('403 缺少响应体时仍回落到管理员权限文案', () => {
    const error = { status: 403, message: '执行历史明细清理 failed: 403' };
    expect(describeStorageError(error, 'fallback')).toBe(ADMIN_ONLY_PRUNE_MESSAGE);
  });

  it('403 的其它文案若不涉及管理员也会收敛为管理员提示', () => {
    const error = { status: 403, data: { error: 'Forbidden' } };
    expect(describeStorageError(error, 'fallback')).toBe(ADMIN_ONLY_PRUNE_MESSAGE);
  });

  it('读取响应体里的 error 字段（409 并发清理）', () => {
    const error = {
      status: 409,
      message: '执行历史明细清理 failed: 409',
      data: { error: '已有一轮裁剪正在执行，请稍后再试。' },
    };
    expect(describeStorageError(error, 'fallback')).toBe('已有一轮裁剪正在执行，请稍后再试。');
  });

  it('优先使用 serverMessage 与嵌套 message', () => {
    expect(
      describeStorageError(
        { status: 500, serverMessage: '服务端原因', message: 'raw' },
        'fallback',
      ),
    ).toBe('服务端原因');
    expect(
      describeStorageError({ status: 500, data: { data: { message: '嵌套原因' } } }, 'fallback'),
    ).toBe('嵌套原因');
  });

  it('普通 Error / 字符串 / 未知值都安全回落', () => {
    expect(describeStorageError(new Error('网络请求失败'), 'fallback')).toBe('网络请求失败');
    expect(describeStorageError('文本错误', 'fallback')).toBe('文本错误');
    expect(describeStorageError(null, 'fallback')).toBe('fallback');
    expect(describeStorageError({}, 'fallback')).toBe('fallback');
  });
});

describe('formatTableUsageRatio', () => {
  it('零值与非法值返回 0', () => {
    expect(formatTableUsageRatio(0, 100)).toBe(0);
    expect(formatTableUsageRatio(10, 0)).toBe(0);
    expect(formatTableUsageRatio(Number.NaN, 100)).toBe(0);
  });

  it('小表至少保留 2% 可见宽度，超出的部分夹到 100%', () => {
    expect(formatTableUsageRatio(1, 100)).toBe(2);
    expect(formatTableUsageRatio(50, 100)).toBe(50);
    expect(formatTableUsageRatio(100, 100)).toBe(100);
    expect(formatTableUsageRatio(150, 100)).toBe(100);
  });
});

describe('formatStorageTimestamp', () => {
  it('空值与非法时间戳返回 null', () => {
    expect(formatStorageTimestamp(null)).toBeNull();
    expect(formatStorageTimestamp(0)).toBeNull();
    expect(formatStorageTimestamp(-1)).toBeNull();
    expect(formatStorageTimestamp(Number.NaN)).toBeNull();
  });

  it('有效时间戳返回可读字符串', () => {
    const formatted = formatStorageTimestamp(Date.UTC(2026, 11, 19, 8, 0, 0));
    expect(formatted).not.toBeNull();
    expect(typeof formatted).toBe('string');
  });
});
