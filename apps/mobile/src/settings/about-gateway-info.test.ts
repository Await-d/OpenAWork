import { describe, expect, it } from 'vitest';
import {
  extractGatewayVersionInfo,
  extractTelemetryConsent,
  formatVersionCheckedAt,
  resolveTelemetryToggle,
  telemetryConsentLabel,
} from './about-gateway-info';

describe('extractGatewayVersionInfo', () => {
  it('解析网关 /settings/version 的实际响应', () => {
    expect(
      extractGatewayVersionInfo({
        currentVersion: '1.3.7',
        latestVersion: '1.4.0',
        updateAvailable: true,
        checkError: null,
        checkedAt: '2026-12-19T08:00:00.000Z',
        channel: 'preview',
        source: 'github-api',
      }),
    ).toEqual({
      currentVersion: '1.3.7',
      latestVersion: '1.4.0',
      updateAvailable: true,
      checkError: null,
      checkedAt: '2026-12-19T08:00:00.000Z',
      channel: 'preview',
      source: 'github-api',
      commit: null,
      build: null,
    });
  });

  it('兼容 version / commit / build / gitHash 等别名字段并 trim', () => {
    expect(
      extractGatewayVersionInfo({
        version: ' 2.0.0 ',
        latest: '2.1.0',
        commit: ' abc123 ',
        buildVersion: ' 20261219 ',
        error: '检查失败',
        updatedAt: ' 2026-12-19 ',
      }),
    ).toMatchObject({
      currentVersion: '2.0.0',
      latestVersion: '2.1.0',
      commit: 'abc123',
      build: '20261219',
      checkError: '检查失败',
      checkedAt: '2026-12-19',
      updateAvailable: false,
    });
  });

  it('字段缺失或类型异常时返回安全空值', () => {
    expect(extractGatewayVersionInfo({})).toEqual({
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
      checkError: null,
      checkedAt: null,
      channel: null,
      source: null,
      commit: null,
      build: null,
    });
    expect(
      extractGatewayVersionInfo({
        currentVersion: 123,
        updateAvailable: 'yes',
        latestVersion: '   ',
      }),
    ).toMatchObject({
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it('非对象响应返回 null', () => {
    expect(extractGatewayVersionInfo(null)).toBeNull();
    expect(extractGatewayVersionInfo('oops')).toBeNull();
    expect(extractGatewayVersionInfo([])).toBeNull();
  });
});

describe('extractTelemetryConsent', () => {
  it('解析 accepted / declined 与 updatedAt', () => {
    expect(
      extractTelemetryConsent({ status: 'accepted', updatedAt: '2026-12-19T08:00:00.000Z' }),
    ).toEqual({ status: 'accepted', updatedAt: '2026-12-19T08:00:00.000Z' });
    expect(extractTelemetryConsent({ status: 'declined', updatedAt: null })).toEqual({
      status: 'declined',
      updatedAt: null,
    });
  });

  it('null / 缺失 / 未知状态统一归一化为 unset', () => {
    expect(extractTelemetryConsent({ status: null, updatedAt: null })).toEqual({
      status: 'unset',
      updatedAt: null,
    });
    expect(extractTelemetryConsent({})).toEqual({ status: 'unset', updatedAt: null });
    expect(extractTelemetryConsent({ status: 'maybe' })).toEqual({
      status: 'unset',
      updatedAt: null,
    });
  });

  it('兼容 consent 包装对象，非对象返回 null', () => {
    expect(
      extractTelemetryConsent({
        consent: { status: 'accepted', updatedAt: ' 2026-12-19 ' },
      }),
    ).toEqual({ status: 'accepted', updatedAt: '2026-12-19' });
    expect(extractTelemetryConsent(null)).toBeNull();
    expect(extractTelemetryConsent([])).toBeNull();
  });
});

describe('telemetry consent labels & toggles', () => {
  it('状态文案', () => {
    expect(telemetryConsentLabel('accepted')).toBe('已同意');
    expect(telemetryConsentLabel('declined')).toBe('已拒绝');
    expect(telemetryConsentLabel('unset')).toBe('未设置');
  });

  it('已同意时切换为拒绝，其余情况切换为同意', () => {
    expect(resolveTelemetryToggle('accepted')).toMatchObject({
      label: '拒绝遥测',
      nextStatus: 'declined',
    });
    expect(resolveTelemetryToggle('declined')).toMatchObject({
      label: '同意遥测',
      nextStatus: 'accepted',
    });
    expect(resolveTelemetryToggle('unset')).toMatchObject({
      label: '同意遥测',
      nextStatus: 'accepted',
    });
  });
});

describe('formatVersionCheckedAt', () => {
  it('空值显示破折号，非法字符串原样返回', () => {
    expect(formatVersionCheckedAt(null)).toBe('—');
    expect(formatVersionCheckedAt('not-a-date')).toBe('not-a-date');
  });

  it('合法 ISO 时间格式化为可读文本', () => {
    const formatted = formatVersionCheckedAt('2026-12-19T08:00:00.000Z');
    expect(formatted).not.toBe('—');
    expect(formatted).not.toBe('2026-12-19T08:00:00.000Z');
  });
});
