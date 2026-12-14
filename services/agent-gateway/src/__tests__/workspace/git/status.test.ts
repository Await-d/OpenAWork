import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parsePorcelainV2Z } from '../../../workspace/git/status.js';
import type { GitFileStatus } from '../../../workspace/git/types.js';

/**
 * porcelain v2 `-z` 解析器（`workspace/git/status.ts`）的契约回归。
 *
 * 背景：旧的 `workspace-review.ts` 按 `\n` 切 v1 porcelain，并用 `code.includes('A')`
 * 猜状态，导致三类真实缺陷：
 *
 *  1. 冲突不可见：`UU` 落到「modified」、`AU`/`AA` 落到「added」，用户永远看不到
 *     「这里有冲突要解决」；
 *  2. 索引/工作区两轴被压成一轴：`MM`（已暂存 + 又有新改动）无法表达；
 *  3. 任何含引号、空格、换行的路径都会把行切错。
 *
 * `-z` 输出的记录是 **NUL 终止且从不加引号**的，所以本文件的 fixture 一律用真实
 * `\0` 拼接（`z()` 辅助函数），并专门覆盖「路径里带换行」这一只有 NUL 切分才活得
 * 下来的场景。
 */

/** 拼一条 `# ` 头部行：**头部以 `\n` 结尾**，与记录的 NUL 分隔符不是一回事。 */
function header(line: string): string {
  return `${line}\n`;
}

/** 用真实 `\0` 拼接 porcelain 记录；每条记录（含 rename 的 origPath）都以 `\0` 结尾。 */
function z(...items: readonly string[]): string {
  return `${items.join('\0')}\0`;
}

/** 头部块 + 记录体。 */
function porcelain(headers: readonly string[], ...items: readonly string[]): string {
  return [...headers.map(header), z(...items)].join('');
}

const BRANCH_MAIN: readonly string[] = [
  '# branch.oid 0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  '# branch.head main',
  '# branch.ab +0 -0',
];

/** 普通记录（`1`）：XY + 非子模块 + 全零 oid 占位 + 路径。 */
function ordinary(xy: string, path: string, sub = 'N...'): string {
  return `1 ${xy} ${sub} 100644 100644 100644 h1h2h3 h4h5h6 ${path}`;
}

describe('parsePorcelainV2Z —— 头部（branch）', () => {
  it('解析 oid / head / upstream / ahead / behind', () => {
    const stdout = porcelain(
      [
        '# branch.oid 0f1e2d3c4b5a69788796a5b4c3d2e1f0',
        '# branch.head feature/x',
        '# branch.upstream origin/feature/x',
        '# branch.ab +3 -2',
      ],
      '? a.txt',
    );

    expect(parsePorcelainV2Z(stdout).branch).toEqual({
      oid: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
      head: 'feature/x',
      upstream: 'origin/feature/x',
      ahead: 3,
      behind: 2,
    });
  });

  it('空仓库：(initial) 表示尚无 commit → oid 为 null', () => {
    const stdout = porcelain(['# branch.oid (initial)', '# branch.head main'], '? a.txt');

    expect(parsePorcelainV2Z(stdout).branch).toEqual({ oid: null, head: 'main' });
  });

  it('分离 HEAD：(detached) → head 为 null（不得回填 (detached) 字面量）', () => {
    const stdout = porcelain(['# branch.oid 0f1e2d3c', '# branch.head (detached)'], '? a.txt');

    expect(parsePorcelainV2Z(stdout).branch).toEqual({ oid: '0f1e2d3c', head: null });
  });

  it('缺 branch.ab 时**不产出** ahead/behind（unknown 与 0 对 UI 徽章意义不同）', () => {
    const stdout = porcelain(['# branch.oid 0f1e2d3c', '# branch.head main'], '? a.txt');
    const { branch } = parsePorcelainV2Z(stdout);

    expect(branch).toEqual({ oid: '0f1e2d3c', head: 'main' });
    expect('ahead' in branch).toBe(false);
    expect('behind' in branch).toBe(false);
  });

  it('空输入 → 默认空状态且不抛异常', () => {
    expect(parsePorcelainV2Z('')).toEqual({ branch: { head: null, oid: null }, entries: [] });
  });

  it('头部以 NUL 终止时同样解析（git 2.56 在 -z 下就是这样输出的）', () => {
    // 实测 git status --porcelain=v2 -z --branch 产出：
    //   # branch.oid <oid>\\0# branch.head main\\0u UU …\\0
    // 若只认换行符，第一条记录会连同最后一行头部一起被当成畸形数据丢掉。
    const stdout = z('# branch.oid 0f1e2d3c', '# branch.head main', '# branch.ab +1 -4', '? a.txt');
    const result = parsePorcelainV2Z(stdout);

    expect(result.branch).toEqual({ oid: '0f1e2d3c', head: 'main', ahead: 1, behind: 4 });
    expect(result.entries).toEqual([{ repoPath: 'a.txt', index: null, worktree: 'untracked' }]);
  });
});

