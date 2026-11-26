/**
 * Vite plugin: inject build version info as compile-time constants
 * Usage in vite.config.ts:
 *   import versionPlugin from '../../scripts/build/vite-plugin-version.mjs'
 *   plugins: [versionPlugin({ app: 'web' }), ...]
 *
 * Exposes:
 *   __APP_VERSION__   → "0.0.1"
 *   __APP_BUILD_VERSION__ → "0.0.1+f659896"
 *   __APP_BUILD_CODE__ → "b260321-f659896"（单次构建标识，右下角角标展示）
 *   __APP_BUILD_TIME__ → "2026-03-20T03:25:40.000Z"
 *   __APP_GIT_HASH__  → "f659896"
 *   __APP_GIT_BRANCH__ → "main"
 *   __APP_REPOSITORY_URL__ → "https://github.com/Await-d/OpenAWork"
 *   __APP_RECENT_COMMITS__ → JSON array of last 20 commits
 *
 * 副作用（仅产物构建）：`vite build` 时向 `.builds/build-history.jsonl` 追加一条构建记录。
 * `vite dev` / `vite serve` 不写——dev server 不产出可交付产物，记录只会变成噪音。
 */
import { getVersionInfo, inferAppName, recordBuild } from './version.mjs';

/**
 * @param {{ app?: string }} [options] `app` 为构建目标标识（web / desktop），缺省由 vite root 推断。
 */
export default function versionPlugin(options = {}) {
  const info = getVersionInfo();
  // 同一个 vite 进程只落一条记录：configResolved 在 watch / 重复构建下可能被多次调用，
  // 无 guarded 会一次构建写出一串重复记录。
  let buildRecorded = false;

  return {
    name: 'vite-plugin-version',
    config() {
      return {
        define: {
          __APP_VERSION__: JSON.stringify(info.version),
          __APP_BUILD_VERSION__: JSON.stringify(info.buildVersion),
          __APP_BUILD_CODE__: JSON.stringify(info.buildCode),
          __APP_BUILD_TIME__: JSON.stringify(info.buildTime),
          __APP_GIT_HASH__: JSON.stringify(info.gitHash),
          __APP_GIT_BRANCH__: JSON.stringify(info.branch),
          __APP_GIT_TAG__: JSON.stringify(info.gitTag),
          __APP_REPOSITORY_URL__: JSON.stringify(info.repositoryUrl ?? ''),
          __APP_RECENT_COMMITS__: JSON.stringify(info.recentCommits ?? []),
        },
      };
    },
    configResolved(config) {
      if (buildRecorded || config.command !== 'build') return;
      buildRecorded = true;
      recordBuild(info, {
        app: options.app ?? inferAppName(config.root),
        command: config.command,
        mode: config.mode,
      });
    },
  };
}
