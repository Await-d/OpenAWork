import type { LaunchOptions } from 'playwright';

/**
 * 有头模式开关：`OPENAWORK_BROWSER_HEADED=1`（或 `true`）时，未显式指定
 * `headless` 的启动选项会改用有头 Chromium。
 *
 * 背景：无头 Chromium 在 Cloudflare 等风控站点前会被判为自动化，页面会停在
 * 「Just a moment...」/ Turnstile 挑战页；有头模式下正常窗口可通过验证。
 * 默认保持无头（不弹额外窗口），只在需要访问这类站点时由部署方显式开启。
 */
export const BROWSER_HEADED_ENV = 'OPENAWORK_BROWSER_HEADED';

/** 是否通过环境变量请求了有头模式。 */
export function isBrowserHeadedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[BROWSER_HEADED_ENV];
  return raw === '1' || raw === 'true';
}

/**
 * 把环境变量里的有头请求合并进启动选项。
 *
 * 调用方显式给出 `headless` 时以调用方为准（测试、特殊调用方可以固定无头）；
 * 其余情况在开关开启时补上 `headless: false`。
 */
export function withHeadedEnvOverride(
  options: LaunchOptions,
  env: NodeJS.ProcessEnv = process.env,
): LaunchOptions {
  if (options.headless !== undefined || !isBrowserHeadedEnabled(env)) {
    return options;
  }
  return { ...options, headless: false };
}
