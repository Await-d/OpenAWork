import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  appendIgnorePaths,
  readIgnoreLines,
  toIgnorePattern,
} from '../../../workspace/git/gitignore.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * `.gitignore` 编辑层回归（真实 git）。
 *
 * 核心断言不是「字符串写对了」，而是「**规则真的生效**」——这一层的失败形态是静默的：
 * 规则写进文件、`git status` 照旧列出那个文件。因此每条转义用例都用
 * `git check-ignore` 复核，而不是只比较字符串。
 */

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
  roots.length = 0;
});

function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

function createRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-gitignore-')));
  roots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'gitignore-test@example.com']);
  return root;
}

async function contextFor(workTree: string) {
  const location = await locateGitRepo(defaultGitRunner, workTree);
  return { runner: defaultGitRunner, location };
}

/** `git check-ignore` 的真实结论（不是我们自己的推断）。 */
function isReallyIgnored(root: string, path: string): boolean {
  try {
    runGit(root, ['check-ignore', '-q', '--', path]);
    return true;
  } catch {
    return false;
  }
}

describe('toIgnorePattern', () => {
  it('普通文件名原样保留', () => {
    expect(toIgnorePattern('src/a.ts')).toBe('src/a.ts');
  });

  it('行首 # 要转义（否则整行变注释，规则完全失效）', () => {
    expect(toIgnorePattern('#hash.txt')).toBe('\\#hash.txt');
  });

  it('行首 ! 要转义（否则变取反，还会影响别的规则）', () => {
    expect(toIgnorePattern('!bang.txt')).toBe('\\!bang.txt');
  });

  it('glob 元字符要转义（否则误伤别的文件）', () => {
    expect(toIgnorePattern('a[1].txt')).toBe('a\\[1\\].txt');
    expect(toIgnorePattern('a*b.txt')).toBe('a\\*b.txt');
    expect(toIgnorePattern('a?b.txt')).toBe('a\\?b.txt');
  });

  it('反斜杠先于其它字符转义（顺序错了会得到双反斜杠）', () => {
    expect(toIgnorePattern('a\\b.txt')).toBe('a\\\\b.txt');
  });

  it('空格不转义（实测直接生效）', () => {
    expect(toIgnorePattern('with space.txt')).toBe('with space.txt');
  });

  it('目录补尾斜杠，并去掉多余的尾斜杠', () => {
    expect(toIgnorePattern('dist', true)).toBe('dist/');
    expect(toIgnorePattern('dist/', true)).toBe('dist/');
    expect(toIgnorePattern('./dist', true)).toBe('dist/');
  });

  it('空路径报可读错误', () => {
    expect(() => toIgnorePattern('   '.trim())).toThrow(/不能为空/);
    expect(() => toIgnorePattern('/')).toThrow(/不能为空/);
  });
});

describe('readIgnoreLines', () => {
  it('文件不存在时返回空数组（不是错误）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    expect(await readIgnoreLines(ctx)).toEqual([]);
  });
});

