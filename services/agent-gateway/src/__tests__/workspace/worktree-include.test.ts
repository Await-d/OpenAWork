import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  materializeWorktreeIncludes,
  parseWorktreeIncludeText,
  readWorktreeIncludeConfig,
} from '../../workspace/worktree-include.js';

describe('worktree include', () => {
  it('解析注释、复制项与 shared: 目录，拒绝逃逸路径', () => {
    const config = parseWorktreeIncludeText(
      [
        '# 本地环境文件',
        '.env.local',
        'config/*.json',
        'shared:node_modules',
        'shared: node_modules ',
        '../outside',
        '/absolute/path',
        'shared:../escape',
        '.git/config',
      ].join('\n'),
    );
    expect(config).toEqual({
      entries: ['.env.local', 'config/*.json'],
      sharedDirs: ['node_modules'],
      hasConfig: true,
    });
  });

  it('不存在配置文件时返回空配置', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'openawork-include-empty-'));
    await expect(readWorktreeIncludeConfig(repo)).resolves.toEqual({
      entries: [],
      sharedDirs: [],
      hasConfig: false,
    });
  });

  it('复制字面路径与 glob 文件，并链接共享目录；不覆盖已有文件', async () => {
    const base = mkdtempSync(join(tmpdir(), 'openawork-include-'));
    const repo = join(base, 'repo');
    const worktree = join(base, 'wt');
    mkdirSync(join(repo, 'config'), { recursive: true });
    mkdirSync(join(repo, 'node_modules/pkg'), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(repo, '.worktreeinclude'),
      'config/*.json\n.env.local\nshared:node_modules\n',
    );
    writeFileSync(join(repo, 'config', 'a.json'), '{"a":1}');
    writeFileSync(join(repo, 'config', 'ignore.txt'), 'no');
    writeFileSync(join(repo, '.env.local'), 'SECRET=1');
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports=1');

    const result = await materializeWorktreeIncludes({ repoRoot: repo, worktreeRoot: worktree });
    expect(result.copiedFiles).toBe(2);
    expect(result.linkedDirs).toBe(1);
    expect(readFileSync(join(worktree, 'config', 'a.json'), 'utf8')).toBe('{"a":1}');
    expect(existsSync(join(worktree, 'config', 'ignore.txt'))).toBe(false);
    expect(readFileSync(join(worktree, '.env.local'), 'utf8')).toBe('SECRET=1');
    expect(lstatSync(join(worktree, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(worktree, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe(
      'module.exports=1',
    );

    writeFileSync(join(worktree, '.env.local'), 'LOCAL=1');
    const second = await materializeWorktreeIncludes({ repoRoot: repo, worktreeRoot: worktree });
    expect(second.copiedFiles).toBe(0);
    expect(second.linkedDirs).toBe(0);
    expect(readFileSync(join(worktree, '.env.local'), 'utf8')).toBe('LOCAL=1');
  });
});
