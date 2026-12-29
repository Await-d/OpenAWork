import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultIgnoreManager } from '@openAwork/agent-core';
import {
  __flushWorkspaceFileIndexBackgroundBuildsForTest,
  __getWorkspaceFileIndexAuxStateSizeForTest,
  __resetWorkspaceFileIndexCacheForTest,
  collectWorkspaceFileIndex,
  getWorkspaceFileIndex,
  getWorkspaceFileIndexVersion,
  invalidateWorkspaceFileIndex,
  revalidateWorkspaceFileIndex,
  warmWorkspaceFileIndex,
  WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES,
  WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES,
  WORKSPACE_FILE_INDEX_CACHE_TTL_MS,
} from '../../workspace/workspace-file-index.js';

const WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES = 1000;

const fixtureRoot = mkdtempSync(join(tmpdir(), 'openawork-file-index-'));

function createFixtureRoot(name: string): string {
  const root = join(fixtureRoot, name);
  mkdirSync(root, { recursive: true });
  return root;
}

function writeFixtureFile(root: string, relativePath: string, content = 'fixture\n'): string {
  const filePath = join(root, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

const testOnNonWindows = process.platform === 'win32' ? it.skip : it;
// root 用户不受 0o000 权限位限制，无法构造不可读目录。
const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const testWithUnreadableDir = process.platform !== 'win32' && !runsAsRoot ? it : it.skip;

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('collectWorkspaceFileIndex', () => {
  it('按 BFS 顺序返回三层嵌套的扁平相对路径，且不包含目录', async () => {
    const root = createFixtureRoot('nested');
    writeFixtureFile(root, 'a-file.txt');
    writeFixtureFile(root, join('z-dir', 'b-file.txt'));
    writeFixtureFile(root, join('z-dir', 'y-dir', 'c-file.txt'));

    const result = await collectWorkspaceFileIndex({ rootPath: root });

    expect(result.files).toEqual(['a-file.txt', 'z-dir/b-file.txt', 'z-dir/y-dir/c-file.txt']);
    expect(result.truncated).toBe(false);
    expect(result.visited).toBe(5);
  });

  it('跳过 node_modules 等依赖库目录，但不跳过构建产物目录', async () => {
    const root = createFixtureRoot('ignored-dirs');
    writeFixtureFile(root, 'src/app.ts');
    writeFixtureFile(root, join('node_modules', 'pkg', 'index.js'));
    writeFixtureFile(root, join('dist', 'bundle.js'));
    writeFixtureFile(root, join('build', 'out.js'));

    const result = await collectWorkspaceFileIndex({ rootPath: root });

    expect(result.files).toContain('src/app.ts');
    // 构建产物本来就不在索引剪枝集合里（那是有 .gitignore 的项目自己决定的）。
    expect(result.files).toContain('dist/bundle.js');
    expect(result.files).toContain('build/out.js');
    expect(result.files.some((file) => file.includes('node_modules'))).toBe(false);
  });

  it('.gitignore 不参与索引可见性：命中 .gitignore 的文件与目录仍会返回', async () => {
    const root = createFixtureRoot('ignore-rules');
    writeFixtureFile(root, 'kept.ts');
    writeFixtureFile(root, 'ignored-by-git.txt');
    writeFixtureFile(root, join('ignored-dir', 'inner.txt'));
    writeFixtureFile(root, '.gitignore', 'ignored-by-git.txt\nignored-dir/\n');

    await defaultIgnoreManager.loadRules(root);
    const result = await collectWorkspaceFileIndex({ rootPath: root });

    expect(result.files).toContain('kept.ts');
    // .gitignore 只表达「不进版本库」，不决定工作台里的可见性：@ 列表里必须能
    // 看到它（由用户按需引用），否则 temp/、dist/ 这类目录会凭空消失。
    expect(result.files).toContain('ignored-by-git.txt');
    expect(result.files).toContain('ignored-dir/inner.txt');
  });

  it('内置敏感模式仍然剪枝，.agentignore 不再把文件排除出 @ 列表', async () => {
    const root = createFixtureRoot('agentignore-rules');
    writeFixtureFile(root, 'kept.ts');
    writeFixtureFile(root, join('secret-dir', 'token.txt'));
    writeFixtureFile(root, '.env');
    writeFixtureFile(root, '.agentignore', 'secret-dir/\n');

    __resetWorkspaceFileIndexCacheForTest();
    const index = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });

    expect(relativePaths(index)).toContain('kept.ts');
    expect(relativePaths(index)).not.toContain('.env');
    // `.agentignore` 只约束写入；读取 / 展示 / 检索可见性不再因它剪枝。
    expect(relativePaths(index)).toContain('secret-dir/token.txt');
  });
  testOnNonWindows('跳过符号链接，文件链接与目录链接都不返回', async () => {
    const root = createFixtureRoot('symlinks');
    writeFixtureFile(root, 'real.txt');
    writeFixtureFile(root, join('target-dir', 'inside.txt'));
    writeFixtureFile(root, 'target-file.txt');
    symlinkSync(join(root, 'target-dir'), join(root, 'link-dir'));
    symlinkSync(join(root, 'target-file.txt'), join(root, 'link-file.txt'));

    const result = await collectWorkspaceFileIndex({ rootPath: root });

    expect(result.files).toEqual(['real.txt', 'target-file.txt', 'target-dir/inside.txt']);
  });

  it('maxEntries 截断时返回 truncated: true 且 files 长度等于上限', async () => {
    const root = createFixtureRoot('truncated');
    const total = WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES + 25;
    for (let index = 0; index < total; index += 1) {
      writeFixtureFile(root, `file-${String(index).padStart(5, '0')}.txt`);
    }

    const result = await collectWorkspaceFileIndex({
      rootPath: root,
      maxEntries: WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES,
    });

    expect(result.files).toHaveLength(WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES);
    expect(result.truncated).toBe(true);
  });

  it('maxEntries 低于下限时收敛到最小上限', async () => {
    const root = createFixtureRoot('truncated-clamped');
    const total = WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES + 25;
    for (let index = 0; index < total; index += 1) {
      writeFixtureFile(root, `file-${String(index).padStart(5, '0')}.txt`);
    }

    const result = await collectWorkspaceFileIndex({ rootPath: root, maxEntries: 1 });

    expect(result.files).toHaveLength(WORKSPACE_FILE_INDEX_MIN_MAX_ENTRIES);
    expect(result.truncated).toBe(true);
  });

  it('根路径不存在时返回空结果且不抛错', async () => {
    const result = await collectWorkspaceFileIndex({
      rootPath: join(fixtureRoot, 'missing-root'),
    });

    expect(result).toEqual({ files: [], truncated: false, visited: 0 });
  });

  it('根路径是文件时返回空结果且不抛错', async () => {
    const rootFile = join(fixtureRoot, 'not-a-directory.txt');
    writeFileSync(rootFile, 'fixture\n', 'utf8');

    const result = await collectWorkspaceFileIndex({ rootPath: rootFile });

    expect(result).toEqual({ files: [], truncated: false, visited: 0 });
  });

  testWithUnreadableDir('目录不可读时跳过该目录且不抛错', async () => {
    const root = createFixtureRoot('unreadable');
    writeFixtureFile(root, 'visible.txt');
    const blockedDir = join(root, 'blocked');
    writeFixtureFile(root, join('blocked', 'hidden.txt'));
    chmodSync(blockedDir, 0o000);

    try {
      const result = await collectWorkspaceFileIndex({ rootPath: root });

      expect(result.files).toEqual(['visible.txt']);
    } finally {
      chmodSync(blockedDir, 0o755);
    }
  });
});

