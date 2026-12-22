import { describe, expect, it } from 'vitest';
import { isPublicAuthRoute, resolveLoginGatewayUrl, shouldRedirectToLogin } from './first-run';

describe('isPublicAuthRoute', () => {
  it('匹配连接、登录、onboarding 路由及其子路由', () => {
    expect(isPublicAuthRoute('/connection')).toBe(true);
    expect(isPublicAuthRoute('/login')).toBe(true);
    expect(isPublicAuthRoute('/onboarding')).toBe(true);
    expect(isPublicAuthRoute('/onboarding/client')).toBe(true);
    expect(isPublicAuthRoute('/onboarding/gateway')).toBe(true);
  });

  it('不会误匹配同前缀的其它路由或空路径', () => {
    expect(isPublicAuthRoute('/login-help')).toBe(false);
    expect(isPublicAuthRoute('/home')).toBe(false);
    expect(isPublicAuthRoute('')).toBe(false);
    expect(isPublicAuthRoute('login')).toBe(false);
  });
});

describe('shouldRedirectToLogin', () => {
  const base = {
    accessToken: null,
    authLoading: false,
    hasCheckedOnboarding: true,
    pathname: '/home',
  };

  it('冷启动恢复 token 期间不跳转', () => {
    expect(shouldRedirectToLogin({ ...base, authLoading: true })).toBe(false);
    expect(shouldRedirectToLogin({ ...base, authLoading: true, pathname: '/' })).toBe(false);
  });

  it('未完成 onboarding 检查前不跳转', () => {
    expect(shouldRedirectToLogin({ ...base, hasCheckedOnboarding: false })).toBe(false);
  });

  it('已登录用户停留在受保护页面', () => {
    expect(shouldRedirectToLogin({ ...base, accessToken: 'token' })).toBe(false);
  });

  it('未登录且不在公共路由时跳转登录页', () => {
    expect(shouldRedirectToLogin(base)).toBe(true);
    expect(shouldRedirectToLogin({ ...base, pathname: '/' })).toBe(true);
  });

  it('未登录但已在公共路由时不重复跳转', () => {
    expect(shouldRedirectToLogin({ ...base, pathname: '/login' })).toBe(false);
    expect(shouldRedirectToLogin({ ...base, pathname: '/connection' })).toBe(false);
    expect(shouldRedirectToLogin({ ...base, pathname: '/onboarding/client' })).toBe(false);
  });
});

describe('resolveLoginGatewayUrl', () => {
  it('优先使用已保存的网关地址并规范化', () => {
    expect(resolveLoginGatewayUrl('https://gateway.example.com/', 'http://localhost:3000')).toBe(
      'https://gateway.example.com',
    );
  });

  it('已保存地址为空或非法时回退默认地址', () => {
    expect(resolveLoginGatewayUrl('', 'https://gateway.example.com')).toBe(
      'https://gateway.example.com',
    );
    expect(resolveLoginGatewayUrl('not-a-url', 'https://gateway.example.com')).toBe(
      'https://gateway.example.com',
    );
  });

  it('两个地址都非法时保留去空白后的 fallback', () => {
    expect(resolveLoginGatewayUrl('not-a-url', ' invalid ')).toBe('invalid');
  });
});