describe('appendIgnorePaths（真实仓库，逐条验证规则生效）', () => {
  it('文件不存在时创建，且特殊文件名真的被忽略', async () => {
    const root = createRepo();
    for (const name of ['#hash.txt', '!bang.txt', 'a[1].txt', 'a1.txt', 'with space.txt']) {
      writeFileSync(join(root, name), 'x\n');
    }
    const ctx = await contextFor(root);

    const result = await appendIgnorePaths(ctx, [
      '#hash.txt',
      '!bang.txt',
      'a[1].txt',
      'with space.txt',
    ]);

    expect(result.added).toEqual(['\\#hash.txt', '\\!bang.txt', 'a\\[1\\].txt', 'with space.txt']);
    expect(result.ineffective).toEqual([]);
    // 关键：git 自己的判定，而不是我们的推断。
    expect(isReallyIgnored(root, '#hash.txt')).toBe(true);
    expect(isReallyIgnored(root, '!bang.txt')).toBe(true);
    expect(isReallyIgnored(root, 'a[1].txt')).toBe(true);
    expect(isReallyIgnored(root, 'with space.txt')).toBe(true);
    // 误伤检查：`a1.txt` 不该被 `a[1].txt` 的规则带走。
    expect(isReallyIgnored(root, 'a1.txt')).toBe(false);
  });

  it('保留原有内容（注释与已有规则），只在末尾追加', async () => {
    const root = createRepo();
    writeFileSync(join(root, '.gitignore'), '# 构建产物\nnode_modules/\ndist/\n');
    writeFileSync(join(root, 'new.log'), 'x\n');
    const ctx = await contextFor(root);

    const result = await appendIgnorePaths(ctx, ['new.log']);

    expect(result.added).toEqual(['new.log']);
    const content = readFileSync(join(root, '.gitignore'), 'utf8');
    expect(content).toContain('# 构建产物');
    expect(content).toContain('node_modules/');
    expect(content).toContain('dist/');
    expect(content.trimEnd().endsWith('new.log')).toBe(true);
    expect(isReallyIgnored(root, 'new.log')).toBe(true);
  });

  it('原文件末尾没有换行时不会粘坏最后一行', async () => {
    const root = createRepo();
    // 注意：故意不加尾换行。
    writeFileSync(join(root, '.gitignore'), 'node_modules/');
    writeFileSync(join(root, 'x.log'), 'x\n');
    const ctx = await contextFor(root);

    await appendIgnorePaths(ctx, ['x.log']);

    const lines = readFileSync(join(root, '.gitignore'), 'utf8').split('\n').filter(Boolean);
    // 粘连会得到 "node_modules/x.log" 一行 —— 两条规则同时失效。
    expect(lines).toEqual(['node_modules/', 'x.log']);
    // 目录规则要用「目录内路径」验证：`check-ignore -- node_modules`（无尾斜杠）
    // 对 `node_modules/` 这条规则返回 1（实测），不是实现的问题。
    expect(isReallyIgnored(root, 'node_modules/pkg/index.js')).toBe(true);
    expect(isReallyIgnored(root, 'x.log')).toBe(true);
  });

  it('幂等：已存在的规则不重复写入', async () => {
    const root = createRepo();
    writeFileSync(join(root, '.gitignore'), 'x.log\n');
    writeFileSync(join(root, 'x.log'), 'x\n');
    const ctx = await contextFor(root);

    const result = await appendIgnorePaths(ctx, ['x.log']);

    expect(result.added).toEqual([]);
    expect(result.skipped).toEqual(['x.log']);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('x.log\n');
  });

  it('同一批里的重复路径只写一条', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.log'), 'x\n');
    const ctx = await contextFor(root);

    const result = await appendIgnorePaths(ctx, ['a.log', 'a.log']);

    expect(result.added).toEqual(['a.log']);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('a.log\n');
  });

  it('工作区是仓库子目录时，写工作区根的 .gitignore（不越界改仓库根）', async () => {
    const root = createRepo();
    runGit(root, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const sub = join(root, 'packages', 'app');
    execFileSync('mkdir', ['-p', sub]);
    writeFileSync(join(sub, 'sub.log'), 'x\n');
    const ctx = await contextFor(sub);

    const result = await appendIgnorePaths(ctx, ['sub.log']);

    expect(result.added).toEqual(['sub.log']);
    // 规则落在子目录的 .gitignore，而不是仓库根。
    expect(readFileSync(join(sub, '.gitignore'), 'utf8')).toBe('sub.log\n');
    expect(() => readFileSync(join(root, '.gitignore'), 'utf8')).toThrow();
    expect(isReallyIgnored(root, 'packages/app/sub.log')).toBe(true);
  });

  it('空路径列表报可读错误', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    await expect(appendIgnorePaths(ctx, ['  ', ''])).rejects.toThrow(/不能为空/);
  });
});

describe('appendIgnorePaths 目录条目（尾斜杠）', () => {
  it('未跟踪目录（`dir/`）生成带斜杠的规则，且真的只匹配目录', async () => {
    const root = createRepo();
    execFileSync('mkdir', ['-p', join(root, 'mydir')]);
    writeFileSync(join(root, 'mydir', 'a.txt'), 'x\n');
    // 同名的**文件**也要存在：如果规则丢了尾斜杠，它会被一起误伤。
    writeFileSync(join(root, 'mydir-file'), 'x\n');
    const ctx = await contextFor(root);

    // status 用 --untracked-files=normal，未跟踪目录就是 `mydir/` 这个形状。
    const result = await appendIgnorePaths(ctx, ['mydir/']);

    expect(result.added).toEqual(['mydir/']);
    expect(result.ineffective).toEqual([]);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('mydir/\n');
    expect(isReallyIgnored(root, 'mydir/a.txt')).toBe(true);
  });

  it('文件条目不带斜杠，不会被当成目录规则', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'plain.txt'), 'x\n');
    const ctx = await contextFor(root);

    const result = await appendIgnorePaths(ctx, ['plain.txt']);

    expect(result.added).toEqual(['plain.txt']);
    expect(isReallyIgnored(root, 'plain.txt')).toBe(true);
  });
});