describe('parsePorcelainV2Z —— X/Y 两轴的状态映射', () => {
  const cases: readonly {
    xy: string;
    index: GitFileStatus | null;
    worktree: GitFileStatus | null;
  }[] = [
    { xy: 'M.', index: 'modified', worktree: null },
    { xy: '.M', index: null, worktree: 'modified' },
    { xy: 'MM', index: 'modified', worktree: 'modified' },
    { xy: 'T.', index: 'typechanged', worktree: null },
    { xy: '.T', index: null, worktree: 'typechanged' },
    { xy: 'A.', index: 'added', worktree: null },
    { xy: '.D', index: null, worktree: 'deleted' },
    { xy: 'D.', index: 'deleted', worktree: null },
    { xy: 'R.', index: 'renamed', worktree: null },
    { xy: 'C.', index: 'copied', worktree: null },
    { xy: 'UU', index: 'conflicted', worktree: 'conflicted' },
  ];

  for (const item of cases) {
    it(`XY='${item.xy}' → index=${String(item.index)} / worktree=${String(item.worktree)}`, () => {
      const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary(item.xy, 'file.txt')));

      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]?.index).toBe(item.index);
      expect(result.entries[0]?.worktree).toBe(item.worktree);
    });
  }

  it('`MM` 同时保留两侧语义（v1 的 4 值 union 表达不了）', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary('MM', 'both.txt')));

    expect(result.entries[0]).toEqual({
      repoPath: 'both.txt',
      index: 'modified',
      worktree: 'modified',
    });
  });

  it('`?` 未跟踪：只有工作区侧，index 为 null', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '? a.txt'));

    expect(result.entries[0]).toEqual({ repoPath: 'a.txt', index: null, worktree: 'untracked' });
  });

  it('`!` 被忽略：只有工作区侧，语义为 ignored', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '! build/out.js'));

    expect(result.entries[0]).toEqual({
      repoPath: 'build/out.js',
      index: null,
      worktree: 'ignored',
    });
  });
});

describe('parsePorcelainV2Z —— 路径保真（不切行、不去引号、不做八进制转义）', () => {
  it('含空格的路径', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '? my file.txt'));

    expect(result.entries.map((entry) => entry.repoPath)).toEqual(['my file.txt']);
  });

  it('非 ASCII 路径原样返回（`-z` 不转义，配合 core.quotepath=false 不用解码）', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '? 中文文件.txt'));

    expect(result.entries[0]?.repoPath).toBe('中文文件.txt');
    expect(result.entries[0]?.repoPath).not.toContain('\\');
  });

  it('路径含字面量双引号时不剥引号', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '? he said "hi".txt'));

    expect(result.entries[0]?.repoPath).toBe('he said "hi".txt');
  });

  it('路径带尾随空格时保留尾随空格', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, '? trailing.txt '));

    expect(result.entries[0]?.repoPath).toBe('trailing.txt ');
  });

  it('路径含换行：只有按 NUL 切分才可能 round-trip', () => {
    const stdout = porcelain(BRANCH_MAIN, '? line\nbreak.txt', '? after.txt');
    const result = parsePorcelainV2Z(stdout);

    expect(result.entries.map((entry) => entry.repoPath)).toEqual(['line\nbreak.txt', 'after.txt']);
  });

  it('`1` 记录里含空格的路径不会被字段切分吃掉', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary('.M', 'dir/my file.txt')));

    expect(result.entries[0]?.repoPath).toBe('dir/my file.txt');
  });
});

