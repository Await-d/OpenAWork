import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { defaultGitRunner } from '../../../workspace/git/executor.js';
import {
  decodeLogCursor,
  encodeLogCursor,
  parseGitBlame,
  parseGitLog,
  readGitBlame,
  readGitLog,
} from '../../../workspace/git/history.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * 历史层回归（真实 git）。
 *
 * 断言对象都是「只有真实 git 才会给出」的形状：
 *  - 提交信息里带竖线 / 中文时字段是否错位（分隔符选择的正确性）；
 *  - 分页游标是否真的不重不漏（`--skip` 会漂移，`^@` 不会）；
 *  - blame 的未提交行（全零 hash）是否被单独标记；
 *  - 区间超出文件末尾时是否安静降级而不是报错。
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-history-')));
  roots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-history-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

/** 追加一行并提交，返回该提交的 hash。 */
function commitLine(root: string, file: string, line: string, message: string): string {
  writeFileSync(join(root, file), `${line}\n`, { flag: 'a' });
  runGit(root, ['add', '--', file]);
  runGit(root, ['commit', '-q', '-m', message]);
  return runGit(root, ['rev-parse', 'HEAD']).trim();
}

async function contextFor(root: string) {
  const location = await locateGitRepo(defaultGitRunner, root);
  return { location, runner: defaultGitRunner };
}

// ─── 纯解析 ────────────────────────────────────────────────────────────────

describe('parseGitLog', () => {
  it('提交信息里带竖线不错位（分隔符是控制字符而不是 |）', () => {
    const stdout = [
      '\u001e',
      [
        'abc123',
        'abc123',
        'fix: a|b|c',
        '张三',
        'z@example.com',
        '2026-01-01T00:00:00+08:00',
        '',
        '',
      ].join('\u001f'),
    ].join('');

    const [commit] = parseGitLog(stdout);
    expect(commit?.subject).toBe('fix: a|b|c');
    expect(commit?.authorName).toBe('张三');
  });

  it('多个父提交（合并）与装饰被正确拆分', () => {
    const stdout = [
      '\u001e',
      [
        'h',
        'h',
        'merge',
        'n',
        'e',
        '2026-01-01T00:00:00Z',
        'p1 p2',
        'HEAD -> main, origin/main, tag: v1',
      ].join('\u001f'),
    ].join('');

    const [commit] = parseGitLog(stdout);
    expect(commit?.parents).toEqual(['p1', 'p2']);
    expect(commit?.refs).toEqual(['HEAD -> main', 'origin/main', 'tag: v1']);
  });

  it('根提交没有父', () => {
    const stdout = [
      '\u001e',
      ['h', 'h', 'root', 'n', 'e', '2026-01-01T00:00:00Z', '', ''].join('\u001f'),
    ].join('');
    expect(parseGitLog(stdout)[0]?.parents).toEqual([]);
    expect(parseGitLog(stdout)[0]?.refs).toEqual([]);
  });

  it('空输出返回空数组', () => {
    expect(parseGitLog('')).toEqual([]);
  });
});

describe('游标编码', () => {
  it('往返一致', () => {
    const cursor = encodeLogCursor('abcdef1234567890', 19);
    expect(decodeLogCursor(cursor)).toEqual({ hash: 'abcdef1234567890', index: 19 });
  });

  it('非法游标返回 null（路由层据此回 400，而不是静默退回第一页）', () => {
    expect(decodeLogCursor('not-a-cursor')).toBeNull();
    expect(decodeLogCursor('xyz:1')).toBeNull();
    expect(decodeLogCursor('abcdef:abc')).toBeNull();
  });
});

describe('parseGitBlame', () => {
  it('未提交行（全零 hash）被单独标记', () => {
    const stdout = [
      '0000000000000000000000000000000000000000 1 1 1',
      'author Not Committed Yet',
      'author-time 1767225600',
      '\tconst a = 1;',
      '',
    ].join('\n');

    const [line] = parseGitBlame(stdout);
    expect(line?.uncommitted).toBe(true);
    expect(line?.content).toBe('const a = 1;');
    expect(line?.line).toBe(1);
  });

  it('真实提交行：hash / 作者 / 时间 / 内容', () => {
    const stdout = [
      'abcdef1234567890abcdef1234567890abcdef12 3 3 1',
      'author 张三',
      'author-time 1767225600',
      '\tconst b = 2;',
      '',
    ].join('\n');

    const [line] = parseGitBlame(stdout);
    expect(line).toMatchObject({
      authorName: '张三',
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      content: 'const b = 2;',
      line: 3,
      shortCommit: 'abcdef12',
      uncommitted: false,
    });
    expect(line?.authorDate).toBe(new Date(1767225600 * 1000).toISOString());
  });
});

// ─── 真实 git ──────────────────────────────────────────────────────────────

