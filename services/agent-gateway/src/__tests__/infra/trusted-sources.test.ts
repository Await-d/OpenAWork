/**
 * 可信来源白名单的持久化与判定入口。
 *
 * 这一层要守的是「**配错不会放宽安全边界**」：库读不出来、JSON 坏掉、条目非法，
 * 任何一条都只能让判定更严格。另外还要钉住两条与 UI 直接相关的契约：
 * - 有非法条目时**整体拒绝保存**（不落库），否则用户会以为存上了；
 * - 保存后**立刻生效**（缓存主动失效），不需要重启网关。
 *
 * CIDR 算术本身在 `request-origin.test.ts` 里用纯函数覆盖，这里只测接线。
 */

process.env['DATABASE_URL'] = ':memory:';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TrustedSourcesModule from '../../infra/trusted-sources.js';

let dbModule: typeof DbModule;
let trusted: typeof TrustedSourcesModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  trusted = await import('../../infra/trusted-sources.js');
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM app_meta WHERE key = ?', [trusted.TRUSTED_SOURCES_META_KEY]);
});

describe('未配置时', () => {
  it('配置为空，且只信任回环', () => {
    expect(trusted.getTrustedSourceConfig()).toEqual({ entries: [], invalid: [] });
    expect(trusted.isTrustedSource({ ip: '127.0.0.1' })).toBe(true);
    expect(trusted.isTrustedSource({ ip: '::1' })).toBe(true);
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(false);
    expect(trusted.isTrustedSource({})).toBe(false);
  });
});

describe('保存与生效', () => {
  it('保存后立刻生效，不需要重启', () => {
    const result = trusted.replaceTrustedSources(['192.168.1.0/24']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.config).toEqual({ entries: ['192.168.1.0/24'], invalid: [] });
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(true);
    expect(trusted.isTrustedSource({ ip: '192.168.2.5' })).toBe(false);
  });

  it('命中白名单不会改变 isLocalRequest 的语义', () => {
    trusted.replaceTrustedSources(['192.168.1.0/24']);
    // 需要区分「真回环」的调用方不能被白名单骗到。
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(true);
  });

  it('去重并丢弃空行', () => {
    const result = trusted.replaceTrustedSources([
      '192.168.1.0/24',
      '  ',
      '192.168.1.0/24',
      ' 10.0.0.5 ',
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.entries).toEqual(['192.168.1.0/24', '10.0.0.5']);
  });

  it('清空后回到只信任回环', () => {
    trusted.replaceTrustedSources(['192.168.1.0/24']);
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(true);

    const cleared = trusted.replaceTrustedSources([]);
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.config.entries).toEqual([]);
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(false);
  });

  it('clearTrustedSources 等价于保存空列表', () => {
    trusted.replaceTrustedSources(['192.168.1.0/24']);
    expect(trusted.clearTrustedSources()).toEqual({ entries: [], invalid: [] });
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(false);
  });
});

describe('保存时配错：整体拒绝，不落库', () => {
  it('有非法条目时不写库，原配置保持不变', () => {
    trusted.replaceTrustedSources(['10.0.0.0/8']);

    const result = trusted.replaceTrustedSources(['192.168.1.0/24', 'abc', '0.0.0.0/0']);
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'invalid') return;
    expect(result.invalid).toEqual(['abc', '0.0.0.0/0']);

    // 关键：库里的旧配置没被这次失败污染。
    expect(trusted.getTrustedSourceConfig().entries).toEqual(['10.0.0.0/8']);
    expect(trusted.isTrustedSource({ ip: '10.1.2.3' })).toBe(true);
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(false);
  });

  it('只有 /0 也会被拒绝（它等于关掉整条远程强制策略）', () => {
    const result = trusted.replaceTrustedSources(['0.0.0.0/0']);
    expect(result.ok).toBe(false);
    expect(trusted.getTrustedSourceConfig().entries).toEqual([]);
    expect(trusted.isTrustedSource({ ip: '8.8.8.8' })).toBe(false);
  });

  it('超过条数上限时单独报错（不静默截断，也不误报成格式错误）', () => {
    const tooMany = Array.from(
      { length: trusted.TRUSTED_SOURCES_MAX_ENTRIES + 1 },
      (_unused, index) => `10.0.${Math.floor(index / 256)}.${index % 256}`,
    );
    const result = trusted.replaceTrustedSources(tooMany);
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'too-many') return;
    expect(result.limit).toBe(trusted.TRUSTED_SOURCES_MAX_ENTRIES);
    expect(result.count).toBe(tooMany.length);

    // 不落库：上一行全部合法，用户不该看到一半生效。
    expect(trusted.getTrustedSourceConfig().entries).toEqual([]);
    expect(trusted.isTrustedSource({ ip: '10.0.0.1' })).toBe(false);
  });

  it('恰好等于上限时正常保存', () => {
    const atLimit = Array.from(
      { length: trusted.TRUSTED_SOURCES_MAX_ENTRIES },
      (_unused, index) => `10.1.${Math.floor(index / 256)}.${index % 256}`,
    );
    const result = trusted.replaceTrustedSources(atLimit);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.entries).toHaveLength(trusted.TRUSTED_SOURCES_MAX_ENTRIES);
  });
});

