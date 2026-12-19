import { describe, expect, it } from 'vitest';
import {
  appendSkillMarketItems,
  buildRegistrySourceInput,
  describeSkillSourceType,
  describeSkillTrust,
  filterLocalSkills,
  normalizeRegistrySourceUrl,
  parseLocalSkills,
  parseSkillDetailResponse,
  parseSkillRegistrySources,
  parseSkillSearchResponse,
} from './skill-market';

describe('parseSkillSearchResponse', () => {
  it('归一化市场条目、去重并保留总数', () => {
    const page = parseSkillSearchResponse({
      skills: [
        {
          id: 'openawork/git-master',
          displayName: 'Git Master',
          version: '1.2.0',
          description: '提交规范',
          category: 'development',
          tags: ['git', ' commit ', 42],
          author: 'OpenAWork',
          sourceId: 'github:Await-d/skills',
        },
        { id: 'builtin-skill', name: '内置技能', sourceId: 'builtin' },
        { id: 'openawork/git-master', displayName: '重复条目' },
        { name: '缺少标识' },
      ],
      total: 12,
    });
    expect(page.total).toBe(12);
    expect(page.skills).toEqual([
      {
        id: 'openawork/git-master',
        name: 'Git Master',
        version: '1.2.0',
        description: '提交规范',
        category: 'development',
        tags: ['git', 'commit'],
        author: 'OpenAWork',
        sourceId: 'github:Await-d/skills',
        installable: true,
      },
      {
        id: 'builtin-skill',
        name: '内置技能',
        version: '',
        description: '',
        category: 'other',
        tags: [],
        author: null,
        sourceId: 'builtin',
        installable: false,
      },
    ]);
  });

  it('缺失 total 时回退到条目数，非对象输入返回空页', () => {
    expect(parseSkillSearchResponse({ skills: [{ id: 'a' }] })).toEqual({
      skills: [
        {
          id: 'a',
          name: 'a',
          version: '',
          description: '',
          category: 'other',
          tags: [],
          author: null,
          sourceId: '',
          installable: true,
        },
      ],
      total: 1,
    });
    expect(parseSkillSearchResponse(null)).toEqual({ skills: [], total: 0 });
  });
});

describe('parseSkillDetailResponse', () => {
  it('读取 readme / 权限 / 协议字段', () => {
    expect(
      parseSkillDetailResponse({
        id: 'skill-a',
        name: 'Skill A',
        readme: '# README',
        permissions: ['fs.read', ''],
        license: 'MIT',
        changelog: 'init',
      }),
    ).toMatchObject({
      id: 'skill-a',
      name: 'Skill A',
      readme: '# README',
      permissions: ['fs.read'],
      license: 'MIT',
      changelog: 'init',
      installable: true,
    });
    expect(parseSkillDetailResponse({ name: 'missing id' })).toBeNull();
  });
});

describe('appendSkillMarketItems', () => {
  it('追加翻页结果时按 id 去重', () => {
    const base = parseSkillSearchResponse({ skills: [{ id: 'a' }, { id: 'b' }] }).skills;
    expect(appendSkillMarketItems(base, [...base, { ...base[0]!, name: '新名字' }])).toEqual(base);
  });
});

describe('parseLocalSkills / filterLocalSkills', () => {
  it('跳过缺少目录的条目，支持按名称与路径过滤', () => {
    const skills = parseLocalSkills({
      skills: [
        {
          id: 'local/a',
          displayName: '本地 A',
          dirPath: '/workspace/a',
          workspaceRelativePath: 'skills/a',
          installed: false,
        },
        { id: 'local/b', name: '本地 B', dirPath: '/workspace/b', installed: true },
        { id: 'local/c' },
        null,
      ],
    });
    expect(skills).toEqual([
      {
        id: 'local/a',
        name: '本地 A',
        version: '',
        description: '',
        dirPath: '/workspace/a',
        workspaceRelativePath: 'skills/a',
        installed: false,
      },
      {
        id: 'local/b',
        name: '本地 B',
        version: '',
        description: '',
        dirPath: '/workspace/b',
        workspaceRelativePath: '',
        installed: true,
      },
    ]);
    expect(filterLocalSkills(skills, 'skills/a').map((skill) => skill.id)).toEqual(['local/a']);
    expect(filterLocalSkills(skills, '  ')).toHaveLength(2);
  });
});

describe('parseSkillRegistrySources', () => {
  it('解析注册源字段与只读标记', () => {
    const sources = parseSkillRegistrySources({
      sources: [
        {
          id: 'builtin-official',
          name: '官方源',
          url: 'https://skills.example.com',
          type: 'official',
          trust: 'full',
          enabled: true,
          readonly: true,
          priority: 1,
          cachedSkillCount: 42,
        },
        {
          id: 'src-1',
          name: '社区源',
          url: ' https://community.example.com ',
          type: 'community',
          trust: 'untrusted',
          enabled: false,
          lastSyncError: '超时',
        },
        { name: '缺少 id' },
      ],
    });
    expect(sources).toEqual([
      {
        id: 'builtin-official',
        name: '官方源',
        url: 'https://skills.example.com',
        type: 'official',
        trust: 'full',
        enabled: true,
        readonly: true,
        priority: 1,
        cachedSkillCount: 42,
        lastSyncError: null,
      },
      {
        id: 'src-1',
        name: '社区源',
        url: 'https://community.example.com',
        type: 'community',
        trust: 'untrusted',
        enabled: false,
        readonly: false,
        priority: 0,
        cachedSkillCount: 0,
        lastSyncError: '超时',
      },
    ]);
  });

  it('提供类型/信任文案与输入校验', () => {
    expect(describeSkillSourceType('official')).toBe('官方');
    expect(describeSkillSourceType('custom')).toBe('custom');
    expect(describeSkillTrust('verified')).toBe('已校验');
    expect(describeSkillTrust('')).toBe('未信任');
    expect(normalizeRegistrySourceUrl(' https://skills.example.com/ ')).toBe(
      'https://skills.example.com/',
    );
    expect(normalizeRegistrySourceUrl('ftp://skills.example.com')).toBeNull();
    expect(normalizeRegistrySourceUrl('not-a-url')).toBeNull();
    expect(buildRegistrySourceInput('', ' https://skills.example.com ')).toEqual({
      name: 'https://skills.example.com',
      url: 'https://skills.example.com',
    });
    expect(buildRegistrySourceInput(' 社区源 ', ' https://skills.example.com ')).toEqual({
      name: '社区源',
      url: 'https://skills.example.com',
    });
  });
});
