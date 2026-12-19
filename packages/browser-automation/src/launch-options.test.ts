import { describe, expect, it } from 'vitest';

import {
  BROWSER_HEADED_ENV,
  isBrowserHeadedEnabled,
  withHeadedEnvOverride,
} from './launch-options.js';

describe('browser headed env', () => {
  it('只在 OPENAWORK_BROWSER_HEADED 为 1/true 时开启', () => {
    expect(isBrowserHeadedEnabled({})).toBe(false);
    expect(isBrowserHeadedEnabled({ [BROWSER_HEADED_ENV]: '0' })).toBe(false);
    expect(isBrowserHeadedEnabled({ [BROWSER_HEADED_ENV]: 'false' })).toBe(false);
    expect(isBrowserHeadedEnabled({ [BROWSER_HEADED_ENV]: '1' })).toBe(true);
    expect(isBrowserHeadedEnabled({ [BROWSER_HEADED_ENV]: 'true' })).toBe(true);
  });

  it('未显式指定 headless 时按环境变量补 headless: false', () => {
    const base = { executablePath: '/opt/chrome' };
    expect(withHeadedEnvOverride(base, {})).toBe(base);
    expect(withHeadedEnvOverride(base, { [BROWSER_HEADED_ENV]: '1' })).toEqual({
      executablePath: '/opt/chrome',
      headless: false,
    });
  });

  it('调用方显式指定 headless 时不被环境变量覆盖', () => {
    const base = { headless: true };
    expect(withHeadedEnvOverride(base, { [BROWSER_HEADED_ENV]: '1' })).toBe(base);
  });
});
