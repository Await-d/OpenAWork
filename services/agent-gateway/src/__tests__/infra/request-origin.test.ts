/**
 * 「本次请求是否来自本机」的判定，以及白名单 CIDR 的纯解析/匹配。
 *
 * 这层判定的**误判方向决定安全后果**，所以两个方向都要钉住：
 * - 伪造转发头必须无效（默认不信任代理）；
 * - 开启可信代理后必须取**最后一段**（最左段是客户端自己写的，可伪造）。
 *
 * 白名单的**持久化与判定入口**（`isTrustedSource`）在 `trusted-sources.ts`，
 * 由 `trusted-sources.test.ts` 覆盖。本文件只钉 CIDR 算术本身：
 * IPv4-mapped 归一化、`/0` 拒绝、非法条目剔除、跨地址族不匹配。
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  isLocalRequest,
  isLoopbackAddress,
  matchTrustedSourceAddress,
  parseTrustedSources,
  resolveClientAddress,
} from '../../infra/request-origin.js';

const ORIGINAL_TRUST = process.env['OPENAWORK_TRUST_PROXY'];

afterEach(() => {
  if (ORIGINAL_TRUST === undefined) {
    delete process.env['OPENAWORK_TRUST_PROXY'];
  } else {
    process.env['OPENAWORK_TRUST_PROXY'] = ORIGINAL_TRUST;
  }
});

/** 便捷封装：把「条目数组 → 是否命中」压成一次调用。 */
function match(address: string | null | undefined, entries: string[]): boolean {
  return matchTrustedSourceAddress(address, parseTrustedSources(entries).sources);
}

describe('isLoopbackAddress', () => {
  it('识别 IPv4 / IPv6 回环', () => {
    for (const address of [
      '127.0.0.1',
      '127.1.2.3',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isLoopbackAddress(address)).toBe(true);
    }
  });

  it('非回环地址一律拒绝', () => {
    for (const address of [
      '192.168.1.10',
      '10.0.0.1',
      '172.18.0.2',
      '::ffff:192.168.1.10',
      '0.0.0.0',
    ]) {
      expect(isLoopbackAddress(address)).toBe(false);
    }
  });

  it('空值与缺失一律非本机', () => {
    expect(isLoopbackAddress(null)).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
    expect(isLoopbackAddress('')).toBe(false);
    expect(isLoopbackAddress('   ')).toBe(false);
  });
});

describe('默认不采信转发头（防伪造）', () => {
  it('直连地址是私网时，伪造 X-Forwarded-For 无效', () => {
    delete process.env['OPENAWORK_TRUST_PROXY'];
    const request = {
      ip: '172.18.0.2',
      headers: { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' },
    };
    expect(resolveClientAddress(request)).toBe('172.18.0.2');
    expect(isLocalRequest(request)).toBe(false);
  });

  it('直连地址是回环时判为本机', () => {
    delete process.env['OPENAWORK_TRUST_PROXY'];
    expect(isLocalRequest({ ip: '127.0.0.1' })).toBe(true);
    expect(isLocalRequest({ ip: '::1' })).toBe(true);
  });
});

describe('开启可信代理后', () => {
  it('取 X-Forwarded-For 的最后一段（最左段可伪造）', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    const request = {
      // 直连对端是 nginx（网桥地址），真实客户端由转发头带过来。
      ip: '172.18.0.2',
      headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' },
    };
    expect(resolveClientAddress(request)).toBe('203.0.113.9');
    expect(isLocalRequest(request)).toBe(false);
  });

  it('伪造在最左段的 127.0.0.1 不会让远程请求被判成本机', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    const request = {
      ip: '172.18.0.2',
      headers: { 'x-forwarded-for': '127.0.0.1, 203.0.113.9' },
    };
    expect(isLocalRequest(request)).toBe(false);
  });

  it('X-Real-IP 优先于 X-Forwarded-For', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    const request = {
      ip: '172.18.0.2',
      headers: { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '127.0.0.1' },
    };
    expect(resolveClientAddress(request)).toBe('198.51.100.7');
    expect(isLocalRequest(request)).toBe(false);
  });

  it('转发头解析出回环时判为本机（Docker 下 localhost 访问的场景）', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    expect(isLocalRequest({ ip: '172.18.0.2', headers: { 'x-forwarded-for': '127.0.0.1' } })).toBe(
      true,
    );
  });

  it('转发头为空时回落到直连地址', () => {
    process.env['OPENAWORK_TRUST_PROXY'] = '1';
    expect(resolveClientAddress({ ip: '172.18.0.2', headers: {} })).toBe('172.18.0.2');
    expect(
      resolveClientAddress({ ip: '172.18.0.2', headers: { 'x-forwarded-for': '  ,  ' } }),
    ).toBe('172.18.0.2');
  });
});