function relativePaths(index: { files: readonly { relativePath: string }[] }): string[] {
  return index.files.map((entry) => entry.relativePath);
}

describe('getWorkspaceFileIndex 缓存', () => {
  beforeEach(() => {
    __resetWorkspaceFileIndexCacheForTest();
  });

  it('派生 label / lowerLabel / lowerPath / depth 与目录集合', async () => {
    const root = createFixtureRoot('cache-derived');
    writeFixtureFile(root, join('apps', 'web', 'src', 'App.tsx'));
    writeFixtureFile(root, 'README.md');

    const index = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });

    expect(index.rootPath).toBe(root);
    expect(index.builtAt).toBe(1_000);
    expect(relativePaths(index)).toEqual(['README.md', 'apps/web/src/App.tsx']);
    expect(index.directories).toEqual(['apps', 'apps/web', 'apps/web/src']);
    expect(index.files.find((entry) => entry.relativePath === 'README.md')).toMatchObject({
      label: 'README.md',
      lowerLabel: 'readme.md',
      lowerPath: 'readme.md',
      depth: 1,
    });
    expect(
      index.files.find((entry) => entry.relativePath === 'apps/web/src/App.tsx'),
    ).toMatchObject({
      label: 'App.tsx',
      lowerLabel: 'app.tsx',
      lowerPath: 'apps/web/src/app.tsx',
      depth: 4,
    });
  });

  it('TTL 内命中缓存，新建文件不可见', async () => {
    const root = createFixtureRoot('cache-hit');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(relativePaths(first)).toEqual(['first.txt']);

    writeFixtureFile(root, 'second.txt');

    const warm = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(warm).toBe(first);
    expect(relativePaths(warm)).toEqual(['first.txt']);
  });

  it('TTL 到期后先返回旧索引，重建排进后台（stale-while-revalidate）', async () => {
    const root = createFixtureRoot('cache-expired');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    const stale = await getWorkspaceFileIndex({
      rootPath: root,
      now: 1_000 + WORKSPACE_FILE_INDEX_CACHE_TTL_MS,
    });

    // 请求路径不等重建：拿到的还是过期那一份（这正是「不卡」的来源）。
    expect(stale).toBe(first);
    expect(relativePaths(stale)).toEqual(['first.txt']);

    // 后台重建完成后，新文件才进索引。
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();
    const refreshed = await getWorkspaceFileIndex({
      rootPath: root,
      now: 1_000 + WORKSPACE_FILE_INDEX_CACHE_TTL_MS + 1,
    });
    expect(relativePaths(refreshed)).toEqual(['first.txt', 'second.txt']);
  });

  it('并发冷启动只遍历一次（按根目录单飞）', async () => {
    const root = createFixtureRoot('cache-single-flight');
    writeFixtureFile(root, 'only.txt');

    const [first, second, third] = await Promise.all([
      getWorkspaceFileIndex({ rootPath: root }),
      getWorkspaceFileIndex({ rootPath: root }),
      getWorkspaceFileIndex({ rootPath: root }),
    ]);

    expect(first).toBe(second);
    expect(second).toBe(third);
  });

  it('warmWorkspaceFileIndex 会在后台建好索引，首次检索直接命中', async () => {
    const root = createFixtureRoot('cache-warm');
    writeFixtureFile(root, 'warmed.txt');

    warmWorkspaceFileIndex({ rootPath: root });
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();

    const index = await getWorkspaceFileIndex({ rootPath: root });
    expect(relativePaths(index)).toEqual(['warmed.txt']);
  });

  it('warmWorkspaceFileIndex 不为不存在的目录写入空索引', async () => {
    const root = join(fixtureRoot, 'missing-warm-root');
    const before = getWorkspaceFileIndexVersion(root);

    warmWorkspaceFileIndex({ rootPath: root });
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();

    // 没有建立过索引 ⇒ 版本不前进（空结果没被当成一份「已建好」的索引缓存下来）。
    expect(getWorkspaceFileIndexVersion(root)).toBe(before);
  });

  it('失效后自动后台重建，下一次检索无需等待', async () => {
    const root = createFixtureRoot('cache-invalidate-rebuild');
    writeFixtureFile(root, 'first.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    invalidateWorkspaceFileIndex(root);
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();

    const rebuilt = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(relativePaths(rebuilt)).toEqual(['first.txt', 'second.txt']);
  });

  it('内容没变的过期重建不推进索引版本（预览不被无谓刷新）', async () => {
    const root = createFixtureRoot('cache-version-dedupe');
    writeFixtureFile(root, 'same.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const versionAfterBuild = getWorkspaceFileIndexVersion(root);

    await getWorkspaceFileIndex({
      rootPath: root,
      now: 1_000 + WORKSPACE_FILE_INDEX_CACHE_TTL_MS,
    });
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();

    expect(getWorkspaceFileIndexVersion(root)).toBe(versionAfterBuild);
  });

  it('构建期间的写盘不会把结果标成新鲜（否则要等满 TTL 才看得到新文件）', async () => {
    const root = createFixtureRoot('cache-invalidate-during-build');
    writeFixtureFile(root, 'first.txt');

    // 首次构建（缓存里还没有条目）：开始遍历后立刻模拟 agent 写盘 + 失效。
    const building = getWorkspaceFileIndex({ rootPath: root });
    writeFixtureFile(root, 'second.txt');
    invalidateWorkspaceFileIndex(root);
    const built = await building;

    // 这一轮可能漏掉 second.txt，因此必须被标成「立刻过期」。
    expect(built.builtAt).toBe(0);

    // 下一次检索立刻返回它（不阻塞），并在后台重建出完整清单。
    const stale = await getWorkspaceFileIndex({ rootPath: root });
    expect(stale).toBe(built);
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();
    const refreshed = await getWorkspaceFileIndex({ rootPath: root });
    expect(relativePaths(refreshed)).toEqual(['first.txt', 'second.txt']);
  });

  it('辅助状态表按上限淘汰，不随访问过的根目录无限增长', async () => {
    for (let index = 0; index < WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES + 20; index += 1) {
      const root = createFixtureRoot(`aux-bound-${String(index)}`);
      await getWorkspaceFileIndex({ rootPath: root });
    }

    const aux = __getWorkspaceFileIndexAuxStateSizeForTest();
    expect(aux.interest).toBeLessThanOrEqual(WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES);
    expect(aux.lastBackgroundBuild).toBeLessThanOrEqual(WORKSPACE_FILE_INDEX_AUX_STATE_MAX_ENTRIES);
  });

  it('invalidateWorkspaceFileIndex(root) 后新建文件可见', async () => {
    const root = createFixtureRoot('cache-invalidate-root');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    invalidateWorkspaceFileIndex(root);

    const rebuilt = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(rebuilt).not.toBe(first);
    expect(relativePaths(rebuilt)).toEqual(['first.txt', 'second.txt']);
  });

  it('invalidateWorkspaceFileIndex(无关路径) 保持缓存命中', async () => {
    const root = createFixtureRoot('cache-unrelated');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    invalidateWorkspaceFileIndex(join(fixtureRoot, 'unrelated-path'));

    const warm = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(warm).toBe(first);
    expect(relativePaths(warm)).toEqual(['first.txt']);
  });

  it('forceRefresh 忽略 TTL 内的新鲜缓存并返回最新文件清单', async () => {
    const root = createFixtureRoot('cache-force-refresh');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    const cached = await getWorkspaceFileIndex({ rootPath: root, now: 1_001 });
    expect(cached).toBe(first);

    const refreshed = await getWorkspaceFileIndex({
      rootPath: root,
      now: 1_002,
      forceRefresh: true,
    });
    expect(refreshed).not.toBe(first);
    expect(relativePaths(refreshed)).toEqual(['first.txt', 'second.txt']);
  });

  it('invalidateWorkspaceFileIndex 的前缀比较不会误伤同前缀兄弟目录', async () => {
    const root = createFixtureRoot('cache-prefix');
    const sibling = createFixtureRoot('cache-prefix-suffix');
    writeFixtureFile(root, 'first.txt');
    writeFixtureFile(sibling, 'first.txt');
    const rootIndex = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const siblingIndex = await getWorkspaceFileIndex({ rootPath: sibling, now: 1_000 });

    invalidateWorkspaceFileIndex(root);

    expect(await getWorkspaceFileIndex({ rootPath: root, now: 1_000 })).not.toBe(rootIndex);
    expect(await getWorkspaceFileIndex({ rootPath: sibling, now: 1_000 })).toBe(siblingIndex);
  });

  it('invalidateWorkspaceFileIndex 无参数时清空全部缓存', async () => {
    const root = createFixtureRoot('cache-clear-all');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });

    invalidateWorkspaceFileIndex();

    expect(await getWorkspaceFileIndex({ rootPath: root, now: 1_000 })).not.toBe(first);
  });

  it('__resetWorkspaceFileIndexCacheForTest 让下一次调用重新构建', async () => {
    const root = createFixtureRoot('cache-reset');
    writeFixtureFile(root, 'first.txt');
    const first = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    writeFixtureFile(root, 'second.txt');

    __resetWorkspaceFileIndexCacheForTest();

    const rebuilt = await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(rebuilt).not.toBe(first);
    expect(relativePaths(rebuilt)).toEqual(['first.txt', 'second.txt']);
  });

  it('超过缓存上限时淘汰 builtAt 最小的根目录', async () => {
    const roots: string[] = [];
    for (let index = 0; index <= WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES; index += 1) {
      const root = createFixtureRoot(`cache-evict-${String(index)}`);
      writeFixtureFile(root, 'first.txt');
      roots.push(root);
      await getWorkspaceFileIndex({ rootPath: root, now: 1_000 + index });
    }

    const oldestRoot = roots[0]!;
    writeFixtureFile(oldestRoot, 'second.txt');

    const rebuilt = await getWorkspaceFileIndex({ rootPath: oldestRoot, now: 1_000 });
    expect(relativePaths(rebuilt)).toEqual(['first.txt', 'second.txt']);
  });

  it('多根目录交替服务时 .agentignore 不再影响索引可见性（内置敏感模式仍生效）', async () => {
    const rootA = createFixtureRoot('cross-root-a');
    const rootB = createFixtureRoot('cross-root-b');
    for (const root of [rootA, rootB]) {
      writeFixtureFile(root, 'kept.txt');
      writeFixtureFile(root, 'anchored-only-in-a.txt');
      writeFixtureFile(root, join('secret-dir-a', 'inner.txt'));
      writeFixtureFile(root, '.env');
    }
    writeFixtureFile(rootA, '.agentignore', '/anchored-only-in-a.txt\nsecret-dir-a/\n');
    writeFixtureFile(rootB, '.agentignore', 'nothing-at-all\n');

    await defaultIgnoreManager.loadRules(rootA);
    const firstA = await getWorkspaceFileIndex({ rootPath: rootA, now: 1_000 });
    expect(relativePaths(firstA)).toContain('kept.txt');
    expect(relativePaths(firstA)).toContain('anchored-only-in-a.txt');
    expect(relativePaths(firstA)).toContain('secret-dir-a/inner.txt');
    expect(relativePaths(firstA)).not.toContain('.env');

    await defaultIgnoreManager.loadRules(rootB);
    const indexB = await getWorkspaceFileIndex({ rootPath: rootB, now: 1_000 });
    expect(relativePaths(indexB)).toContain('anchored-only-in-a.txt');
    expect(relativePaths(indexB)).toContain('secret-dir-a/inner.txt');
    expect(relativePaths(indexB)).not.toContain('.env');

    invalidateWorkspaceFileIndex(rootA);
    const rebuiltA = await getWorkspaceFileIndex({ rootPath: rootA, now: 2_000 });
    expect(relativePaths(rebuiltA)).toContain('kept.txt');
    expect(relativePaths(rebuiltA)).toContain('anchored-only-in-a.txt');
    expect(relativePaths(rebuiltA)).toContain('secret-dir-a/inner.txt');
  });
});

