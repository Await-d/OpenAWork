import { describe, expect, it } from 'vitest';
import {
  looksLikeBrowserAddress,
  normalizeBrowserPreviewInput,
  resolveBrowserAddressInput,
} from './browser-url.js';

/**
 * 地址栏 / 预览空态的输入规范化。
 *
 * 这里锁的是「自定义地址能不能打开」这条链路：预览场景里最常见的输入恰好是
 * `localhost:5173` / `127.0.0.1:3000` / 内网 IP + 端口，把它们当搜索词送进
 * 搜索引擎，用户看到的就是「输入什么都被重定向」。
 */
describe('浏览器地址栏输入解析', () => {
  it('主机:端口形式按地址打开，不会被送去搜索引擎', () => {
    expect(resolveBrowserAddressInput('localhost:5173')).toEqual({
      kind: 'url',
      url: 'http://localhost:5173',
    });
    expect(resolveBrowserAddressInput('127.0.0.1:3000')).toEqual({
      kind: 'url',
      url: 'http://127.0.0.1:3000',
    });
    expect(resolveBrowserAddressInput('192.168.1.10:8080')).toEqual({
      kind: 'url',
      url: 'http://192.168.1.10:8080',
    });
    expect(resolveBrowserAddressInput('[::1]:3000')).toEqual({
      kind: 'url',
      url: 'http://[::1]:3000',
    });
    // compose / k8s 服务名（不带点、只有端口）。
    expect(resolveBrowserAddressInput('my-service:8080')).toEqual({
      kind: 'url',
      url: 'http://my-service:8080',
    });
  });

  it('带路径的本地地址同样按地址处理', () => {
    expect(resolveBrowserAddressInput('localhost:5173/app/dashboard')).toEqual({
      kind: 'url',
      url: 'http://localhost:5173/app/dashboard',
    });
    expect(resolveBrowserAddressInput('192.168.1.10:8080/api?x=1')).toEqual({
      kind: 'url',
      url: 'http://192.168.1.10:8080/api?x=1',
    });
  });

  it('域名补 https，带显式端口的自建服务补 http', () => {
    expect(resolveBrowserAddressInput('example.com')).toEqual({
      kind: 'url',
      url: 'https://example.com',
    });
    expect(resolveBrowserAddressInput('example.com:8443')).toEqual({
      kind: 'url',
      url: 'http://example.com:8443',
    });
    expect(resolveBrowserAddressInput('example.com/docs')).toEqual({
      kind: 'url',
      url: 'https://example.com/docs',
    });
  });

  it('显式 scheme 原样保留（含 localhost 之外的协议）', () => {
    expect(resolveBrowserAddressInput('http://localhost:5173')).toEqual({
      kind: 'url',
      url: 'http://localhost:5173',
    });
    expect(resolveBrowserAddressInput('https://example.com/a?b=1#c')).toEqual({
      kind: 'url',
      url: 'https://example.com/a?b=1#c',
    });
    expect(resolveBrowserAddressInput('file:///tmp/report.html')).toEqual({
      kind: 'url',
      url: 'file:///tmp/report.html',
    });
  });

  it('搜索短语仍然走搜索引擎', () => {
    expect(resolveBrowserAddressInput('react hooks')).toEqual({
      kind: 'search',
      url: 'https://www.bing.com/search?q=react%20hooks',
    });
    expect(resolveBrowserAddressInput('部署 流程')).toEqual({
      kind: 'search',
      url: `https://www.bing.com/search?q=${encodeURIComponent('部署 流程')}`,
    });
    // 单个普通词不是地址：没有点、没有端口。
    expect(resolveBrowserAddressInput('hello').kind).toBe('search');
  });

  it('空输入回到占位页而不是搜索引擎', () => {
    expect(resolveBrowserAddressInput('   ')).toEqual({ kind: 'url', url: 'about:blank' });
  });
});

describe('地址判定与预览输入规范化', () => {
  it('looksLikeBrowserAddress 与解析结论一致', () => {
    expect(looksLikeBrowserAddress('localhost:5173')).toBe(true);
    expect(looksLikeBrowserAddress('10.0.0.2')).toBe(true);
    expect(looksLikeBrowserAddress('example.com')).toBe(true);
    expect(looksLikeBrowserAddress('https://example.com')).toBe(true);
    expect(looksLikeBrowserAddress('react hooks')).toBe(false);
    expect(looksLikeBrowserAddress('')).toBe(false);
  });

  it('预览空态输入不做搜索回落，一律补 http', () => {
    expect(normalizeBrowserPreviewInput('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeBrowserPreviewInput('https://example.com')).toBe('https://example.com');
    expect(normalizeBrowserPreviewInput('   ')).toBeNull();
  });
});
