/**
 * version.mjs 的构建码派生与构建记录写入回归测试。
 *
 * 运行：node --test scripts/build/version.test.mjs（已并入 `bun run test:scripts`）
 *
 * 覆盖：
 *   - 构建码日期段按**本地时区**补零（用 `new Date(y, m, d)` 构造，断言与环境时区无关）
 *   - dirty 工作区带 `-dirty` 后缀、哈希缺失退化为 `unknown`
 *   - 记录追加为 JSONL 且字段完整（app / command / mode 都要落盘）
 *   - 写入失败只告警、不抛错（构建记录永远不能阻断构建）
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  BUILD_HISTORY_DIR,
  BUILD_HISTORY_FILE,
  deriveBuildCode,
  formatBuildCodeDate,
  inferAppName,
  recordBuild,
} from './version.mjs';

/** 与 getVersionInfo() 同形的测试夹具，避免测试去读真实 git 状态。 */
function makeInfo(overrides = {}) {
  return {
    version: '1.3.3',
    buildVersion: '1.3.3+a1b2c3d',
    buildCode: 'b260321-a1b2c3d',
    gitHash: 'a1b2c3d',
    gitTag: '',
    branch: 'main',
    isDirty: false,
    buildTime: '2026-03-21T10:00:00.000Z',
    ...overrides,
  };
}

test('formatBuildCodeDate 输出本地时区的 YYMMDD 并补零', () => {
  // 构造本地时间而非解析 ISO 字符串：断言结果与运行环境时区无关
  assert.equal(formatBuildCodeDate(new Date(2026, 0, 5)), '260105');
  assert.equal(formatBuildCodeDate(new Date(2026, 11, 31)), '261231');
});

test('deriveBuildCode 拼出 日期-短哈希', () => {
  assert.equal(
    deriveBuildCode({ date: new Date(2026, 2, 21), gitHash: 'a1b2c3d', isDirty: false }),
    'b260321-a1b2c3d',
  );
});

test('deriveBuildCode 在有未提交改动时追加 -dirty', () => {
  assert.equal(
    deriveBuildCode({ date: new Date(2026, 2, 21), gitHash: 'a1b2c3d', isDirty: true }),
    'b260321-a1b2c3d-dirty',
  );
});

test('deriveBuildCode 在取不到 git 哈希时退化为 unknown', () => {
  assert.equal(
    deriveBuildCode({ date: new Date(2026, 2, 21), gitHash: '', isDirty: false }),
    'b260321-unknown',
  );
  assert.equal(
    deriveBuildCode({ date: new Date(2026, 2, 21), gitHash: '  ', isDirty: false }),
    'b260321-unknown',
  );
});

test('inferAppName 从 vite root 取末段目录名', () => {
  assert.equal(inferAppName('/repo/apps/web'), 'web');
  assert.equal(inferAppName('/repo/apps/desktop/'), 'desktop');
  assert.equal(inferAppName(''), 'unknown');
});

test('recordBuild 追加 JSONL 记录并保留 app / command / mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openawork-build-history-'));
  try {
    const info = makeInfo();
    const file = recordBuild(info, { app: 'web', mode: 'production', rootDir: dir });
    assert.equal(file, join(dir, BUILD_HISTORY_DIR, BUILD_HISTORY_FILE));

    recordBuild(info, { app: 'desktop', rootDir: dir });

    const lines = readFileSync(file, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    assert.equal(lines.length, 2, '每次构建各追加一条，不去重');
    assert.equal(lines[0].app, 'web');
    assert.equal(lines[0].mode, 'production');
    assert.equal(lines[0].command, 'build');
    assert.equal(lines[0].buildCode, 'b260321-a1b2c3d');
    assert.equal(lines[0].gitBranch, 'main');
    assert.equal(lines[0].version, '1.3.3');
    assert.equal(lines[1].app, 'desktop');
    assert.equal(lines[1].mode, '');
    assert.equal(typeof lines[1].recordedAt, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recordBuild 在写入失败时返回 null 且不抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openawork-build-history-'));
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => {
    warnings.push(String(message));
  };
  try {
    // 把 rootDir 指到一个**文件**上，mkdir .builds 必然 ENOTDIR
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, '');

    const file = recordBuild(makeInfo(), { app: 'web', rootDir: blocker });

    assert.equal(file, null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /构建记录写入失败/);
  } finally {
    console.warn = originalWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recordBuild 在 app 缺省时记为 unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openawork-build-history-'));
  try {
    const file = recordBuild(makeInfo(), { rootDir: dir });
    assert.ok(file);
    const [entry] = readFileSync(file, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(entry.app, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
