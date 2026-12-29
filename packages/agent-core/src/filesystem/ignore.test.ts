import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIgnoreManager } from './ignore.js';
import {
  __getIgnorePatternCacheSizeForTest,
  __resetIgnorePatternCacheForTest,
  createAgentIgnoreManager,
} from './ignore.js';

const platform = vi.hoisted(() => ({ configDir: '' }));

vi.mock('@openAwork/platform-adapter', () => ({
  createPlatformAdapter: () => ({
    getPlatform: () => 'linux',
    getConfigDir: () => platform.configDir,
    getDataDir: () => platform.configDir,
    getTempDir: () => platform.configDir,
    getSkillsDir: () => platform.configDir,
  }),
}));

let root: string;
let configDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agent-ignore-root-'));
  configDir = await mkdtemp(join(tmpdir(), 'agent-ignore-config-'));
  platform.configDir = configDir;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
});

interface RuleFixtures {
  gitignore?: string[];
  localExclude?: string[];
  agentignore?: string[];
  userGlobal?: string[];
}

async function createManager(fixtures: RuleFixtures = {}): Promise<AgentIgnoreManager> {
  const writeRules = async (dir: string, name: string, lines: string[]): Promise<void> => {
    await writeFile(join(dir, name), `${lines.join('\n')}\n`, 'utf8');
  };
  if (fixtures.gitignore) await writeRules(root, '.gitignore', fixtures.gitignore);
  if (fixtures.localExclude) {
    await mkdir(join(root, '.git', 'info'), { recursive: true });
    await writeRules(join(root, '.git', 'info'), 'exclude', fixtures.localExclude);
  }
  if (fixtures.agentignore) await writeRules(root, '.agentignore', fixtures.agentignore);
  if (fixtures.userGlobal) await writeRules(configDir, '.agentignore', fixtures.userGlobal);

  const manager = createAgentIgnoreManager();
  await manager.loadRules(root);
  return manager;
}

function expectPaths(manager: AgentIgnoreManager, paths: string[][], expected: boolean): void {
  for (const segments of paths) {
    const target = join(root, ...segments);
    expect(manager.shouldIgnore(target), segments.join('/')).toBe(expected);
  }
}

