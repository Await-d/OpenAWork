/**
 * Plugin UI manifest (`src/plugin/manifest.ts`).
 *
 * Pins down:
 *   1. Absent / no-`openawork` / invalid JSON / unsupported version.
 *   2. Normalization: state whitelist, size clamping, asset-path rules.
 *   3. Overlay cap, missing `idle`, and non-fatal warnings.
 *   4. `normalizeAssetPath` edge cases (traversal, NUL, extensions).
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  normalizeAssetPath,
  readPluginManifest,
  UI_OVERLAY_MAX_PER_PLUGIN,
  UI_OVERLAY_MAX_SIZE,
  UI_OVERLAY_MIN_SIZE,
  type PluginManifestResult,
} from '../../plugin/manifest.js';

const tempDirs: string[] = [];

async function makePluginDir(manifest: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'openawork-plugin-manifest-'));
  tempDirs.push(dir);
  if (manifest !== undefined) {
    const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2);
    await writeFile(join(dir, 'package.json'), text, 'utf8');
  }
  return dir;
}

function overlay(states: Record<string, { src: string; loop?: boolean }>, extra?: object) {
  return { id: 'pet', states, ...extra };
}

function expectOk(result: PluginManifestResult) {
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('readPluginManifest', () => {
  it('returns absent when the plugin has no package.json', async () => {
    const dir = await makePluginDir(undefined);
    expect(await readPluginManifest(dir)).toEqual({ status: 'absent' });
  });

  it('treats a missing openawork field as a valid host-only plugin', async () => {
    const dir = await makePluginDir({ name: 'host-only', version: '1.0.0', main: 'index.js' });
    const result = expectOk(await readPluginManifest(dir));
    expect(result.manifest.uiOverlays).toEqual([]);
    expect(result.manifest.name).toBe('host-only');
    expect(result.warnings).toEqual([]);
  });

  it('rejects malformed JSON and non-object roots', async () => {
    const broken = await makePluginDir('{ not json');
    expect((await readPluginManifest(broken)).status).toBe('invalid');

    const arrayRoot = await makePluginDir([]);
    expect((await readPluginManifest(arrayRoot)).status).toBe('invalid');
  });

  it('rejects unsupported manifestVersion but accepts version 1', async () => {
    const future = await makePluginDir({
      openawork: { manifestVersion: 2, ui: { overlays: [] } },
    });
    const result = await readPluginManifest(future);
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') expect(result.reason).toContain('manifestVersion');

    const current = await makePluginDir({
      openawork: {
        manifestVersion: 1,
        ui: { overlays: [overlay({ idle: { src: 'assets/idle.png' } })] },
      },
    });
    expect((await readPluginManifest(current)).status).toBe('ok');
  });

  it('normalizes defaults, clamps size, and filters unknown states', async () => {
    const dir = await makePluginDir({
      name: 'openawork-plugin-pet',
      version: '0.1.0',
      openawork: {
        manifestVersion: 1,
        ui: {
          overlays: [
            overlay(
              {
                idle: { src: 'assets/idle.png' },
                thinking: { src: 'assets/thinking.png', loop: false },
                dancing: { src: 'assets/dancing.png' },
              },
              { size: { width: 10, height: 999 } },
            ),
          ],
        },
      },
    });

    const result = expectOk(await readPluginManifest(dir));
    expect(result.manifest.uiOverlays).toHaveLength(1);
    const spec = result.manifest.uiOverlays[0];
    expect(spec).toBeDefined();
    if (spec === undefined) return;

    expect(spec.id).toBe('pet');
    expect(spec.label).toBe('pet');
    expect(spec.kind).toBe('image');
    expect(spec.anchor).toBe('bottom-right');
    expect(spec.size).toEqual({ width: UI_OVERLAY_MIN_SIZE, height: UI_OVERLAY_MAX_SIZE });
    expect(spec.interaction).toEqual({ draggable: true, clickBubble: false });
    expect(Object.keys(spec.states).sort()).toEqual(['idle', 'thinking']);
    expect(spec.states.thinking?.loop).toBe(false);
    expect(result.warnings.some((warning) => warning.includes('dancing'))).toBe(true);
  });

  it('drops overlays without a usable idle state and keeps the rest', async () => {
    const dir = await makePluginDir({
      openawork: {
        ui: {
          overlays: [
            { id: 'broken', states: { thinking: { src: 'assets/t.png' } } },
            { id: 'ok', states: { idle: { src: 'assets/i.png' } } },
          ],
        },
      },
    });

    const result = expectOk(await readPluginManifest(dir));
    expect(result.manifest.uiOverlays.map((spec) => spec.id)).toEqual(['ok']);
    expect(result.warnings.some((warning) => warning.includes('broken'))).toBe(true);
  });

  it('ignores illegal asset paths without failing the manifest', async () => {
    const dir = await makePluginDir({
      openawork: {
        ui: {
          overlays: [
            overlay({
              idle: { src: 'assets/ok.png' },
              tool: { src: '../../../etc/passwd' },
              error: { src: 'assets/evil.svg' },
              waiting: { src: '/abs/path.png' },
            }),
          ],
        },
      },
    });

    const result = expectOk(await readPluginManifest(dir));
    const spec = result.manifest.uiOverlays[0];
    expect(spec?.states.idle.src).toBe('assets/ok.png');
    expect(spec?.states.tool).toBeUndefined();
    expect(spec?.states.error).toBeUndefined();
    expect(spec?.states.waiting).toBeUndefined();
    expect(result.warnings).toHaveLength(3);
  });

  it(`caps overlays at ${UI_OVERLAY_MAX_PER_PLUGIN} with a warning`, async () => {
    const overlays = Array.from({ length: UI_OVERLAY_MAX_PER_PLUGIN + 2 }, (_, index) => ({
      id: `pet-${index}`,
      states: { idle: { src: `assets/idle-${index}.png` } },
    }));
    const dir = await makePluginDir({ openawork: { ui: { overlays } } });

    const result = expectOk(await readPluginManifest(dir));
    expect(result.manifest.uiOverlays).toHaveLength(UI_OVERLAY_MAX_PER_PLUGIN);
    expect(result.warnings.some((warning) => warning.includes('上限'))).toBe(true);
  });

  it('rejects invalid overlay shapes through zod', async () => {
    const badId = await makePluginDir({
      openawork: { ui: { overlays: [{ id: 'Pet!', states: { idle: { src: 'a.png' } } }] } },
    });
    expect((await readPluginManifest(badId)).status).toBe('invalid');

    const missingStates = await makePluginDir({ openawork: { ui: { overlays: [{ id: 'pet' }] } } });
    expect((await readPluginManifest(missingStates)).status).toBe('invalid');
  });
});

describe('normalizeAssetPath', () => {
  it('accepts whitelisted relative paths and normalizes separators', () => {
    expect(normalizeAssetPath('assets/idle.png')).toBe('assets/idle.png');
    expect(normalizeAssetPath('assets\\idle.webm')).toBe('assets/idle.webm');
    expect(normalizeAssetPath('  assets/idle.WEBP  ')).toBe('assets/idle.WEBP');
  });

  it('rejects traversal, absolute paths, NUL, and non-whitelisted extensions', () => {
    expect(normalizeAssetPath('../secret.png')).toBeNull();
    expect(normalizeAssetPath('assets/../../secret.png')).toBeNull();
    expect(normalizeAssetPath('/etc/passwd')).toBeNull();
    expect(normalizeAssetPath('assets/idle.png\0.png')).toBeNull();
    expect(normalizeAssetPath('assets/evil.svg')).toBeNull();
    expect(normalizeAssetPath('assets/evil.html')).toBeNull();
    expect(normalizeAssetPath('assets/evil.js')).toBeNull();
    expect(normalizeAssetPath('')).toBeNull();
  });

  it('allows dots inside file names as long as no segment is exactly ".."', () => {
    expect(normalizeAssetPath('assets/idle..v2.png')).toBe('assets/idle..v2.png');
  });
});
