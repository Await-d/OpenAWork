/**
 * 「本次请求是否来自本机」的判定。
 *
 * 这层判定的**误判方向决定安全后果**，所以两个方向都要钉住：
 * - 伪造转发头必须无效（默认不信任代理）；
 * - 开启可信代理后必须取**最后一段**（最左段是客户端自己写的，可伪造）。
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  isLocalRequest,
  isLoopbackAddress,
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