describe('getWorkspaceFileIndexVersion', () => {
  beforeEach(() => {
    __resetWorkspaceFileIndexCacheForTest();
  });

  it('首次读取建立基线，构建后版本前进且缓存命中不再前进', async () => {
    const root = createFixtureRoot('version-build');
    writeFixtureFile(root, 'a.txt');

    const baseline = getWorkspaceFileIndexVersion(root);

    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const afterBuild = getWorkspaceFileIndexVersion(root);
    expect(afterBuild).toBeGreaterThan(baseline);

    await getWorkspaceFileIndex({ rootPath: root, now: 1_001 });
    expect(getWorkspaceFileIndexVersion(root)).toBe(afterBuild);
  });

  it('版本单调不减：连续构建 / 失效只前进', async () => {
    const root = createFixtureRoot('version-monotonic');
    writeFixtureFile(root, 'a.txt');

    const seen: number[] = [getWorkspaceFileIndexVersion()];
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    seen.push(getWorkspaceFileIndexVersion());
    invalidateWorkspaceFileIndex(root);
    seen.push(getWorkspaceFileIndexVersion());
    await getWorkspaceFileIndex({ rootPath: root, now: 2_000 });
    seen.push(getWorkspaceFileIndexVersion());

    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]!).toBeGreaterThanOrEqual(seen[index - 1]!);
    }
    expect(seen[seen.length - 1]!).toBeGreaterThan(seen[0]!);
  });

  it('revalidate 只在文件清单真的变化时推进版本：只读命令不触发预览刷新', async () => {
    const root = createFixtureRoot('version-revalidate');
    writeFixtureFile(root, 'a.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const before = getWorkspaceFileIndexVersion(root);

    // 只读命令场景：文件清单未变（只有内容 / 无变化）。
    writeFixtureFile(root, 'a.txt', 'changed content\n');
    revalidateWorkspaceFileIndex(root);
    expect(getWorkspaceFileIndexVersion(root)).toBe(before);
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();
    expect(getWorkspaceFileIndexVersion(root)).toBe(before);

    // shell 真创建了新文件 → 后台重建发现清单变化后才推进版本。
    writeFixtureFile(root, 'b.txt');
    revalidateWorkspaceFileIndex(root);
    expect(getWorkspaceFileIndexVersion(root)).toBe(before);
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();
    expect(getWorkspaceFileIndexVersion(root)).toBeGreaterThan(before);
  });

  it('revalidate 不清空缓存条目（保留重建基线，供 hasSameFileList 对比）', async () => {
    const root = createFixtureRoot('version-revalidate-keeps-cache');
    writeFixtureFile(root, 'a.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const before = getWorkspaceFileIndexVersion(root);

    revalidateWorkspaceFileIndex(root);
    // 缓存条目仍在（只是标过期），读取会返回旧索引并排后台重建。
    const cached = await getWorkspaceFileIndex({ rootPath: root, now: 1_001 });
    expect(relativePaths(cached)).toEqual(['a.txt']);
    await __flushWorkspaceFileIndexBackgroundBuildsForTest();
    expect(getWorkspaceFileIndexVersion(root)).toBe(before);
  });

  it('前缀分支失效推进被命中的根目录版本', async () => {
    const root = createFixtureRoot('version-prefix');
    writeFixtureFile(root, 'a.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const before = getWorkspaceFileIndexVersion(root);

    invalidateWorkspaceFileIndex(root);

    expect(getWorkspaceFileIndexVersion(root)).toBeGreaterThan(before);
  });

  it('无参数失效推进全部已知根目录版本', async () => {
    const rootA = createFixtureRoot('version-clear-all-a');
    const rootB = createFixtureRoot('version-clear-all-b');
    writeFixtureFile(rootA, 'a.txt');
    writeFixtureFile(rootB, 'b.txt');
    await getWorkspaceFileIndex({ rootPath: rootA, now: 1_000 });
    await getWorkspaceFileIndex({ rootPath: rootB, now: 1_000 });
    const beforeA = getWorkspaceFileIndexVersion(rootA);
    const beforeB = getWorkspaceFileIndexVersion(rootB);

    invalidateWorkspaceFileIndex();

    expect(getWorkspaceFileIndexVersion(rootA)).toBeGreaterThan(beforeA);
    expect(getWorkspaceFileIndexVersion(rootB)).toBeGreaterThan(beforeB);
  });

  it('子路径失效时其祖先根目录版本同样前进', async () => {
    const root = createFixtureRoot('version-ancestor');
    const filePath = writeFixtureFile(root, join('src', 'index.ts'));
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    const before = getWorkspaceFileIndexVersion(root);

    invalidateWorkspaceFileIndex(filePath);

    expect(getWorkspaceFileIndexVersion(root)).toBeGreaterThan(before);
  });

  it('失效一个根目录不会改变其它根目录（含从未构建者）的版本', async () => {
    const rootA = createFixtureRoot('version-isolation-a');
    const rootB = createFixtureRoot('version-isolation-b');
    const rootC = createFixtureRoot('version-isolation-c');
    writeFixtureFile(rootA, 'a.txt');
    writeFixtureFile(rootB, 'b.txt');
    await getWorkspaceFileIndex({ rootPath: rootA, now: 1_000 });
    await getWorkspaceFileIndex({ rootPath: rootB, now: 1_000 });
    const beforeB = getWorkspaceFileIndexVersion(rootB);
    // rootC 从未构建，首次读取建立基线后也不应被无关失效波及。
    const beforeC = getWorkspaceFileIndexVersion(rootC);

    invalidateWorkspaceFileIndex(rootA);

    expect(getWorkspaceFileIndexVersion(rootB)).toBe(beforeB);
    expect(getWorkspaceFileIndexVersion(rootC)).toBe(beforeC);
  });

  it('__resetWorkspaceFileIndexCacheForTest 清空版本状态', async () => {
    const root = createFixtureRoot('version-reset');
    writeFixtureFile(root, 'a.txt');
    await getWorkspaceFileIndex({ rootPath: root, now: 1_000 });
    expect(getWorkspaceFileIndexVersion(root)).toBeGreaterThan(0);

    __resetWorkspaceFileIndexCacheForTest();

    expect(getWorkspaceFileIndexVersion()).toBe(0);
    expect(getWorkspaceFileIndexVersion(root)).toBe(0);
  });
});