describe('readGitLog（真实 git）', () => {
  it('首屏按时间倒序返回，nextCursor 在有更多时非空', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'l1', '第一条');
    commitLine(root, 'a.txt', 'l2', '第二条');
    commitLine(root, 'a.txt', 'l3', '第三条');

    const page = await readGitLog(await contextFor(root), { limit: 2 });
    expect(page.commits.map((commit) => commit.subject)).toEqual(['第三条', '第二条']);
    expect(page.nextCursor).not.toBeNull();
  });

  it('翻页不重不漏（游标用 ^@ 排除父提交，不用 --skip）', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'l1', 'c1');
    commitLine(root, 'a.txt', 'l2', 'c2');
    commitLine(root, 'a.txt', 'l3', 'c3');
    commitLine(root, 'a.txt', 'l4', 'c4');

    const ctx = await contextFor(root);
    const first = await readGitLog(ctx, { limit: 2 });
    const second = await readGitLog(ctx, { cursor: first.nextCursor ?? '', limit: 2 });

    expect(first.commits.map((commit) => commit.subject)).toEqual(['c4', 'c3']);
    expect(second.commits.map((commit) => commit.subject)).toEqual(['c2', 'c1']);
    // 两页无交集。
    const firstHashes = new Set(first.commits.map((commit) => commit.hash));
    expect(second.commits.some((commit) => firstHashes.has(commit.hash))).toBe(false);
  });

  it('最后一页 nextCursor 为 null', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'l1', 'only');
    const page = await readGitLog(await contextFor(root), { limit: 20 });
    expect(page.commits).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
  });

  it('按文件过滤只返回影响该文件的提交', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'a1', 'touch a');
    commitLine(root, 'b.txt', 'b1', 'touch b');
    commitLine(root, 'a.txt', 'a2', 'touch a again');

    const page = await readGitLog(await contextFor(root), { filePath: 'a.txt' });
    expect(page.commits.map((commit) => commit.subject)).toEqual(['touch a again', 'touch a']);
  });

  it('空仓库（无 HEAD）时报错而不是返回空页', async () => {
    const root = createRepo();
    // 空仓库没有 HEAD，`git log` 会 `fatal: does not have any commits yet`。
    await expect(readGitLog(await contextFor(root))).rejects.toThrow();
  });

  it('非法游标被拒绝', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'l1', 'c1');
    await expect(readGitLog(await contextFor(root), { cursor: 'garbage' })).rejects.toThrow(
      '分页游标无效',
    );
  });

  it('中文提交信息原样保留', async () => {
    const root = createRepo();
    commitLine(root, 'a.txt', 'l1', '修复：中文路径无法暂存');
    const page = await readGitLog(await contextFor(root));
    expect(page.commits[0]?.subject).toBe('修复：中文路径无法暂存');
  });
});

describe('readGitBlame（真实 git）', () => {
  it('可见区间内每行都带归属与内容', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'line1\nline2\nline3\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);

    const result = await readGitBlame(await contextFor(root), {
      endLine: 3,
      filePath: 'a.txt',
      startLine: 1,
    });

    expect(result.clamped).toBe(false);
    expect(result.lines.map((line) => line.line)).toEqual([1, 2, 3]);
    expect(result.lines.map((line) => line.content)).toEqual(['line1', 'line2', 'line3']);
    expect(result.lines.every((line) => !line.uncommitted)).toBe(true);
  });

  it('工作区未提交的改动被标记为 uncommitted', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'committed\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    // 追加一行但不提交。
    writeFileSync(join(root, 'a.txt'), 'committed\nnot-yet\n');

    const result = await readGitBlame(await contextFor(root), {
      endLine: 2,
      filePath: 'a.txt',
      startLine: 1,
    });

    const second = result.lines.find((line) => line.line === 2);
    expect(second?.uncommitted).toBe(true);
    expect(result.lines.find((line) => line.line === 1)?.uncommitted).toBe(false);
  });

  it('区间超出文件末尾时收敛到实际行数并标记 clamped（git 不报错）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'only-one\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);

    const result = await readGitBlame(await contextFor(root), {
      endLine: 100,
      filePath: 'a.txt',
      startLine: 1,
    });

    // git blame -L 1,100 对单行文件**不报错**，只返回第 1 行（实测）。
    // 因此 clamped 必须由「请求 100 行、实际回来 1 行」推出来，而不是靠捕获异常。
    expect(result.clamped).toBe(true);
    expect(result.lines.map((line) => line.content)).toEqual(['only-one']);
  });

  it('区间过长时拒绝（too_large，避免整文件 blame 拖死事件循环）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'x\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);

    await expect(
      readGitBlame(await contextFor(root), {
        endLine: 5000,
        filePath: 'a.txt',
        startLine: 1,
      }),
    ).rejects.toThrow('blame 区间过长');
  });
});
