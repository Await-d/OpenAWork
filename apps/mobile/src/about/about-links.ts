/**
 * 「关于」分区的外部链接与反馈入口常量，以及打开链接失败时的纯文案工具。
 */

export const ABOUT_REPOSITORY_URL = 'https://github.com/Await-d/OpenAWork';
export const ABOUT_FEEDBACK_URL = `${ABOUT_REPOSITORY_URL}/issues`;

export const ABOUT_LOCAL_LINKS = [
  {
    key: 'licenses',
    label: '开源许可',
    description: '查看应用使用的主要开源依赖及其许可证',
    href: '/licenses',
  },
] as const;

export const ABOUT_EXTERNAL_LINKS = [
  {
    key: 'feedback',
    label: '反馈问题',
    description: '在 GitHub Issues 中报告问题或提出建议',
    url: ABOUT_FEEDBACK_URL,
  },
  {
    key: 'homepage',
    label: '项目主页',
    description: ABOUT_REPOSITORY_URL,
    url: ABOUT_REPOSITORY_URL,
  },
] as const;

export function buildExternalLinkFailureMessage(url: string, cause: unknown): string {
  const detail =
    cause instanceof Error && cause.message.trim().length > 0
      ? cause.message.trim()
      : typeof cause === 'string' && cause.trim().length > 0
        ? cause.trim()
        : '系统未能打开外部链接';
  return `无法打开 ${url}：${detail}`;
}