describe('AgentIgnoreManager 安全模板与否定规则', () => {
  it('显式目录搜索只绕过 .gitignore，不绕过内置或 Agent 安全规则', async () => {
    const manager = await createManager({ gitignore: ['scratch/'], agentignore: ['private/'] });
    const scratch = join(root, 'scratch', 'note.md');
    expect(manager.shouldIgnore(scratch)).toBe(true);
    expect(manager.shouldIgnore(scratch, { scope: 'explicit-directory' })).toBe(false);
    expect(manager.shouldProtect(scratch)).toBe(false);
    expect(
      manager.shouldIgnore(join(root, 'private', 'note.md'), { scope: 'explicit-directory' }),
    ).toBe(true);
    expect(
      manager.shouldIgnore(join(root, 'scratch', '.aws', 'credentials'), {
        scope: 'explicit-directory',
      }),
    ).toBe(true);
    expect(manager.shouldProtect(join(root, 'scratch', '.env'))).toBe(true);
  });

  it('读取 Git 本地 exclude 作为默认搜索降噪规则', async () => {
    const manager = await createManager({ localExclude: ['scratch/', 'keep.txt'] });
    expect(manager.shouldIgnore(join(root, 'scratch', 'note.md'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'keep.txt'))).toBe(true);
    expect(
      manager.shouldIgnore(join(root, 'scratch', 'note.md'), { scope: 'explicit-directory' }),
    ).toBe(false);
  });

  it('精确匹配的安全 env 模板不被忽略（含嵌套 basename）', async () => {
    const manager = await createManager();
    const templates = [
      '.env.example',
      '.env.sample',
      '.env.template',
      '.env.dist',
      '.env.defaults',
    ];
    for (const name of templates) {
      expect(manager.shouldIgnore(join(root, name)), name).toBe(false);
      expect(manager.shouldIgnore(join(root, 'secrets', name)), `secrets/${name}`).toBe(false);
    }
  });

  it('真实 env 文件默认仍被忽略', async () => {
    const manager = await createManager();
    for (const name of ['.env', '.env.local', '.env.production', '.env.development']) {
      expect(manager.shouldIgnore(join(root, name)), name).toBe(true);
    }
  });

  it('与前缀相近但非精确模板名的文件仍被忽略', async () => {
    const manager = await createManager();
    expect(manager.shouldIgnore(join(root, '.env.example.bak'))).toBe(true);
    expect(manager.shouldIgnore(join(root, '.env.examplex'))).toBe(true);
  });

  it('.agentignore 的 !.env 无法解除内置硬拒绝', async () => {
    const manager = await createManager({ agentignore: ['!.env'] });
    expect(manager.shouldIgnore(join(root, '.env'))).toBe(true);
  });

  it('.gitignore 的否定无法放行内置 .env.* 基线拒绝', async () => {
    const manager = await createManager({
      gitignore: ['!.env.production', '!.env.local'],
    });
    expect(manager.shouldIgnore(join(root, '.env.production'))).toBe(true);
    expect(manager.shouldIgnore(join(root, '.env.local'))).toBe(true);
  });

  it('.agentignore 的 !.env.production 可以放行（仅显式 agent 策略可解除基线）', async () => {
    const manager = await createManager({ agentignore: ['!.env.production'] });
    expect(manager.shouldIgnore(join(root, '.env.production'))).toBe(false);
    expect(manager.shouldIgnore(join(root, '.env.local'))).toBe(true);
  });

  it('user-global 与 runtime 规则同样可以解除 .env.* 基线拒绝', async () => {
    const manager = await createManager({ userGlobal: ['!.env.staging'] });
    expect(manager.shouldIgnore(join(root, '.env.staging'))).toBe(false);
    expect(manager.shouldIgnore(join(root, '.env.production'))).toBe(true);

    manager.addRuntimeRule('!.env.ci');
    expect(manager.shouldIgnore(join(root, '.env.ci'))).toBe(false);
    expect(manager.shouldIgnore(join(root, '.env.staging'))).toBe(false);
  });

  it('基线之外的 .gitignore 忽略与否定仍然生效', async () => {
    const manager = await createManager({ gitignore: ['dist', '!dist/keep.js'] });
    expect(manager.shouldIgnore(join(root, 'dist', 'x.js'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'dist', 'keep.js'))).toBe(false);
  });

  it('.agentignore 的 !.env.development 可以重新放行（.env.* 非硬拒绝）', async () => {
    const manager = await createManager({ agentignore: ['!.env.development'] });
    expect(manager.shouldIgnore(join(root, '.env.development'))).toBe(false);
    expect(manager.shouldIgnore(join(root, '.env.production'))).toBe(true);
  });

  it('同一层内遵循最后匹配生效', async () => {
    const reinclude = await createManager({ agentignore: ['foo', '!foo'] });
    expect(reinclude.shouldIgnore(join(root, 'foo'))).toBe(false);

    const exclude = await createManager({ agentignore: ['!foo', 'foo'] });
    expect(exclude.shouldIgnore(join(root, 'foo'))).toBe(true);
  });

  it('否定规则在所有用户层生效，跨层按 [gitignore, agentignore, userGlobal, runtime] 排序', async () => {
    const manager = await createManager({
      gitignore: ['generated', '!git-kept.ts'],
      agentignore: ['!agent-kept.ts'],
      userGlobal: ['!global-kept.ts'],
    });

    expect(manager.shouldIgnore(join(root, 'generated', 'plain.ts'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'generated', 'git-kept.ts'))).toBe(false);
    expect(manager.shouldIgnore(join(root, 'generated', 'agent-kept.ts'))).toBe(false);
    expect(manager.shouldIgnore(join(root, 'generated', 'global-kept.ts'))).toBe(false);

    manager.addRuntimeRule('runtime-ignored.ts');
    expect(manager.shouldIgnore(join(root, 'generated', 'runtime-ignored.ts'))).toBe(true);
  });

  it('listIgnored 与 shouldIgnore 对否定规则保持一致', async () => {
    const manager = await createManager({ agentignore: ['drop-me', '!drop-me', 'also-drop'] });
    const candidates = ['drop-me', 'also-drop', 'keep-me'];
    for (const name of candidates) {
      await writeFile(join(root, name), 'x', 'utf8');
    }

    const ignored = await manager.listIgnored(root);
    for (const name of candidates) {
      const full = join(root, name);
      expect(manager.shouldIgnore(full), name).toBe(ignored.includes(full));
    }
    expect(ignored).toContain(join(root, 'also-drop'));
    expect(ignored).not.toContain(join(root, 'drop-me'));
  });

  it('空行、# 注释与 \\! 字面量规则按规范处理', async () => {
    const manager = await createManager({ agentignore: ['', '# 注释', '\\!literal'] });
    expect(manager.shouldIgnore(join(root, '!literal'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'literal'))).toBe(false);

    manager.addRuntimeRule('');
    manager.addRuntimeRule('# runtime 注释');
    expect(manager.shouldIgnore(join(root, 'untouched'))).toBe(false);
  });

  it('内置 node_modules/**、**/*.lock、**/.git/** 保持忽略且不可被否定', async () => {
    const manager = await createManager({
      agentignore: ['!node_modules', '!package-lock.lock', '!.git'],
    });
    expect(manager.shouldIgnore(join(root, 'node_modules', 'pkg', 'index.js'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'node_modules', 'a', 'b.js'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'sub', 'package-lock.lock'))).toBe(true);
    // `**/` 前缀现在同时覆盖根级路径（本轮修复的有意行为变化）；嵌套用例保留。
    expect(manager.shouldIgnore(join(root, 'foo.lock'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'package-lock.lock'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'sub', '.git', 'config'))).toBe(true);
    expect(manager.shouldIgnore(join(root, '.git', 'config'))).toBe(true);
  });

  it('bash 超限输出的落盘文件被豁免（.gitignore 命中 .openAwork/ 也不拦截）', async () => {
    // 模拟本仓库 `.gitignore` 的 `.openAwork/` 规则。
    const manager = await createManager({ gitignore: ['.openAwork/'] });
    expect(
      manager.shouldIgnore(
        join(root, '.openAwork', 'tool-output', 'bash_1792301799506_mix9n4.txt'),
      ),
    ).toBe(false);
    expect(manager.shouldIgnore(join(root, '.openAwork', 'other-state.json'))).toBe(true);
  });

  it('tool-output 豁免只针对 bash_*.txt 命名，且不绕过内置敏感规则', async () => {
    // 目录被 `.gitignore` 忽略（本仓库的真实形态）时，只有 bash 落盘文件逃逸出去。
    const manager = await createManager({ gitignore: ['.openAwork/'] });
    expect(manager.shouldIgnore(join(root, '.openAwork', 'tool-output', 'bash_1_ab12cd.txt'))).toBe(
      false,
    );
    // 非该命名模式的文件不豁免：目录不应整类放行，避免敏感文件借目录绕过守卫。
    expect(manager.shouldIgnore(join(root, '.openAwork', 'tool-output', 'notes.txt'))).toBe(true);
    expect(manager.shouldIgnore(join(root, '.openAwork', 'tool-output', '.env'))).toBe(true);
    expect(manager.shouldIgnore(join(root, '.openAwork', 'tool-output', 'app.db'))).toBe(true);
  });

  it('agentignore 显式规则可对 tool-output 内的 bash 落盘文件恢复忽略', async () => {
    const manager = await createManager({
      gitignore: ['.openAwork/'],
      agentignore: ['tool-output/bash_too-noisy.txt'],
    });
    expect(manager.shouldIgnore(join(root, '.openAwork', 'tool-output', 'bash_ok.txt'))).toBe(
      false,
    );
    expect(
      manager.shouldIgnore(join(root, '.openAwork', 'tool-output', 'bash_too-noisy.txt')),
    ).toBe(true);
  });
});

