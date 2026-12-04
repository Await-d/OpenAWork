/**
 * 插件市场默认源的播种回归。
 *
 * 现场问题：市场页首次打开时源列表为空，用户看到「还没有来源」会以为功能坏了，
 * 而不是「需要自己加一个 GitHub 仓库」。现在表为空时自动插入内置源。
 *
 * 用真实内存 SQLite：`plugin_sources` 的 UNIQUE / ON CONFLICT 语义正是这条逻辑
 * 依赖的东西，mock 掉就测不到「重复播种不会写两行」。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as SourcesModule from '../../plugin/sources-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let sources: typeof SourcesModule;

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  sources = await import('../../plugin/sources-store.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM plugin_sources', []);
  sources._resetPluginSourceSeedForTest();
});

describe('内置插件源播种', () => {
  it('表为空时自动插入内置源', () => {
    const list = sources.listPluginSources();
    expect(list.map((s) => s.repo)).toContain('Await-d/OpenAWork');
    expect(list[0]?.name).toBe('OpenAWork 示例插件');
    expect(list[0]?.enabled).toBe(true);
  });

  it('重复调用不会写第二行（UNIQUE + 进程内只检查一次）', () => {
    sources.listPluginSources();
    sources._resetPluginSourceSeedForTest();
    const again = sources.listPluginSources();
    expect(again.filter((s) => s.repo === 'Await-d/OpenAWork')).toHaveLength(1);
  });

  it('用户已有自己的源时不播种（不打扰）', () => {
    sources.addPluginSource({ repo: 'someone/their-plugins', name: '我的源' });

    const list = sources.listPluginSources();

    expect(list.map((s) => s.repo)).toEqual(['someone/their-plugins']);
    expect(list.map((s) => s.repo)).not.toContain('Await-d/OpenAWork');
  });

  it('用户删光所有源后重启进程会重新播种（内置语义，已登记）', () => {
    sources.addPluginSource({ repo: 'someone/their-plugins' });
    sources.removePluginSource('someone/their-plugins');
    sources._resetPluginSourceSeedForTest();

    // 这是刻意的取舍：内置源是「空状态下的兜底」，不是用户可永久拒绝的配置。
    expect(sources.listPluginSources().map((s) => s.repo)).toContain('Await-d/OpenAWork');
  });

  it('内置源列表是公开常量，便于设置页文案引用', () => {
    expect(sources.DEFAULT_PLUGIN_SOURCES).toEqual([
      { repo: 'Await-d/OpenAWork', name: 'OpenAWork 示例插件' },
    ]);
  });
});

/**
 * 环境变量覆盖。
 *
 * 硬编码某个人的仓库有个副作用：fork 这个项目的人会看到原作者的插件列表，
 * 而他自己什么也没配。`OPENAWORK_PLUGIN_MARKET_SOURCES` 就是给部署方换掉它的入口。
 */
describe('内置源的环境变量覆盖', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('设置后替换内置源', () => {
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, 'acme/plugins');
    expect(sources.resolveDefaultPluginSources()).toEqual([
      { repo: 'acme/plugins', name: 'acme/plugins' },
    ]);
  });

  it('支持逗号分隔多条并跳过空项', () => {
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, ' a/one , , b/two ');
    expect(sources.resolveDefaultPluginSources().map((s) => s.repo)).toEqual(['a/one', 'b/two']);
  });

  it('全部条目非法时回落到内置常量', () => {
    // 写错一个变量名不该让市场变成空的——那正是这个功能要解决的问题。
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, 'not a repo, ???');
    expect(sources.resolveDefaultPluginSources()).toEqual(sources.DEFAULT_PLUGIN_SOURCES);
  });

  it('部分条目非法时只取合法的', () => {
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, 'acme/plugins, not a repo');
    expect(sources.resolveDefaultPluginSources().map((s) => s.repo)).toEqual(['acme/plugins']);
  });

  it('纯空白等价于未设置', () => {
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, '   ');
    expect(sources.resolveDefaultPluginSources()).toEqual(sources.DEFAULT_PLUGIN_SOURCES);
  });

  it('环境变量生效时会真的播种进库', () => {
    vi.stubEnv(sources.PLUGIN_MARKET_SOURCES_ENV, 'acme/plugins');
    expect(sources.listPluginSources().map((s) => s.repo)).toEqual(['acme/plugins']);
  });
});

describe('播种失败隔离', () => {
  it('源表不可用时 ensureDefaultPluginSources 不抛（读路径不该变 500）', () => {
    db.sqliteRun('ALTER TABLE plugin_sources RENAME TO plugin_sources_unavailable', []);
    try {
      expect(() => sources.ensureDefaultPluginSources()).not.toThrow();
    } finally {
      db.sqliteRun('ALTER TABLE plugin_sources_unavailable RENAME TO plugin_sources', []);
    }
  });
});