describe('fail-closed', () => {
  it('拿不到任何地址时判为非本机', () => {
    delete process.env['OPENAWORK_TRUST_PROXY'];
    expect(resolveClientAddress({})).toBeNull();
    expect(isLocalRequest({})).toBe(false);
    expect(isLocalRequest({ ip: null, socket: { remoteAddress: null } })).toBe(false);
  });

  it('回落读取 socket.remoteAddress', () => {
    delete process.env['OPENAWORK_TRUST_PROXY'];
    expect(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' } })).toBe(true);
    expect(isLocalRequest({ socket: { remoteAddress: '203.0.113.9' } })).toBe(false);
  });
});

describe('白名单：CIDR 匹配', () => {
  it('未配置时一律不命中', () => {
    expect(match('192.168.1.5', [])).toBe(false);
    expect(match('10.0.0.1', [])).toBe(false);
    expect(parseTrustedSources([])).toEqual({ sources: [], invalid: [] });
  });

  it('IPv4 网段命中与不命中', () => {
    const entries = ['192.168.1.0/24'];
    expect(match('192.168.1.1', entries)).toBe(true);
    expect(match('192.168.1.254', entries)).toBe(true);
    expect(match('192.168.2.1', entries)).toBe(false);
    expect(match('192.168.0.255', entries)).toBe(false);
  });

  it('省略前缀时精确匹配单个地址', () => {
    const entries = ['10.0.0.5'];
    expect(match('10.0.0.5', entries)).toBe(true);
    expect(match('10.0.0.6', entries)).toBe(false);
  });

  it('主机位不为零的写法与网络地址等价', () => {
    const entries = ['192.168.1.5/24'];
    expect(match('192.168.1.1', entries)).toBe(true);
    expect(match('192.168.1.200', entries)).toBe(true);
  });

  it('多条条目各自生效', () => {
    const entries = ['192.168.1.0/24', '10.0.0.5', '172.16.0.0/12'];
    expect(match('192.168.1.7', entries)).toBe(true);
    expect(match('10.0.0.5', entries)).toBe(true);
    expect(match('172.20.1.1', entries)).toBe(true);
    expect(match('8.8.8.8', entries)).toBe(false);
  });

  it('IPv4-mapped IPv6 地址能命中 IPv4 白名单（双栈 socket 的常见形态）', () => {
    const entries = ['192.168.1.0/24'];
    expect(match('::ffff:192.168.1.5', entries)).toBe(true);
    expect(match('::FFFF:192.168.1.5', entries)).toBe(true);
    expect(match('::ffff:192.168.2.5', entries)).toBe(false);
  });

  it('IPv6 网段匹配', () => {
    const entries = ['2001:db8::/32'];
    expect(match('2001:db8::1', entries)).toBe(true);
    expect(match('2001:db8:ffff::1', entries)).toBe(true);
    expect(match('2001:db9::1', entries)).toBe(false);
  });

  it('不同地址族之间不互相命中', () => {
    expect(match('2001:db8::1', ['192.168.1.0/24'])).toBe(false);
    expect(match('192.168.1.5', ['2001:db8::/32'])).toBe(false);
  });

  it('空值与非法地址一律不命中', () => {
    const entries = ['192.168.1.0/24'];
    expect(match(null, entries)).toBe(false);
    expect(match(undefined, entries)).toBe(false);
    expect(match('', entries)).toBe(false);
    expect(match('   ', entries)).toBe(false);
    expect(match('not-an-ip', entries)).toBe(false);
    expect(match('192.168.1.999', entries)).toBe(false);
  });
});

describe('白名单：解析失败一律剔除（fail-closed）', () => {
  it('空条目被跳过、不计入 invalid', () => {
    const parsed = parseTrustedSources(['', '   ', '192.168.1.0/24']);
    expect(parsed.invalid).toEqual([]);
    expect(parsed.sources).toHaveLength(1);
  });

  it('非法条目归入 invalid 且不参与匹配', () => {
    const parsed = parseTrustedSources(['192.168.1.0/24', 'abc', '10.0.0.0/33', '10.0.0.5']);
    expect(parsed.invalid).toEqual(['abc', '10.0.0.0/33']);
    expect(parsed.sources.map((source) => source.raw)).toEqual(['192.168.1.0/24', '10.0.0.5']);
    expect(matchTrustedSourceAddress('192.168.1.7', parsed.sources)).toBe(true);
    expect(matchTrustedSourceAddress('10.0.0.5', parsed.sources)).toBe(true);
  });

  it('拒绝 /0 前缀（它等于关掉整条远程强制策略）', () => {
    const parsed = parseTrustedSources(['0.0.0.0/0']);
    expect(parsed.invalid).toEqual(['0.0.0.0/0']);
    expect(parsed.sources).toEqual([]);
    expect(matchTrustedSourceAddress('8.8.8.8', parsed.sources)).toBe(false);
    expect(matchTrustedSourceAddress('203.0.113.9', parsed.sources)).toBe(false);
  });

  it('全部条目都非法时等价于未配置', () => {
    const parsed = parseTrustedSources(['garbage', '/24', ':::']);
    expect(parsed.sources).toEqual([]);
    expect(parsed.invalid).toHaveLength(3);
  });
});