describe('parsePorcelainV2Z —— `2` 记录的双字段错位陷阱', () => {
  it('rename 的 origPath 是独立 NUL 字段，吃掉它后续记录不得失序', () => {
    const stdout = porcelain(
      BRANCH_MAIN,
      // `2` 记录本体：XY=R.，第 9 个字段是 R100 相似度
      '2 R. N... 100644 100644 100644 h1h2h3 h4h5h6 R100 new name.txt',
      // 紧随其后的**独立字段**：origPath（不带 `2 ` 前缀，最容易被当成一条记录）
      'old name.txt',
      // 再跟一条普通记录，用来验证游标没有停在 origPath 上
      ordinary('.M', 'after.txt'),
    );

    expect(parsePorcelainV2Z(stdout).entries).toEqual([
      {
        repoPath: 'new name.txt',
        repoOriginalPath: 'old name.txt',
        index: 'renamed',
        worktree: null,
      },
      { repoPath: 'after.txt', index: null, worktree: 'modified' },
    ]);
  });

  it('copy 记录同样带独立 origPath 字段', () => {
    const stdout = porcelain(
      BRANCH_MAIN,
      '2 C. N... 100644 100644 100644 h1h2h3 h4h5h6 C75 副本.txt',
      '模板.txt',
    );

    expect(parsePorcelainV2Z(stdout).entries).toEqual([
      {
        repoPath: '副本.txt',
        repoOriginalPath: '模板.txt',
        index: 'copied',
        worktree: null,
      },
    ]);
  });

  it('rename 记录缺 origPath 字段（输出被截断）时不崩、不产生幽灵条目', () => {
    const stdout = porcelain(BRANCH_MAIN, '2 R. N... 100644 100644 100644 h1 h2 R90 new.txt');

    expect(parsePorcelainV2Z(stdout).entries).toEqual([
      { repoPath: 'new.txt', index: 'renamed', worktree: null },
    ]);
  });
});

describe('parsePorcelainV2Z —— `u` 记录的 7 种冲突码', () => {
  const conflicts: readonly { xy: string; kind: string }[] = [
    { xy: 'DD', kind: 'both_deleted' },
    { xy: 'AU', kind: 'added_by_us' },
    { xy: 'UD', kind: 'deleted_by_them' },
    { xy: 'UA', kind: 'added_by_them' },
    { xy: 'DU', kind: 'deleted_by_us' },
    { xy: 'AA', kind: 'both_added' },
    { xy: 'UU', kind: 'both_modified' },
  ];

  for (const item of conflicts) {
    it(`XY='${item.xy}' → conflict='${item.kind}' 且两侧都是 conflicted`, () => {
      const record = `u ${item.xy} N... 100644 100644 100644 100644 h1 h2 h3 conflict.txt`;
      const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, record));

      // 行分组（两侧 conflicted）与可执行语义（具体哪种冲突）必须同时给出。
      expect(result.entries[0]).toEqual({
        repoPath: 'conflict.txt',
        index: 'conflicted',
        worktree: 'conflicted',
        conflict: item.kind,
      });
    });
  }
});

describe('parsePorcelainV2Z —— sub 字段（子模块）', () => {
  it('`N...` 表示非子模块，不产出 submodule 字段', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary('.M', 'plain.txt', 'N...')));

    expect(result.entries[0]).toEqual({
      repoPath: 'plain.txt',
      index: null,
      worktree: 'modified',
    });
    expect('submodule' in (result.entries[0] ?? {})).toBe(false);
  });

  it('`S.M.` → commitChanged=false / modified=true / untracked=false，且 Y 侧降级为 submodule', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary('.M', 'vendor/lib', 'S.M.')));

    expect(result.entries[0]).toEqual({
      repoPath: 'vendor/lib',
      index: null,
      worktree: 'submodule',
      submodule: { commitChanged: false, modified: true, untracked: false },
    });
  });

  it('子模块但 Y 侧为 `.` 时保持 worktree=null（不得凭空造出 submodule 状态）', () => {
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, ordinary('M.', 'vendor/lib', 'SC..')));

    expect(result.entries[0]).toEqual({
      repoPath: 'vendor/lib',
      index: 'modified',
      worktree: null,
      submodule: { commitChanged: true, modified: false, untracked: false },
    });
  });

  it('`u` 记录携带子模块标记时同样解析', () => {
    const record = 'u UU SC.U 160000 160000 160000 160000 h1 h2 h3 vendor/lib';
    const result = parsePorcelainV2Z(porcelain(BRANCH_MAIN, record));

    expect(result.entries[0]?.submodule).toEqual({
      commitChanged: true,
      modified: false,
      untracked: true,
    });
    expect(result.entries[0]?.conflict).toBe('both_modified');
  });
});

