/**
 * V1 工厂插件的 UI 扩展注册回归。
 *
 * 这条路径曾经**完全不注册**：`tryRegisterUiExtensions` 只在 V2 的
 * `activate()` 里被调用，而 `activateV1` 只注册 hooks。后果是插件在
 * `/plugins` 里显示 `active`、`/plugins/ui` 却永远是 `{"overlays":[]}`，
 * 排查时很容易先去怀疑 manifest 解析或前端渲染。
 *
 * 用例刻意走 `loadPlugins` 而不是直接调 `activateV1`：`installId` 是由
 * loader 从 `installDir` 推导后传进去的，跳过 loader 就测不到这条接线
 * （而接线断掉时的现场和「没实现」一模一样）。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPlugins } from '../../plugin/loader.js';
import { getPluginRegistry, _resetPluginRegistryForTest } from '../../plugin/registry.js';
import {
  getUiOverlayRegistration,
  _resetUiOverlayRegistryForTest,
} from '../../plugin/ui-registry.js';

let root: string;
let pluginsDir: string;

/** 最小合法 PNG 头（manifest 只校验扩展名，素材路由才校验内容）。 */
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function writeV1Plugin(dirName: string, openawork: unknown): string {
  const dir = join(pluginsDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: `fixture-${dirName}`,
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        ...(openawork === undefined ? {} : { openawork }),
      },
      null,
      2,
    ),
    'utf8',
  );
  // V1 工厂：default export 是函数，返回 hooks。
  writeFileSync(
    join(dir, 'index.js'),
    ['export default function plugin() {', '  return { dispose() {} };', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(join(dir, 'idle.png'), PNG_BYTES);
  return dir;
}

const OVERLAYS = {
  ui: {
    overlays: [
      {
        id: 'pet',
        label: '示例宠物',
        kind: 'image',
        states: { idle: { src: 'idle.png' } },
      },
    ],
  },
};

beforeEach(() => {
  _resetPluginRegistryForTest();
  _resetUiOverlayRegistryForTest();
  root = mkdtempSync(join(tmpdir(), 'v1-ui-overlay-'));
  pluginsDir = join(root, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
});

afterEach(() => {
  _resetUiOverlayRegistryForTest();
  rmSync(root, { recursive: true, force: true });
});

describe('V1 插件的 UI 扩展注册', () => {
  it('V1 工厂声明 openawork.ui.overlays 时会被注册（修复前此例失败）', async () => {
    writeV1Plugin('v1-overlay-fixture', OVERLAYS);

    const outcome = await loadPlugins({
      pluginsDir,
      configPath: join(root, 'openawork.json'),
    });

    expect(outcome.tracked).toHaveLength(1);
    expect(outcome.tracked[0]?.active).toBe(true);

    const registration = getUiOverlayRegistration('v1-overlay-fixture');
    expect(registration).toBeDefined();
    expect(registration?.overlays).toHaveLength(1);
    expect(registration?.overlays[0]?.id).toBe('pet');
    // installDir 必须指向插件根：素材路由靠它做 realpath 校验。
    expect(registration?.installDir).toBe(join(pluginsDir, 'v1-overlay-fixture'));
  });

  it('deactivate 后注销（依赖 V1 tracked 带 installId）', async () => {
    writeV1Plugin('v1-overlay-fixture', OVERLAYS);
    const outcome = await loadPlugins({
      pluginsDir,
      configPath: join(root, 'openawork.json'),
    });
    const pluginId = outcome.tracked[0]?.pluginId;
    expect(pluginId).toBeDefined();
    expect(getUiOverlayRegistration('v1-overlay-fixture')).toBeDefined();

    await getPluginRegistry().deactivate(pluginId as string);

    expect(getUiOverlayRegistration('v1-overlay-fixture')).toBeUndefined();
  });

  it('没声明 openawork 段的 V1 插件不产生注册（不误报）', async () => {
    writeV1Plugin('v1-plain-fixture', undefined);

    const outcome = await loadPlugins({
      pluginsDir,
      configPath: join(root, 'openawork.json'),
    });

    expect(outcome.tracked[0]?.active).toBe(true);
    expect(getUiOverlayRegistration('v1-plain-fixture')).toBeUndefined();
  });

  it('manifest 写坏只 warn，不影响插件本体激活', async () => {
    writeV1Plugin('v1-broken-fixture', { ui: { overlays: [{ id: 'BAD ID!' }] } });

    const outcome = await loadPlugins({
      pluginsDir,
      configPath: join(root, 'openawork.json'),
    });

    expect(outcome.tracked[0]?.active).toBe(true);
    expect(getUiOverlayRegistration('v1-broken-fixture')).toBeUndefined();
  });
});
