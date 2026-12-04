import { describe, expect, it } from 'vitest';

import { parsePairingCode, readEmailFromAccessToken } from './pairing-code.js';

/**
 * 配对码是两个来源的混合体：网关二维码里的 JSON（`{ hostUrl, token }`），
 * 以及用户从别处复制来的纯 token。两者口径必须与移动端
 * `app/onboarding/client.tsx` 一致——否则会出现「手机能用的码，Web 端说格式错误」。
 */
describe('parsePairingCode', () => {
  it('解析网关二维码的 JSON 形态（含 hostUrl）', () => {
    const raw = JSON.stringify({ hostUrl: 'http://192.168.1.10:8000', token: 'abc123' });
    expect(parsePairingCode(raw)).toEqual({
      hostUrl: 'http://192.168.1.10:8000',
      token: 'abc123',
    });
  });

  it('JSON 里没有 hostUrl 时回落为 null（调用方用当前网关地址）', () => {
    const raw = JSON.stringify({ token: 'abc123' });
    expect(parsePairingCode(raw)).toEqual({ hostUrl: null, token: 'abc123' });
  });

  it('纯 token 字符串直接可用（用户手动粘贴令牌）', () => {
    expect(parsePairingCode('  token-only-value  ')).toEqual({
      hostUrl: null,
      token: 'token-only-value',
    });
  });

  it('空白输入返回空 token（调用方据此直接提示，不发请求）', () => {
    expect(parsePairingCode('   \n ')).toEqual({ hostUrl: null, token: '' });
  });

  it('坏 JSON 按纯 token 处理，而不是报「格式无效」', () => {
    // 用户从聊天窗口复制到一半的内容，交给服务端判「令牌无效」比前端拦一道更准确。
    expect(parsePairingCode('{not-json')).toEqual({ hostUrl: null, token: '{not-json' });
  });

  it('JSON 里 token 不是字符串时整段文本当 token', () => {
    const raw = JSON.stringify({ token: 123 });
    expect(parsePairingCode(raw)).toEqual({ hostUrl: null, token: raw });
  });
});

describe('readEmailFromAccessToken', () => {
  function fakeJwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
  }

  it('读取 payload 里的 email', () => {
    expect(readEmailFromAccessToken(fakeJwt({ sub: 'u1', email: 'await@example.com' }))).toBe(
      'await@example.com',
    );
  });

  it('payload 没有 email 时返回空串', () => {
    expect(readEmailFromAccessToken(fakeJwt({ sub: 'u1' }))).toBe('');
  });

  it('格式非法时不抛错（返回空串，不影响已成功的登录）', () => {
    expect(readEmailFromAccessToken('not-a-jwt')).toBe('');
    expect(readEmailFromAccessToken('a.%%%.c')).toBe('');
    expect(readEmailFromAccessToken('')).toBe('');
  });
});