describe('parsePorcelainV2Z —— maxEntries 截断', () => {
  it('超限时保留前 N 条并置 truncated=true', () => {
    const stdout = porcelain(BRANCH_MAIN, '? a.txt', '? b.txt', '? c.txt', '? d.txt');
    const result = parsePorcelainV2Z(stdout, { maxEntries: 2 });

    expect(result.entries.map((entry) => entry.repoPath)).toEqual(['a.txt', 'b.txt']);
    expect(result.truncated).toBe(true);
  });

  it('未超限时不产出 truncated 字段', () => {
    const stdout = porcelain(BRANCH_MAIN, '? a.txt', '? b.txt');
    const result = parsePorcelainV2Z(stdout, { maxEntries: 2 });

    expect(result.entries).toHaveLength(2);
    expect('truncated' in result).toBe(false);
  });

  it('截断点落在 rename 记录中间时也不会让它后面的 origPath 变成幽灵条目', () => {
    const stdout = porcelain(
      BRANCH_MAIN,
      '2 R. N... 100644 100644 100644 h1h2h3 h4h5h6 R100 new.txt',
      'old.txt',
      '? leaked.txt',
    );
    const result = parsePorcelainV2Z(stdout, { maxEntries: 1 });

    expect(result.entries).toEqual([
      { repoPath: 'new.txt', repoOriginalPath: 'old.txt', index: 'renamed', worktree: null },
    ]);
    expect(result.truncated).toBe(true);
  });
});

describe('parsePorcelainV2Z —— 混合记录整体一致性', () => {
  it('普通/rename/冲突/未跟踪/忽略按输出顺序全部产出', () => {
    const stdout = porcelain(
      BRANCH_MAIN,
      ordinary('MM', 'src/app.ts'),
      '2 R. N... 100644 100644 100644 h1 h2 R95 src/new.ts',
      'src/old.ts',
      'u UU N... 100644 100644 100644 100644 h1 h2 h3 src/conflict.ts',
      '? 未跟踪 文件.txt',
      '! dist/bundle.js',
    );
    const result = parsePorcelainV2Z(stdout);

    expect(result.branch).toEqual({
      oid: BRANCH_MAIN[0]?.slice(13),
      head: 'main',
      ahead: 0,
      behind: 0,
    });
    expect(result.entries.map((entry) => [entry.repoPath, entry.conflict ?? null])).toEqual([
      ['src/app.ts', null],
      ['src/new.ts', null],
      ['src/conflict.ts', 'both_modified'],
      ['未跟踪 文件.txt', null],
      ['dist/bundle.js', null],
    ]);
    expect('truncated' in result).toBe(false);
  });
});

/**
 * 真实 git 的端到端用例：fixture 再像也可能和 git 实际输出差一个字段。
 * 这里用 `mkdtemp` 造仓库、造真冲突，只断言「冲突这条路」走得通。
 */
const REAL_GIT = (() => {
  try {
    return execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
  } catch {
    // 宿主机没有 git：下面这条端到端用例整体跳过（注释保留，方便排查环境）。
    return '';
  }
})();

const describeWithGit = REAL_GIT === '' ? describe.skip : describe;

describeWithGit('parsePorcelainV2Z —— 真实 git 仓库的 UU 冲突（端到端）', () => {
  it('merge 冲突被解析为 both_modified 且两侧 conflicted', () => {
    const root = mkdtempSync(join(tmpdir(), 'openawork-git-status-'));
    try {
      const git = (args: readonly string[]): void => {
        execFileSync(REAL_GIT, args, { cwd: root, stdio: 'pipe' });
      };

      git(['init', '--initial-branch=main']);
      git(['config', 'user.email', 'status-test@example.com']);
      git(['config', 'user.name', 'Status Test']);
      writeFileSync(join(root, 'conflict.txt'), 'base\n');
      git(['add', 'conflict.txt']);
      git(['commit', '-m', 'base']);

      git(['checkout', '-b', 'side']);
      writeFileSync(join(root, 'conflict.txt'), 'side\n');
      git(['commit', '-am', 'side change']);

      git(['checkout', 'main']);
      writeFileSync(join(root, 'conflict.txt'), 'main\n');
      git(['commit', '-am', 'main change']);

      let mergeFailed = false;
      try {
        git(['merge', 'side']);
      } catch {
        mergeFailed = true;
      }
      expect(mergeFailed).toBe(true);

      const stdout = execFileSync(
        REAL_GIT,
        ['-c', 'core.quotepath=false', 'status', '--porcelain=v2', '-z', '--branch'],
        { cwd: root, encoding: 'utf-8', maxBuffer: 4 * 1024 * 1024 },
      );
      const result = parsePorcelainV2Z(stdout);
      const entry = result.entries.find((item) => item.repoPath === 'conflict.txt');

      expect(result.branch.head).toBe('main');
      expect(entry).toBeDefined();
      expect(entry?.conflict).toBe('both_modified');
      expect(entry?.index).toBe('conflicted');
      expect(entry?.worktree).toBe('conflicted');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