describe('忽略模式编译：尾部斜杠、globstar 与字符类', () => {
  it('尾部斜杠目录模式忽略目录本身、子文件与嵌套目录', async () => {
    const manager = await createManager({ gitignore: ['bin/', 'obj/', '.vs/'] });
    expectPaths(
      manager,
      [
        ['bin'],
        ['bin', 'x.dll'],
        ['obj'],
        ['obj', 'x.o'],
        ['.vs'],
        ['.vs', 'sln.suo'],
        ['src', 'bin', 'x.dll'],
      ],
      true,
    );
    expectPaths(
      manager,
      [['binary.txt'], ['binx', 'y.txt'], ['object.js'], ['.vsx'], ['src', 'object.js']],
      false,
    );
  });

  it('字符类目录模式 [Bb]in/、[Oo]bj/ 同时覆盖两种大小写', async () => {
    const manager = await createManager({ gitignore: ['[Bb]in/', '[Oo]bj/'] });
    expectPaths(
      manager,
      [
        ['bin'],
        ['bin', 'x.dll'],
        ['Bin'],
        ['Bin', 'x.dll'],
        ['obj'],
        ['obj', 'x.o'],
        ['Obj'],
        ['Obj', 'x.o'],
        ['src', 'Bin', 'x.dll'],
      ],
      true,
    );
    expectPaths(manager, [['zin', 'x.dll'], ['objx', 'y.o'], ['binx', 'y.dll'], ['OBJ']], false);
  });

  it('**/bin/ 忽略根级与任意深度目录（含目录本身）', async () => {
    const manager = await createManager({ gitignore: ['**/bin/'] });
    expectPaths(
      manager,
      [
        ['bin'],
        ['bin', 'x.dll'],
        ['src', 'bin'],
        ['src', 'bin', 'x.dll'],
        ['src', 'a', 'bin', 'x.dll'],
      ],
      true,
    );
    expectPaths(manager, [['binx', 'y.txt'], ['src', 'abin', 'x.dll'], ['combine']], false);
  });

  it('**/ 前缀内置规则覆盖根级私钥、凭据与数据库文件（嵌套形式保持忽略）', async () => {
    const manager = await createManager();
    expectPaths(
      manager,
      [
        ['cert.pem'],
        ['server.key'],
        ['id_rsa'],
        ['id_ed25519'],
        ['.aws', 'credentials'],
        ['app.sqlite'],
        ['app.sqlite3'],
        ['app.db'],
        ['.git', 'config'],
        ['sub', 'cert.pem'],
        ['sub', 'server.key'],
        ['sub', 'id_rsa'],
        ['sub', '.aws', 'credentials'],
        ['sub', 'app.sqlite'],
        ['sub', '.git', 'config'],
      ],
      true,
    );
    expectPaths(
      manager,
      [['cert.pem.bak'], ['id_rsa.pub'], ['app.sqlite.journal'], ['server.key.txt']],
      false,
    );
  });

  it('字符类支持 [!...] 否定写法，未闭合的 [ 按字面量处理', async () => {
    const manager = await createManager({ gitignore: ['[!a]x', 'foo[bar'] });
    expectPaths(manager, [['zx'], ['!x'], ['foo[bar']], true);
    expectPaths(manager, [['ax'], ['x'], ['foobar'], ['foo']], false);
  });

  it('listIgnored 与 shouldIgnore 对尾部斜杠目录规则一致，且忽略目录不再下钻', async () => {
    const manager = await createManager({ gitignore: ['bin/'] });
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(join(root, 'bin', 'x.dll'), 'x', 'utf8');
    await writeFile(join(root, 'keep.txt'), 'x', 'utf8');

    const ignored = await manager.listIgnored(root);
    expect(ignored).toContain(join(root, 'bin'));
    expect(ignored).not.toContain(join(root, 'bin', 'x.dll'));
    expect(ignored).not.toContain(join(root, 'keep.txt'));
    expect(manager.shouldIgnore(join(root, 'bin'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'bin', 'x.dll'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'keep.txt'))).toBe(false);
  });
});

