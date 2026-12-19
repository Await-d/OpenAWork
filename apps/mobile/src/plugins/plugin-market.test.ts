import { describe, expect, it } from 'vitest';
import {
  buildPluginGithubInstallInput,
  normalizePluginSourceInput,
  parsePluginMarketDetail,
  parsePluginMarketListing,
  parsePluginMarketSources,
} from './plugin-market';

describe('parsePluginMarketSources', () => {
  it('解析来源列表并跳过缺少仓库的条目', () => {
    expect(
      parsePluginMarketSources({
        sources: [
          {
            id: 'Await-d/OpenAWork',
            name: '示例源',
            repo: 'Await-d/OpenAWork',
            ref: 'main',
            enabled: true,
          },
          { id: 'acme/plugins', repo: 'acme/plugins', enabled: false },
          { name: '无效' },
          null,
        ],
      }),
    ).toEqual([
      {
        id: 'Await-d/OpenAWork',
        name: '示例源',
        repo: 'Await-d/OpenAWork',
        ref: 'main',
        enabled: true,
      },
      { id: 'acme/plugins', name: 'acme/plugins', repo: 'acme/plugins', ref: null, enabled: false },
    ]);
  });
});

describe('parsePluginMarketListing', () => {
  it('解析条目与失败来源，规范化路径与默认字段', () => {
    const listing = parsePluginMarketListing({
      entries: [
        {
          id: 'Await-d/OpenAWork/echo',
          name: 'echo',
          description: '示例插件',
          version: '0.1.0',
          path: '/plugins/echo/',
          sourceId: 'Await-d/OpenAWork',
          sourceName: '示例源',
          repo: 'Await-d/OpenAWork',
          fallback: false,
        },
        {
          name: 'root-plugin',
          repo: 'acme/plugins',
          path: '',
          fallback: true,
        },
        { name: '缺少仓库' },
      ],
      failedSources: [{ sourceId: 'broken/repo', error: '仓库不存在' }, { error: '缺少来源' }],
    });
    expect(listing.entries).toEqual([
      {
        id: 'Await-d/OpenAWork/echo',
        name: 'echo',
        description: '示例插件',
        version: '0.1.0',
        author: null,
        path: 'plugins/echo',
        sourceId: 'Await-d/OpenAWork',
        sourceName: '示例源',
        repo: 'Await-d/OpenAWork',
        ref: null,
        fallback: false,
      },
      {
        id: 'acme/plugins/root-plugin',
        name: 'root-plugin',
        description: '',
        version: null,
        author: null,
        path: '',
        sourceId: 'acme/plugins',
        sourceName: 'acme/plugins',
        repo: 'acme/plugins',
        ref: null,
        fallback: true,
      },
    ]);
    expect(listing.failedSources).toEqual([{ sourceId: 'broken/repo', error: '仓库不存在' }]);
  });

  it('非对象输入返回空清单', () => {
    expect(parsePluginMarketListing(null)).toEqual({ entries: [], failedSources: [] });
  });
});

describe('parsePluginMarketDetail', () => {
  it('解析详情与 README，缺少条目时返回 null', () => {
    expect(
      parsePluginMarketDetail({
        entry: { name: 'echo', repo: 'Await-d/OpenAWork', path: 'plugins/echo' },
        readme: '# Echo',
        repoUrl: 'https://github.com/Await-d/OpenAWork',
      }),
    ).toMatchObject({
      entry: { name: 'echo', repo: 'Await-d/OpenAWork', path: 'plugins/echo' },
      readme: '# Echo',
      repoUrl: 'https://github.com/Await-d/OpenAWork',
    });
    expect(parsePluginMarketDetail({ readme: 'x' })).toBeNull();
  });
});

describe('normalizePluginSourceInput', () => {
  it('支持 owner/repo、@ref 与 GitHub 链接', () => {
    expect(normalizePluginSourceInput('Await-d/OpenAWork')).toEqual({
      repo: 'Await-d/OpenAWork',
    });
    expect(normalizePluginSourceInput(' Await-d/OpenAWork@v1.2.3 ')).toEqual({
      repo: 'Await-d/OpenAWork',
      ref: 'v1.2.3',
    });
    expect(normalizePluginSourceInput('https://github.com/Await-d/OpenAWork')).toEqual({
      repo: 'Await-d/OpenAWork',
    });
    expect(normalizePluginSourceInput('https://www.github.com/Await-d/OpenAWork.git')).toEqual({
      repo: 'Await-d/OpenAWork',
    });
    expect(normalizePluginSourceInput('github.com/acme/plugins@main')).toEqual({
      repo: 'acme/plugins',
      ref: 'main',
    });
  });

  it('拒绝空值、单段与非法字符', () => {
    expect(normalizePluginSourceInput('')).toBeNull();
    expect(normalizePluginSourceInput('only-owner')).toBeNull();
    expect(normalizePluginSourceInput('bad owner/repo')).toBeNull();
  });
});

describe('buildPluginGithubInstallInput', () => {
  it('空路径与空 ref 不提交，仓库根条目仅带 name 与 repo', () => {
    const base = {
      id: 's/p',
      name: 'p',
      description: '',
      version: null,
      author: null,
      sourceId: 's',
      sourceName: 's',
      repo: 'owner/repo',
      fallback: false,
    };
    expect(
      buildPluginGithubInstallInput({
        ...base,
        path: 'plugins/p',
        ref: 'main',
      }),
    ).toEqual({ repo: 'owner/repo', ref: 'main', path: 'plugins/p', name: 'p' });
    expect(buildPluginGithubInstallInput({ ...base, path: '', ref: null })).toEqual({
      repo: 'owner/repo',
      name: 'p',
    });
  });
});
