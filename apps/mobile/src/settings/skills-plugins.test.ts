import { describe, expect, it } from 'vitest';
import {
  buildPluginSettingsPayload,
  parseInstalledSkills,
  parsePluginSettings,
} from './skills-plugins';

describe('parseInstalledSkills', () => {
  it('从 manifest 提取展示名与描述，并保留启停状态', () => {
    const views = parseInstalledSkills({
      skills: [
        {
          skillId: 'openawork/git-master',
          sourceId: 'builtin',
          enabled: false,
          manifest: {
            displayName: 'Git Master',
            name: 'git-master',
            description: '提交与分支操作指南',
          },
        },
      ],
    });
    expect(views).toEqual([
      {
        description: '提交与分支操作指南',
        enabled: false,
        name: 'Git Master',
        skillId: 'openawork/git-master',
        sourceId: 'builtin',
      },
    ]);
  });

  it('缺少 manifest 名称时回退到 skillId，描述回退到来源', () => {
    const views = parseInstalledSkills([
      { skillId: 'custom/skill', sourceId: 'github:foo/bar', manifest: {} },
    ]);
    expect(views).toEqual([
      {
        description: '来源：github:foo/bar',
        enabled: true,
        name: 'custom/skill',
        skillId: 'custom/skill',
        sourceId: 'github:foo/bar',
      },
    ]);
  });

  it('跳过缺少标识的脏条目，非对象输入返回空列表', () => {
    expect(
      parseInstalledSkills({
        skills: [null, { manifest: {} }, { id: 'legacy-skill', enabled: true }],
      }),
    ).toEqual([
      {
        description: '已安装技能',
        enabled: true,
        name: 'legacy-skill',
        skillId: 'legacy-skill',
        sourceId: '',
      },
    ]);
    expect(parseInstalledSkills(null)).toEqual([]);
  });
});

describe('plugin settings', () => {
  it('默认三个内置插件均为关闭，并展示图片模型源', () => {
    expect(parsePluginSettings({})).toEqual([
      {
        description: 'imageGeneration 插件',
        enabled: false,
        key: 'imageGeneration',
        label: '图片生成',
      },
      {
        description: 'desktopControl 插件',
        enabled: false,
        key: 'desktopControl',
        label: '桌面控制',
      },
      {
        description: 'desktopAutomation 插件',
        enabled: false,
        key: 'desktopAutomation',
        label: '桌面自动化',
      },
    ]);

    const withModelSource = parsePluginSettings({
      imageGeneration: { enabled: true, modelSource: 'dedicated' },
    });
    expect(withModelSource[0]).toEqual({
      description: 'imageGeneration 插件 · 模型源：dedicated',
      enabled: true,
      key: 'imageGeneration',
      label: '图片生成',
    });
  });

  it('切换开关时保留其它插件与图片模型源，并丢弃未知键', () => {
    const payload = buildPluginSettingsPayload(
      {
        imageGeneration: { enabled: true, modelSource: 'dedicated', dedicatedProviderId: 'openai' },
        desktopControl: { enabled: false },
        unknownKey: { enabled: true },
      },
      'desktopControl',
      true,
    );
    expect(payload).toEqual({
      imageGeneration: { enabled: true, modelSource: 'dedicated', dedicatedProviderId: 'openai' },
      desktopControl: { enabled: true },
    });
  });

  it('目标插件不存在时创建只含 enabled 的配置', () => {
    expect(buildPluginSettingsPayload({}, 'desktopAutomation', true)).toEqual({
      desktopAutomation: { enabled: true },
    });
  });
});