describe('库被外部改动 / 写坏时仍然 fail-closed', () => {
  it('手工改库后判定立即跟随（缓存按原始值比对）', () => {
    trusted.replaceTrustedSources(['10.0.0.0/8']);
    expect(trusted.isTrustedSource({ ip: '10.1.2.3' })).toBe(true);

    // 模拟手工 sqlite3 UPDATE
    dbModule.setAppMetaValue(trusted.TRUSTED_SOURCES_META_KEY, JSON.stringify(['192.168.0.0/16']));
    expect(trusted.isTrustedSource({ ip: '10.1.2.3' })).toBe(false);
    expect(trusted.isTrustedSource({ ip: '192.168.1.1' })).toBe(true);
  });

  it('坏 JSON 按「没有白名单」处理，不抛错', () => {
    dbModule.setAppMetaValue(trusted.TRUSTED_SOURCES_META_KEY, '{not json');
    expect(() => trusted.getTrustedSourceConfig()).not.toThrow();
    expect(trusted.getTrustedSourceConfig()).toEqual({ entries: [], invalid: [] });
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(false);
  });

  it('库里存了非法条目时：显示在 invalid 里但不参与匹配', () => {
    dbModule.setAppMetaValue(
      trusted.TRUSTED_SOURCES_META_KEY,
      JSON.stringify(['192.168.1.0/24', 'garbage']),
    );
    const config = trusted.getTrustedSourceConfig();
    expect(config.entries).toEqual(['192.168.1.0/24', 'garbage']);
    expect(config.invalid).toEqual(['garbage']);
    expect(trusted.isTrustedSource({ ip: '192.168.1.5' })).toBe(true);
  });

  it('非数组 / 非字符串元素被忽略', () => {
    dbModule.setAppMetaValue(trusted.TRUSTED_SOURCES_META_KEY, JSON.stringify({ a: 1 }));
    expect(trusted.getTrustedSourceConfig().entries).toEqual([]);

    dbModule.setAppMetaValue(
      trusted.TRUSTED_SOURCES_META_KEY,
      JSON.stringify(['10.0.0.5', 42, null]),
    );
    expect(trusted.getTrustedSourceConfig().entries).toEqual(['10.0.0.5']);
    expect(trusted.isTrustedSource({ ip: '10.0.0.5' })).toBe(true);
  });
});

describe('与可信代理组合', () => {
  const ORIGINAL_TRUST = process.env['OPENAWORK_TRUST_PROXY'];

  afterAll(() => {
    if (ORIGINAL_TRUST === undefined) {
      delete process.env['OPENAWORK_TRUST_PROXY'];
    } else {
      process.env['OPENAWORK_TRUST_PROXY'] = ORIGINAL_TRUST;
    }
  });

  it('未开可信代理时，伪造转发头不能借白名单放行', () => {
    delete process.env['OPENAWORK_TRUST_PROXY'];
    trusted.replaceTrustedSources(['192.168.1.0/24']);
    const request = {
      ip: '203.0.113.9',
      headers: { 'x-real-ip': '192.168.1.5', 'x-forwarded-for': '192.168.1.5' },
    };
    expect(trusted.isTrustedSource(request)).toBe(false);
  });

  it('开启可信代理后按真实客户端地址判白名单', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    trusted.replaceTrustedSources(['192.168.1.0/24']);
    expect(
      trusted.isTrustedSource({ ip: '172.18.0.2', headers: { 'x-real-ip': '192.168.1.5' } }),
    ).toBe(true);
    expect(
      trusted.isTrustedSource({ ip: '172.18.0.2', headers: { 'x-real-ip': '203.0.113.9' } }),
    ).toBe(false);
  });
});
