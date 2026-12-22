import { describe, expect, it } from 'vitest';
import {
  ABOUT_EXTERNAL_LINKS,
  ABOUT_FEEDBACK_URL,
  ABOUT_LOCAL_LINKS,
  ABOUT_REPOSITORY_URL,
  buildExternalLinkFailureMessage,
} from './about-links';

describe('about link constants', () => {
  it('反馈链接指向仓库 Issues，项目主页指向仓库地址', () => {
    expect(ABOUT_REPOSITORY_URL).toBe('https://github.com/Await-d/OpenAWork');
    expect(ABOUT_FEEDBACK_URL).toBe('https://github.com/Await-d/OpenAWork/issues');
    expect(ABOUT_EXTERNAL_LINKS.map((link) => ({ key: link.key, url: link.url }))).toEqual([
      { key: 'feedback', url: ABOUT_FEEDBACK_URL },
      { key: 'homepage', url: ABOUT_REPOSITORY_URL },
    ]);
  });

  it('开源许可入口指向本地 /licenses 路由', () => {
    expect(ABOUT_LOCAL_LINKS).toEqual([
      expect.objectContaining({ key: 'licenses', label: '开源许可', href: '/licenses' }),
    ]);
  });
});

describe('buildExternalLinkFailureMessage', () => {
  it('包含目标 URL 与 Error 消息', () => {
    const message = buildExternalLinkFailureMessage(
      ABOUT_FEEDBACK_URL,
      new Error('  no handler registered  '),
    );
    expect(message).toBe(`无法打开 ${ABOUT_FEEDBACK_URL}：no handler registered`);
  });

  it('支持字符串错误并清理空白', () => {
    expect(buildExternalLinkFailureMessage('https://example.com', '  打开失败  ')).toBe(
      '无法打开 https://example.com：打开失败',
    );
  });

  it('缺失或空白错误时回退到默认说明', () => {
    expect(buildExternalLinkFailureMessage('https://example.com', null)).toBe(
      '无法打开 https://example.com：系统未能打开外部链接',
    );
    expect(buildExternalLinkFailureMessage('https://example.com', new Error('   '))).toBe(
      '无法打开 https://example.com：系统未能打开外部链接',
    );
  });
});
