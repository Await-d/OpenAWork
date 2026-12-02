import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearBootstrapConfig,
  readBootstrapConfig,
  readBootstrapConfigCached,
  resetBootstrapConfigCacheForTesting,
  resolveBootstrapConfigPath,
  writeBootstrapConfig,
} from '../../infra/gateway-bootstrap-config.js';
import { describeGatewayDataDir, getBootedGatewayDataDir } from '../../infra/storage-paths.js';

/**
 * 引导配置是「设置页能改网关数据目录 / 端口」的唯一落地层。
 *
 * 钉住的不变量：
 * 1. **优先级** bootstrap > `OPENAWORK_DATA_DIR` > 平台默认；
 * 2. **坏文件不得抛错**（它决定进程启动路径，一个手改坏的 JSON 不该让网关起不来）；
 * 3. **写入不影响「本次启动生效值」**——那是 `pendingRestart` 的判据；
 * 4. 越界值（端口 / 天数）在解析阶段被丢弃，而不是带进进程。
 */

const originalBootstrapPath = process.env['OPENAWORK_BOOTSTRAP_PATH'];
const originalDataDir = process.env['OPENAWORK_DATA_DIR'];
let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'openawork-bootstrap-'));
  process.env['OPENAWORK_BOOTSTRAP_PATH'] = join(tempDir, 'gateway-bootstrap.json');
  delete process.env['OPENAWORK_DATA_DIR'];
  resetBootstrapConfigCacheForTesting();
});

afterEach(() => {
  clearBootstrapConfig();
  rmSync(tempDir, { recursive: true, force: true });
  if (originalBootstrapPath === undefined) {
    delete process.env['OPENAWORK_BOOTSTRAP_PATH'];
  } else {
    process.env['OPENAWORK_BOOTSTRAP_PATH'] = originalBootstrapPath;
  }
  if (originalDataDir === undefined) {
    delete process.env['OPENAWORK_DATA_DIR'];
  } else {
    process.env['OPENAWORK_DATA_DIR'] = originalDataDir;
  }
  resetBootstrapConfigCacheForTesting();
});

describe('gateway bootstrap config', () => {
  it('没有文件时回落到环境变量', () => {
    process.env['OPENAWORK_DATA_DIR'] = join(tempDir, 'from-env');
    resetBootstrapConfigCacheForTesting();

    expect(readBootstrapConfig()).toBeNull();
    const resolved = describeGatewayDataDir();
    expect(resolved.source).toBe('env');
    expect(resolved.path).toBe(join(tempDir, 'from-env'));
  });

  it('bootstrap 优先于环境变量，且来源标记为 bootstrap', () => {
    process.env['OPENAWORK_DATA_DIR'] = join(tempDir, 'from-env');
    resetBootstrapConfigCacheForTesting();
    writeBootstrapConfig({ dataDir: join(tempDir, 'from-bootstrap') });

    const resolved = describeGatewayDataDir();
    expect(resolved.source).toBe('bootstrap');
    expect(resolved.path).toBe(join(tempDir, 'from-bootstrap'));
  });

  it('写入不改变「本次启动生效值」（pendingRestart 的判据）', () => {
    const booted = getBootedGatewayDataDir();
    writeBootstrapConfig({ dataDir: join(tempDir, 'next') });

    // describe 立刻反映新值（用户要看的就是这个）……
    expect(describeGatewayDataDir().path).toBe(join(tempDir, 'next'));
    // ……但本次进程实际用的仍是启动时那个，两者不等即「待重启」。
    expect(getBootedGatewayDataDir()).toBe(booted);
    expect(describeGatewayDataDir().path).not.toBe(getBootedGatewayDataDir());
  });

  it('坏 JSON 不抛错，按「没有 bootstrap」处理', () => {
    writeFileSync(resolveBootstrapConfigPath(), '{ this is not json', 'utf8');
    resetBootstrapConfigCacheForTesting();

    expect(() => readBootstrapConfig()).not.toThrow();
    expect(readBootstrapConfig()).toBeNull();
  });

  it('越界的端口与天数在解析阶段被丢弃', () => {
    writeFileSync(
      resolveBootstrapConfigPath(),
      JSON.stringify({ port: 70000, sessionAutoDeleteIdleDays: -1, cronMaxConcurrent: 0 }),
      'utf8',
    );
    resetBootstrapConfigCacheForTesting();

    const config = readBootstrapConfig();
    expect(config?.port).toBeUndefined();
    expect(config?.sessionAutoDeleteIdleDays).toBeUndefined();
    expect(config?.cronMaxConcurrent).toBeUndefined();
  });

  it('传 null 删除单个键，其余字段保留', () => {
    writeBootstrapConfig({ port: 4100 });
    writeBootstrapConfig({ dataDir: join(tempDir, 'keep-me') });
    expect(readBootstrapConfigCached()?.port).toBe(4100);

    writeBootstrapConfig({ port: null });
    const config = readBootstrapConfigCached();
    expect(config?.port).toBeUndefined();
    expect(config?.dataDir).toBe(join(tempDir, 'keep-me'));
  });
});