describe('非法与边界字符类不得抛错（用户可控 ignore 文件）', () => {
  it('非法范围 [z-a] 不抛错，同文件后续规则仍然生效', async () => {
    const manager = await createManager({ gitignore: ['[z-a]', 'secret.txt'] });
    expect(() => manager.shouldIgnore(join(root, 'secret.txt'))).not.toThrow();
    expect(manager.shouldIgnore(join(root, 'secret.txt'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'safe.txt'))).toBe(false);
  });

  it('非法否定模式 ![z-a] 不改变 last-match-wins 顺序', async () => {
    const noReinclude = await createManager({ gitignore: ['secret.txt', '![z-a]'] });
    expect(() => noReinclude.shouldIgnore(join(root, 'secret.txt'))).not.toThrow();
    expect(noReinclude.shouldIgnore(join(root, 'secret.txt'))).toBe(true);

    const reinclude = await createManager({ gitignore: ['[z-a]', '!secret.txt'] });
    expect(reinclude.shouldIgnore(join(root, 'secret.txt'))).toBe(false);
  });

  it('[]] 匹配文件名为 ] 的字面量且不抛错', async () => {
    const manager = await createManager({ gitignore: ['[]]'] });
    expect(() => manager.shouldIgnore(join(root, ']'))).not.toThrow();
    expect(manager.shouldIgnore(join(root, ']'))).toBe(true);
    expect(manager.shouldIgnore(join(root, 'x]'))).toBe(false);
  });

  it('[!] 不会退化成匹配一切的 [^] 且不抛错', async () => {
    const manager = await createManager({ gitignore: ['[!]'] });
    expect(() => manager.shouldIgnore(join(root, 'anything'))).not.toThrow();
    expect(manager.shouldIgnore(join(root, 'anything'))).toBe(false);
    expect(manager.shouldIgnore(join(root, '[!]'))).toBe(true);
  });

  it('[!]] 是“除 ] 外任一字符”的否定类且不抛错', async () => {
    const manager = await createManager({ gitignore: ['[!]]'] });
    expect(() => manager.shouldIgnore(join(root, 'a'))).not.toThrow();
    expect(manager.shouldIgnore(join(root, 'a'))).toBe(true);
    expect(manager.shouldIgnore(join(root, ']'))).toBe(false);
  });

  it('非法模式放入 .agentignore 与用户全局文件同样不抛错且后续规则生效', async () => {
    const agentManager = await createManager({ agentignore: ['[z-a]', 'agent-secret.txt'] });
    expect(() => agentManager.shouldIgnore(join(root, 'agent-secret.txt'))).not.toThrow();
    expect(agentManager.shouldIgnore(join(root, 'agent-secret.txt'))).toBe(true);

    const globalManager = await createManager({ userGlobal: ['[z-a]', 'global-secret.txt'] });
    expect(() => globalManager.shouldIgnore(join(root, 'global-secret.txt'))).not.toThrow();
    expect(globalManager.shouldIgnore(join(root, 'global-secret.txt'))).toBe(true);
  });

  it('合法字符类与含 ? 字面量保持既有匹配边界', async () => {
    const manager = await createManager({ gitignore: ['[*]', '[?]', '[ab?', '[!a]x'] });
    expectPaths(manager, [['*'], ['?'], ['[abX'], ['zx'], ['?x']], true);
    expectPaths(manager, [['a'], ['b'], ['x'], ['ax'], ['[ab'], ['[abXY']], false);
  });

  it('空模式 /、//、! 不匹配任何路径且不抛错', async () => {
    const manager = await createManager({ gitignore: ['/', '//', '!'] });
    expect(() => manager.shouldIgnore(join(root, 'x'))).not.toThrow();
    expect(manager.shouldIgnore(root)).toBe(false);
    expectPaths(manager, [['x'], ['a', 'b']], false);
  });
});

