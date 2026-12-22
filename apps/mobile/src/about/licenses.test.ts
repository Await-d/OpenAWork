import { describe, expect, it } from 'vitest';
import mobilePackage from '../../package.json';
import {
  LICENSE_METADATA,
  UNDECLARED_LICENSE,
  buildLicenseEntries,
  filterLicenseEntries,
} from './licenses';

const mobileDependencies: Record<string, string> = { ...mobilePackage.dependencies };

describe('buildLicenseEntries', () => {
  it('从依赖表构建条目并按包名排序', () => {
    const entries = buildLicenseEntries(
      {
        zustand: '^5.0.14',
        react: '19.2.0',
        '@openAwork/shared': 'workspace:*',
      },
      {
        react: { license: 'MIT', note: 'UI 核心' },
        zustand: { license: 'MIT', note: '状态管理' },
      },
    );

    expect(entries.map((entry) => entry.name)).toEqual(['@openAwork/shared', 'react', 'zustand']);
    expect(entries.find((entry) => entry.name === 'react')).toEqual({
      name: 'react',
      version: '19.2.0',
      license: 'MIT',
      note: 'UI 核心',
    });
  });

  it('未收录元信息或未声明许可证时回退到安全默认值', () => {
    const entries = buildLicenseEntries(
      {
        'some-unknown-pkg': '  1.0.0  ',
        'empty-version': '   ',
      },
      {},
    );

    expect(entries[0]).toEqual({
      name: 'empty-version',
      version: '—',
      license: UNDECLARED_LICENSE,
      note: '未收录说明',
    });
    expect(entries[1]).toEqual({
      name: 'some-unknown-pkg',
      version: '1.0.0',
      license: UNDECLARED_LICENSE,
      note: '未收录说明',
    });
  });

  it('为 package.json 中每个生产依赖提供许可证与说明', () => {
    const entries = buildLicenseEntries(mobileDependencies);
    expect(entries).toHaveLength(Object.keys(mobileDependencies).length);
    for (const name of Object.keys(mobileDependencies)) {
      expect(LICENSE_METADATA[name]).toBeDefined();
      const entry = entries.find((item) => item.name === name);
      expect(entry).toBeDefined();
      expect(entry?.license.trim().length).toBeGreaterThan(0);
      expect(entry?.note.trim().length).toBeGreaterThan(0);
    }
  });
});

describe('filterLicenseEntries', () => {
  const entries = buildLicenseEntries({
    react: '19.2.0',
    'expo-router': '~55.0.17',
    '@openAwork/shared': 'workspace:*',
  });

  it('空查询返回副本而非原数组引用', () => {
    const filtered = filterLicenseEntries(entries, '   ');
    expect(filtered).toEqual(entries);
    expect(filtered).not.toBe(entries);
  });

  it('按包名、版本、许可证和说明做大小写不敏感匹配', () => {
    expect(filterLicenseEntries(entries, 'ROUTER').map((entry) => entry.name)).toEqual([
      'expo-router',
    ]);
    expect(filterLicenseEntries(entries, '19.2').map((entry) => entry.name)).toEqual(['react']);
    expect(filterLicenseEntries(entries, 'mit').map((entry) => entry.name)).toEqual([
      'expo-router',
      'react',
    ]);
    expect(filterLicenseEntries(entries, '工作区内部包').map((entry) => entry.name)).toEqual([
      '@openAwork/shared',
    ]);
    expect(filterLicenseEntries(entries, '不存在的关键字')).toEqual([]);
  });
});
