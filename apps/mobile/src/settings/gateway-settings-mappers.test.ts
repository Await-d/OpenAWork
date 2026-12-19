import { describe, expect, it } from 'vitest';
import {
  buildPluginFeatureSettingsPayload,
  describeGatewayPluginStatus,
  extractDevLogs,
  extractFilePatterns,
  extractGatewayPlugins,
  extractInstalledSkills,
  extractPluginFeatureSettings,
  extractWorkers,
} from './gateway-settings-mappers';

describe('extractInstalledSkills', () => {
  it('从网关 InstalledSkillRecord 提取 manifest 名称与说明', () => {
    const skills = extractInstalledSkills({
      skills: [
        {
          skillId: 'code-review',
          sourceId: 'src-official',
          enabled: true,
          manifest: {
            displayName: '代码审阅',
            name: 'code-review-raw',
            description: 'diff 分析与建议',
            version: '1.2.0',
          },
        },
      ],
    });

    expect(skills).toEqual([
      {
        skillId: 'code-review',
        sourceId: 'src-official',
        name: '代码审阅',
        description: 'diff 分析与建议',
        version: '1.2.0',
        enabled: true,
      },
    ]);
  });

  it('缺少 displayName 时回落 name / skillId，并跳过无效条目', () => {
    const skills = extractInstalledSkills([
      null,
      { enabled: 0 },
      {
        skillId: 'plain',
        sourceId: 'src-a',
        enabled: 0,
        manifest: { name: 'plain-name' },
      },
    ]);

    expect(skills).toEqual([
      {
        skillId: 'plain',
        sourceId: 'src-a',
        name: 'plain-name',
        description: '',
        version: null,
        enabled: false,
      },
    ]);
  });

  it('接受旧字段 id / name / description / source', () => {
    const skills = extractInstalledSkills({
      items: [{ id: 'legacy', source: 'local', name: '旧技能', description: '旧描述' }],
    });
    expect(skills[0]).toMatchObject({
      skillId: 'legacy',
      sourceId: 'local',
      name: '旧技能',
      description: '旧描述',
      enabled: true,
    });
  });
});

describe('extractGatewayPlugins', () => {
  it('解析插件状态、installId 与受保护标记', () => {
    const plugins = extractGatewayPlugins({
      plugins: [
        {
          id: 'browser',
          source: '/data/plugins/browser',
          installId: 'browser',
          state: { status: 'active' },
          guarded: false,
        },
        {
          id: 'failed-one',
          state: { status: 'failed', error: 'entry missing' },
          guarded: true,
        },
        {
          id: 'weird',
          state: { status: 'unknown' },
          guarded: false,
        },
      ],
    });

    expect(plugins).toEqual([
      {
        id: 'browser',
        source: '/data/plugins/browser',
        installId: 'browser',
        status: 'active',
        error: null,
        guarded: false,
      },
      {
        id: 'failed-one',
        source: null,
        installId: null,
        status: 'failed',
        error: 'entry missing',
        guarded: true,
      },
      {
        id: 'weird',
        source: null,
        installId: null,
        status: 'failed',
        error: null,
        guarded: false,
      },
    ]);
  });

  it('描述状态文案', () => {
    expect(
      describeGatewayPluginStatus({
        id: 'a',
        source: null,
        installId: null,
        status: 'active',
        error: null,
        guarded: false,
      }),
    ).toBe('运行中');
    expect(
      describeGatewayPluginStatus({
        id: 'a',
        source: null,
        installId: null,
        status: 'failed',
        error: 'boom',
        guarded: false,
      }),
    ).toBe('失败：boom');
  });
});

describe('plugin feature settings', () => {
  it('提取已知开关并过滤未知字段', () => {
    expect(
      extractPluginFeatureSettings({
        imageGeneration: {
          enabled: true,
          modelSource: 'dedicated',
          dedicatedProviderId: 'p1',
          dedicatedModelId: 'm1',
          extra: 'drop-me',
        },
        desktopControl: { enabled: false },
        desktopAutomation: { enabled: 'yes' },
        unknownKey: { enabled: true },
      }),
    ).toEqual({
      imageGeneration: {
        enabled: true,
        modelSource: 'dedicated',
        dedicatedProviderId: 'p1',
        dedicatedModelId: 'm1',
      },
      desktopControl: { enabled: false },
      desktopAutomation: null,
    });
  });

  it('切换单个开关时保留其它能力与图片模型来源字段', () => {
    const current = extractPluginFeatureSettings({
      imageGeneration: {
        enabled: true,
        modelSource: 'dedicated',
        dedicatedProviderId: 'p1',
        dedicatedModelId: 'm1',
      },
      desktopControl: { enabled: false },
    });

    expect(buildPluginFeatureSettingsPayload(current, 'desktopControl', true)).toEqual({
      imageGeneration: {
        enabled: true,
        modelSource: 'dedicated',
        dedicatedProviderId: 'p1',
        dedicatedModelId: 'm1',
      },
      desktopControl: { enabled: true },
    });

    expect(buildPluginFeatureSettingsPayload(current, 'imageGeneration', false)).toMatchObject({
      imageGeneration: { enabled: false, modelSource: 'dedicated' },
      desktopControl: { enabled: false },
    });
  });

  it('当前未配置的开关也能首次启用', () => {
    const current = extractPluginFeatureSettings({});
    expect(buildPluginFeatureSettingsPayload(current, 'desktopAutomation', true)).toEqual({
      desktopAutomation: { enabled: true },
    });
  });
});

describe('extractFilePatterns / extractWorkers / extractDevLogs', () => {
  it('过滤非字符串与空规则', () => {
    expect(extractFilePatterns({ patterns: ['node_modules', '  ', 42, 'dist'] })).toEqual([
      'node_modules',
      'dist',
    ]);
    expect(extractFilePatterns(['a'])).toEqual(['a']);
    expect(extractFilePatterns(null)).toEqual([]);
  });

  it('workers 兼容包装与裸数组', () => {
    expect(extractWorkers({ workers: [{ id: 'w1' }] })).toEqual([{ id: 'w1' }]);
    expect(extractWorkers([{ id: 'w2' }])).toEqual([{ id: 'w2' }]);
    expect(extractWorkers(null)).toEqual([]);
  });

  it('规范化开发日志并跳过缺 id/消息的条目', () => {
    expect(
      extractDevLogs({
        logs: [
          {
            id: '1',
            level: 'error',
            message: '工具失败',
            toolName: 'grep',
            createdAt: '2026-12-19T10:00:00.000Z',
          },
          { id: '2', message: 'ok' },
          { id: '', message: 'missing id' },
        ],
      }),
    ).toEqual([
      {
        id: '1',
        level: 'error',
        message: '工具失败',
        toolName: 'grep',
        createdAt: '2026-12-19T10:00:00.000Z',
      },
      {
        id: '2',
        level: 'info',
        message: 'ok',
        toolName: 'unknown',
        createdAt: '',
      },
    ]);
  });
});