describe('shouldProtect：精确读写边界不受 .gitignore 影响', () => {
  it('.gitignore 命中的路径只影响搜索可见性，不阻断读写', async () => {
    const manager = await createManager({ gitignore: ['temp/', 'dist/'] });
    for (const segments of [['temp'], ['temp', 'probe.py'], ['dist'], ['dist', 'x.js']]) {
      const target = join(root, ...segments);
      // 搜索仍要过滤：`temp/`、`dist/` 不该污染 grep / glob / 文件树。
      expect(manager.shouldIgnore(target), segments.join('/')).toBe(true);
      // 精确读写必须放行，否则「写脚本到 temp/ 再单行执行」这条补救路径没有落点。
      expect(manager.shouldProtect(target), segments.join('/')).toBe(false);
    }
  });

  it('内置敏感模式仍然硬拒绝读写（.env / node_modules / .git）', async () => {
    const manager = await createManager();
    for (const segments of [
      ['.env'],
      ['.env.production'],
      ['node_modules', 'x', 'index.js'],
      ['.git', 'config'],
    ]) {
      const target = join(root, ...segments);
      expect(manager.shouldProtect(target), segments.join('/')).toBe(true);
    }
  });

  it('.agentignore 显式声明的路径仍然阻断读写（用户意图优先于 gitignore 放宽）', async () => {
    const manager = await createManager({ agentignore: ['temp/'] });
    expect(manager.shouldProtect(join(root, 'temp', 'probe.py'))).toBe(true);
    expect(manager.shouldProtect(join(root, 'dist', 'x.js'))).toBe(false);
  });

  it('safe env 模板仍可读写（.env.example 不被 .env.* 基线拦截）', async () => {
    const manager = await createManager();
    expect(manager.shouldProtect(join(root, '.env.example'))).toBe(false);
    expect(manager.shouldProtect(join(root, '.env.example.bak'))).toBe(true);
  });
});

