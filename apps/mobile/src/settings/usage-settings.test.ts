import { describe, expect, it } from 'vitest';
import type { UsageMonthlyRecord } from '@openAwork/web-client';
import {
  buildUsageExportCsv,
  buildUsageExportPayload,
  buildUsageExportShareContent,
  getLatestUsageRecord,
  hasUsageExportData,
  normalizeUsageMonthlyRecords,
  type UsageExportInput,
} from './usage-settings';

function record(month: string, input: Partial<UsageMonthlyRecord> = {}): UsageMonthlyRecord {
  return {
    month,
    totalCostUsd: 1,
    totalInputTokens: 100,
    totalOutputTokens: 50,
    totalCacheReadTokens: 10,
    totalCacheWriteTokens: 5,
    byProvider: {},
    ...input,
  };
}

const input: UsageExportInput = {
  records: [record('2026-10', { totalCostUsd: 2.5 }), record('2026-12', { totalCostUsd: 3.25 })],
  breakdown: {
    monthlyCostUsd: 3.25,
    breakdown: [{ modelName: 'gpt-4.1', inputCost: 1.25, outputCost: 2, totalCost: 3.25 }],
  },
  budgetUsd: 20,
};

describe('normalizeUsageMonthlyRecords', () => {
  it('按月份倒序排列并去除首尾空白', () => {
    const normalized = normalizeUsageMonthlyRecords([
      record('2026-10'),
      record(' 2026-12 '),
      record('2026-11'),
    ]);
    expect(normalized.map((item) => item.month)).toEqual(['2026-12', '2026-11', '2026-10']);
  });

  it('同月重复记录保留首条并跳过空月份', () => {
    const normalized = normalizeUsageMonthlyRecords([
      record('2026-12', { totalCostUsd: 1 }),
      record('2026-12', { totalCostUsd: 99 }),
      record('   '),
    ]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.totalCostUsd).toBe(1);
  });

  it('非法数值归零并清理非数值 byProvider 项', () => {
    const dirty = {
      ...record('2026-12'),
      totalCostUsd: Number.NaN,
      totalInputTokens: Number.POSITIVE_INFINITY,
      byProvider: { openai: 1.5, broken: 'x' },
    } as unknown as UsageMonthlyRecord;
    const normalized = normalizeUsageMonthlyRecords([dirty]);
    expect(normalized[0]).toMatchObject({
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 50,
      byProvider: { openai: 1.5 },
    });
  });
});

describe('getLatestUsageRecord 与 hasUsageExportData', () => {
  it('最新月份取排序后的第一条，而不是数组末项', () => {
    const latest = getLatestUsageRecord(input.records);
    expect(latest?.month).toBe('2026-12');
    expect(latest?.totalCostUsd).toBe(3.25);
  });

  it('空记录返回 null，无数据判定为 false', () => {
    expect(getLatestUsageRecord([])).toBeNull();
    expect(
      hasUsageExportData({
        records: [],
        breakdown: { monthlyCostUsd: 0, breakdown: [] },
        budgetUsd: 20,
      }),
    ).toBe(false);
    expect(hasUsageExportData(input)).toBe(true);
  });
});

describe('buildUsageExportCsv', () => {
  it('输出表头与按月份倒序的月度汇总', () => {
    const csv = buildUsageExportCsv(input.records);
    expect(csv.split('\n')).toEqual([
      'month,total_input_tokens,total_output_tokens,total_cache_read_tokens,total_cache_write_tokens,total_tokens,total_cost_usd',
      '2026-12,100,50,10,5,150,3.250000',
      '2026-10,100,50,10,5,150,2.500000',
    ]);
  });

  it('空记录只输出表头', () => {
    expect(buildUsageExportCsv([])).toBe(
      'month,total_input_tokens,total_output_tokens,total_cache_read_tokens,total_cache_write_tokens,total_tokens,total_cost_usd',
    );
  });

  it('含逗号或引号的月份字段按 CSV 规则转义', () => {
    const csv = buildUsageExportCsv([record('2026,"12')]);
    expect(csv.split('\n')[1]).toBe('"2026,""12",100,50,10,5,150,1.000000');
  });
});

describe('buildUsageExportPayload 与分享内容', () => {
  it('生成包含月度记录和本月拆分的结构化载荷', () => {
    const payload = buildUsageExportPayload(input, '2026-12-19T00:00:00.000Z');
    expect(payload).toEqual({
      format: 'openawork-usage-export',
      version: 1,
      exportedAt: '2026-12-19T00:00:00.000Z',
      budgetUsd: 20,
      monthlyRecords: [
        {
          month: '2026-12',
          totalInputTokens: 100,
          totalOutputTokens: 50,
          totalCacheReadTokens: 10,
          totalCacheWriteTokens: 5,
          totalTokens: 150,
          totalCostUsd: 3.25,
          byProvider: {},
        },
        {
          month: '2026-10',
          totalInputTokens: 100,
          totalOutputTokens: 50,
          totalCacheReadTokens: 10,
          totalCacheWriteTokens: 5,
          totalTokens: 150,
          totalCostUsd: 2.5,
          byProvider: {},
        },
      ],
      currentMonthBreakdown: {
        monthlyCostUsd: 3.25,
        items: [{ modelName: 'gpt-4.1', inputCost: 1.25, outputCost: 2, totalCost: 3.25 }],
      },
    });
  });

  it('CSV 与 JSON 分享内容携带正确标题与正文', () => {
    const csv = buildUsageExportShareContent(input, 'csv');
    expect(csv.title).toBe('OpenAWork 用量导出.csv');
    expect(csv.message).toContain('2026-12,100,50');

    const json = buildUsageExportShareContent(input, 'json', {
      exportedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(json.title).toBe('OpenAWork 用量导出.json');
    const parsed = JSON.parse(json.message) as { format: string; exportedAt: string };
    expect(parsed.format).toBe('openawork-usage-export');
    expect(parsed.exportedAt).toBe('2026-12-19T00:00:00.000Z');
  });
});
