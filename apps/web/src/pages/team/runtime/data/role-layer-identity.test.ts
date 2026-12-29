/**
 * role-layer-identity 单测：覆盖 5 权威层 + user/tester + 未知回退 + tag 格式化。
 */

import { describe, expect, it } from 'vitest';
import {
  formatRoleLayerTag,
  getRoleLayerIdentity,
  getRoleLayerIdentityFromAgentId,
  resolveRoleLayerFromAgentId,
} from './role-layer-identity.js';

describe('getRoleLayerIdentity', () => {
  it('5 个权威层都映射到带代号的身份', () => {
    expect(getRoleLayerIdentity('reception').code).toBe('b');
    expect(getRoleLayerIdentity('pm1').code).toBe('c');
    expect(getRoleLayerIdentity('pm2').code).toBe('d');
    expect(getRoleLayerIdentity('executor').code).toBe('e');
    expect(getRoleLayerIdentity('reviewer').code).toBe('g');
  });

  it('每层都有非空 label / short / color / icon / initials', () => {
    for (const layer of ['reception', 'pm1', 'pm2', 'executor', 'reviewer']) {
      const id = getRoleLayerIdentity(layer);
      expect(id.label).toBeTruthy();
      expect(id.short).toBeTruthy();
      expect(id.color).toMatch(/var\(--/);
      expect(id.icon).toBeTruthy();
      expect(id.initials).toBeTruthy();
    }
  });

  it('user / tester 有独立身份', () => {
    expect(getRoleLayerIdentity('user').short).toBe('你');
    expect(getRoleLayerIdentity('tester').short).toBe('测试');
    expect(getRoleLayerIdentityFromAgentId('user').short).toBe('你');
    expect(getRoleLayerIdentityFromAgentId('tester').short).toBe('测试');
  });

  it('各层级主配色互不重复（评审层不再与 PM2 的紫色撞色）', () => {
    const layers = ['reception', 'pm1', 'pm2', 'executor', 'tester', 'reviewer'];
    const colors = layers.map((layer) => getRoleLayerIdentity(layer).color);
    expect(new Set(colors).size).toBe(layers.length);
    // chart token 在各主题内互不重复，避免语义色在部分主题里撞成同色。
    for (const color of colors) {
      expect(color).toMatch(/^var\(--chart-\d+\)$/);
    }
    expect(getRoleLayerIdentity('reviewer').color).toBe('var(--chart-4)');
  });

  it('常见 team agentId 能反解到层级身份', () => {
    expect(getRoleLayerIdentityFromAgentId('interaction-agent').short).toBe('接待');
    expect(getRoleLayerIdentityFromAgentId('prometheus').short).toBe('规划');
    expect(getRoleLayerIdentityFromAgentId('plan').short).toBe('规划');
    expect(getRoleLayerIdentityFromAgentId('zeus').short).toBe('管控');
    expect(getRoleLayerIdentityFromAgentId('hephaestus').short).toBe('执行');
    expect(getRoleLayerIdentityFromAgentId('momus').short).toBe('评审');
    expect(getRoleLayerIdentityFromAgentId('atlas').short).toBe('评审');
    expect(getRoleLayerIdentityFromAgentId('librarian').short).toBe('接待');
    expect(getRoleLayerIdentityFromAgentId('metis').short).toBe('接待');
  });

  it('resolveRoleLayerFromAgentId 把具体 agentId 归一到层级 key', () => {
    expect(resolveRoleLayerFromAgentId('hephaestus')).toBe('executor');
    expect(resolveRoleLayerFromAgentId('atlas')).toBe('reviewer');
    expect(resolveRoleLayerFromAgentId('interaction-agent')).toBe('reception');
    expect(resolveRoleLayerFromAgentId('executor')).toBe('executor');
    expect(resolveRoleLayerFromAgentId('  ')).toBeNull();
    expect(resolveRoleLayerFromAgentId('mystery')).toBeNull();
    expect(resolveRoleLayerFromAgentId(undefined)).toBeNull();
  });

  it('null / undefined / 未知值回退到中性「团队」身份', () => {
    expect(getRoleLayerIdentity(null).short).toBe('团队');
    expect(getRoleLayerIdentity(undefined).short).toBe('团队');
    expect(getRoleLayerIdentity('mystery').short).toBe('团队');
    expect(getRoleLayerIdentity('mystery').code).toBeNull();
  });
});

describe('formatRoleLayerTag', () => {
  it('权威层返回中文短名（不暴露层代号）', () => {
    expect(formatRoleLayerTag('executor')).toBe('执行');
    expect(formatRoleLayerTag('reception')).toBe('接待');
  });

  it('无代号时只返回短名', () => {
    expect(formatRoleLayerTag('user')).toBe('你');
    expect(formatRoleLayerTag(null)).toBe('团队');
  });
});