describe('shouldProtectForRead：显式读取不受 .agentignore 排除策略拦截', () => {
  it('.agentignore / 全局 / runtime 排除的文档仍可显式读取，但写入与搜索仍拒绝', async () => {
    const manager = await createManager({
      gitignore: ['temp/'],
      agentignore: ['.agentdocs/workflow/old-plan.md', 'secret-dir/'],
      userGlobal: ['global-secret.md'],
    });
    manager.addRuntimeRule('runtime-secret.md');

    const doc = join(root, '.agentdocs', 'workflow', 'old-plan.md');
    expect(manager.shouldProtectForRead(doc)).toBe(false);
    expect(manager.shouldProtect(doc)).toBe(true);
    expect(manager.shouldIgnore(doc)).toBe(true);

    expect(manager.shouldProtectForRead(join(root, 'secret-dir', 'note.md'))).toBe(false);
    expect(manager.shouldProtectForRead(join(root, 'global-secret.md'))).toBe(false);
    expect(manager.shouldProtectForRead(join(root, 'runtime-secret.md'))).toBe(false);
  });

  it('内置敏感模式仍硬拒绝读取（.env / 私钥 / 数据库 / .git / node_modules）', async () => {
    const manager = await createManager({ agentignore: ['!.env.local'] });
    for (const segments of [
      ['.env'],
      ['.env.local'],
      ['certs', 'server.pem'],
      ['data', 'app.sqlite'],
      ['.git', 'config'],
      ['node_modules', 'pkg', 'index.js'],
    ]) {
      const target = join(root, ...segments);
      expect(manager.shouldProtectForRead(target), segments.join('/')).toBe(true);
    }
  });

  it('safe env 模板仍可读取，相近文件名仍被拒绝', async () => {
    const manager = await createManager();
    expect(manager.shouldProtectForRead(join(root, '.env.example'))).toBe(false);
    expect(manager.shouldProtectForRead(join(root, '.env.sample'))).toBe(false);
    expect(manager.shouldProtectForRead(join(root, '.env.example.bak'))).toBe(true);
  });
});

describe('shouldIgnoreForRead：检索 / 展示不应用 .agentignore 排除策略', () => {
  it('.agentignore / 全局 / runtime 排除不隐藏文件，.gitignore 与内置敏感模式仍生效', async () => {
    const manager = await createManager({
      gitignore: ['dist/'],
      agentignore: ['.agentdocs/workflow/old-plan.md', 'secret-dir/'],
      userGlobal: ['global-secret.md'],
    });
    manager.addRuntimeRule('runtime-secret.md');

    const doc = join(root, '.agentdocs', 'workflow', 'old-plan.md');
    expect(manager.shouldIgnore(doc)).toBe(true);
    expect(manager.shouldIgnoreForRead(doc)).toBe(false);
    expect(manager.shouldIgnoreForRead(doc, { scope: 'explicit-directory' })).toBe(false);
    expect(manager.shouldIgnoreForRead(join(root, 'secret-dir', 'note.md'))).toBe(false);
    expect(manager.shouldIgnoreForRead(join(root, 'global-secret.md'))).toBe(false);
    expect(manager.shouldIgnoreForRead(join(root, 'runtime-secret.md'))).toBe(false);

    expect(manager.shouldIgnoreForRead(join(root, 'dist', 'x.js'))).toBe(true);
    expect(manager.shouldIgnoreForRead(join(root, '.env'))).toBe(true);
    expect(manager.shouldIgnoreForRead(join(root, '.env.example'))).toBe(false);
  });
});

describe('shouldProtectForPreview：用户只读预览不受 agent 策略拦截', () => {
  it('.agentignore 命中的文档仍可预览，但 agent 读写仍被 shouldProtect 拒绝', async () => {
    const manager = await createManager({
      gitignore: ['temp/', 'dist/'],
      agentignore: ['.agentdocs/workflow/old-plan.md', 'temp/'],
    });
    const doc = join(root, '.agentdocs', 'workflow', 'old-plan.md');
    expect(manager.shouldProtect(doc)).toBe(true);
    expect(manager.shouldProtectForPreview(doc)).toBe(false);

    const gitignored = join(root, 'dist', 'x.js');
    expect(manager.shouldProtect(gitignored)).toBe(false);
    expect(manager.shouldProtectForPreview(gitignored)).toBe(false);
  });

  it('内置敏感模式仍硬拒绝预览（.env / 私钥 / 数据库 / .git）', async () => {
    const manager = await createManager({ agentignore: ['!.env.local'] });
    for (const segments of [
      ['.env'],
      ['.env.local'],
      ['certs', 'server.pem'],
      ['data', 'app.sqlite'],
      ['.git', 'config'],
    ]) {
      const target = join(root, ...segments);
      expect(manager.shouldProtectForPreview(target), segments.join('/')).toBe(true);
    }
  });

  it('安全 env 模板仍可预览（.env.example / .env.sample）', async () => {
    const manager = await createManager();
    expect(manager.shouldProtectForPreview(join(root, '.env.example'))).toBe(false);
    expect(manager.shouldProtectForPreview(join(root, '.env.sample'))).toBe(false);
    expect(manager.shouldProtectForPreview(join(root, '.env.example.bak'))).toBe(true);
  });
});

/**
 * 团队工作区落在 `deploy/workspaces/<项目>`（`deploy/docker-compose.deploy.yml` 的推荐布局）
 * 时，根 `.agentignore` 的 `/deploy/` 会把整个工作区判成受保护路径：read / write / edit /
 * list 全拒，搜索与文件树也不可见，Agent 只能靠 bash 绕过访问控制落盘（2026-11-25 排障：
 * 单次会话 40+ 条 Access denied）。`!/deploy/workspaces/` 必须同时覆盖读写与搜索两条判定。
 */
describe('团队工作区位于 deploy/ 下时的负向例外', () => {
  it('例外同时放行读写与搜索，且只覆盖 workspaces 子树', async () => {
    const manager = await createManager({
      gitignore: ['deploy/'],
      agentignore: ['/deploy/', '!/deploy/workspaces/'],
    });
    const workspaceFile = join(root, 'deploy', 'workspaces', 'vulnerability', 'src', 'a.ts');

    // 读写（shouldProtect）与搜索（shouldIgnore）都必须放行：只修一侧会出现
    // 「read 能读、grep 却搜不到」或反之，模型仍然无法完成工作。
    expect(manager.shouldProtect(workspaceFile)).toBe(false);
    expect(manager.shouldIgnore(workspaceFile)).toBe(false);

    // 例外不得外溢：deploy 的其余内容仍然拒绝。
    expect(manager.shouldProtect(join(root, 'deploy', 'docker-compose.deploy.yml'))).toBe(true);
    expect(manager.shouldProtect(join(root, 'deploy', 'data', 'notes.txt'))).toBe(true);
    // 前缀相近的目录不能被 `/deploy/workspaces/` 顺带放行。
    expect(manager.shouldProtect(join(root, 'deploy', 'workspaces-old', 'secrets.txt'))).toBe(true);
  });

  it('负向例外不解除内置敏感模式（工作区里的 .env / *.pem 仍硬拒绝）', async () => {
    const manager = await createManager({
      agentignore: ['/deploy/', '!/deploy/workspaces/'],
    });
    const workspace = join(root, 'deploy', 'workspaces', 'vulnerability');

    expect(manager.shouldProtect(join(workspace, '.env'))).toBe(true);
    expect(manager.shouldProtect(join(workspace, 'certs', 'server.pem'))).toBe(true);
  });
});

describe('规则编译缓存', () => {
  beforeEach(() => {
    __resetIgnorePatternCacheForTest();
  });

  afterEach(() => {
    __resetIgnorePatternCacheForTest();
  });

  it('同一条规则只编译一次，多次判定不新增缓存条目', async () => {
    const manager = await createManager({ gitignore: ['dist/', '*.log\n'] });

    for (let index = 0; index < 50; index += 1) {
      manager.shouldIgnore(join(root, 'src', `file-${String(index)}.log`));
      manager.shouldIgnore(join(root, 'dist', `chunk-${String(index)}.js`));
    }

    // 缓存键是规则原文：内置 23 条 + 用户写入的 3 条（两行 + 空行被过滤），
    // 无论判定多少次都只应该有这么多个条目。
    const afterFirstRound = __getIgnorePatternCacheSizeForTest();
    expect(afterFirstRound).toBeGreaterThan(0);

    manager.shouldIgnore(join(root, 'src', 'another.log'));
    manager.shouldIgnore(join(root, '.env'));
    expect(__getIgnorePatternCacheSizeForTest()).toBe(afterFirstRound);
  });

  it('缓存不改变判定结果（同一条规则重复判定稳定）', async () => {
    const manager = await createManager({ gitignore: ['dist/\n', '*.log\n', '!keep.log\n'] });
    const targets = [
      join(root, 'dist', 'bundle.js'),
      join(root, 'src', 'a.log'),
      join(root, 'src', 'keep.log'),
      join(root, 'src', 'a.ts'),
    ];

    const first = targets.map((target) => manager.shouldIgnore(target));
    const second = targets.map((target) => manager.shouldIgnore(target));

    expect(second).toEqual(first);
    expect(first).toEqual([true, true, false, false]);
  });
});

describe('用户长输入落盘产物豁免', () => {
  it('`.openAwork/user-input/user-input-<hash16>.md` 不受 .gitignore 与 builtin 影响', async () => {
    const manager = await createManager({ gitignore: ['.openAwork/'] });
    const target = join(root, '.openAwork', 'user-input', 'user-input-0123456789abcdef.md');
    expect(manager.shouldIgnore(target)).toBe(false);
    expect(manager.shouldProtect(target)).toBe(false);
  });

  it('同目录下不符合命名规则的文件仍按常规规则判定', async () => {
    const manager = await createManager({ gitignore: ['.openAwork/'] });
    expect(manager.shouldIgnore(join(root, '.openAwork', 'user-input', 'notes.md'))).toBe(true);
  });

  it('显式 .agentignore 仍可拒绝（豁免不越过用户策略）', async () => {
    const manager = await createManager({
      gitignore: ['.openAwork/'],
      agentignore: ['.openAwork/user-input/'],
    });
    const target = join(root, '.openAwork', 'user-input', 'user-input-0123456789abcdef.md');
    expect(manager.shouldIgnore(target)).toBe(true);
  });
});
