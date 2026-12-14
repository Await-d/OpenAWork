import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKSPACE_ACCESS_RESTRICTED } from '../../infra/db.js';
import { resolveGatewayDataDir } from '../../infra/storage-paths.js';
import {
  classifyOutsidePath,
  describeGatewayInternalPathNote,
  describeWritableLocations,
  evaluateOutsidePathAccess,
  resetPathTierCachesForTesting,
  resolveRealPathClamped,
  resolveScratchRoots,
} from '../../workspace/workspace-path-tiers.js';

/**
 * 路径分级放行的验收。
 *
 * 重点不是「能不能放行」，而是**放行面扩大之后不能让敏感路径跟着开**：
 * sensitive 优先、realpath 判定、级别开关这三条各自都有独立的「反向」用例，
 * 缺一条就会出现「默认能写 /tmp」顺带能写 `~/.ssh` 的静默洞。
 */

const scratchRoot = mkdtempSync(join(tmpdir(), 'openawork-path-tiers-'));

const ENV_KEYS = [
  'OPENAWORK_SCRATCH_ACCESS',
  'OPENAWORK_USER_OUTPUT_ACCESS',
  'OPENAWORK_WRITABLE_PATH_PREFIXES',
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  resetPathTierCachesForTesting();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  resetPathTierCachesForTesting();
});

afterAll(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

describe('evaluateOutsidePathAccess · 临时目录默认放行', () => {
  it('新建文件的路径按 scratch 放行（不存在的目标也能判定）', () => {
    const decision = evaluateOutsidePathAccess({
      safePath: join(scratchRoot, 'analyze-recovery.mjs'),
      access: 'write',
    });

    expect(decision.allowed).toBe(true);
    expect(decision.tier).toBe('scratch');
  });

  it('OPENAWORK_SCRATCH_ACCESS=read 时写被拒、读放行', () => {
    process.env['OPENAWORK_SCRATCH_ACCESS'] = 'read';
    const target = join(scratchRoot, 'readonly.txt');

    expect(evaluateOutsidePathAccess({ safePath: target, access: 'write' }).allowed).toBe(false);
    expect(evaluateOutsidePathAccess({ safePath: target, access: 'read' }).allowed).toBe(true);
  });

  it('OPENAWORK_SCRATCH_ACCESS=off 时读写都拒', () => {
    process.env['OPENAWORK_SCRATCH_ACCESS'] = 'off';
    const target = join(scratchRoot, 'closed.txt');

    expect(evaluateOutsidePathAccess({ safePath: target, access: 'read' }).allowed).toBe(false);
    expect(evaluateOutsidePathAccess({ safePath: target, access: 'write' }).allowed).toBe(false);
  });
});

describe('evaluateOutsidePathAccess · 敏感目录恒拒', () => {
  it('凭据目录即使位于可放行档位之外也恒拒', () => {
    // 用不存在的文件：realpath 会回溯到最深已存在祖先，仍然必须判成 sensitive。
    const decision = evaluateOutsidePathAccess({
      safePath: join(homedir(), '.ssh', 'id_rsa'),
      access: 'write',
    });

    expect(decision.allowed).toBe(false);
  });

  it('scratch 开关是 write 也不影响同前缀下的 sensitive 子路径', () => {
    process.env['OPENAWORK_SCRATCH_ACCESS'] = 'write';
    const decision = evaluateOutsidePathAccess({
      safePath: join(homedir(), '.aws', 'credentials'),
      access: 'write',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.tier).toBe('sensitive');
  });

  it('符号链接指向敏感目录时必须被 realpath 拦下', () => {
    // Windows 上建符号链接需要额外权限，这条防符号链接的用例只在 POSIX 生效。
    if (process.platform === 'win32') return;

    const linkPath = join(scratchRoot, 'escape-link');
    // `/etc` 在 POSIX 上恒存在，且在 sensitive 清单内。
    symlinkSync('/etc', linkPath, 'dir');

    // 纯字符串比较会把 `/tmp/<rand>/escape-link/passwd` 判成 scratch（放行）；
    // 只有按 realpath 判定才会落到 sensitive。
    const decision = evaluateOutsidePathAccess({
      safePath: join(linkPath, 'passwd'),
      access: 'write',
    });

    expect(decision.allowed).toBe(false);
    expect(classifyOutsidePath(resolveRealPathClamped(join(linkPath, 'passwd')) ?? '')).not.toBe(
      'scratch',
    );
  });
});

describe('evaluateOutsidePathAccess · 用户输出目录与自定义前缀', () => {
  it('~/Downloads 默认放行', () => {
    const decision = evaluateOutsidePathAccess({
      safePath: join(homedir(), 'Downloads', 'report.csv'),
      access: 'write',
    });

    expect(decision.allowed).toBe(true);
    expect(decision.tier).toBe('user-output');
  });

  it('OPENAWORK_USER_OUTPUT_ACCESS=off 时用户输出目录被拒', () => {
    process.env['OPENAWORK_USER_OUTPUT_ACCESS'] = 'off';
    const decision = evaluateOutsidePathAccess({
      safePath: join(homedir(), 'Documents', 'out.txt'),
      access: 'write',
    });

    expect(decision.allowed).toBe(false);
  });

  it('未配置时不放行任意工作区外路径', () => {
    // 必须挑一个**不属于任何档**的位置：放在 `tmpdir()` 下会先命中 scratch，
    // 放在 home 的 Downloads/Desktop/Documents 下会命中 user-output。
    const decision = evaluateOutsidePathAccess({
      safePath: join(process.cwd(), '..', 'openawork-outside-check', 'x.txt'),
      access: 'write',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.tier).toBe('other');
  });

  it('显式配置的前缀读写都放行', () => {
    // 自定义前缀必须放在 `tmpdir()` **之外**：放在里面会先命中 scratch，
    // 测到的就不是 configurable 档了。
    const customRoot = mkdtempSync(join(homedir(), 'openawork-cfg-'));
    try {
      process.env['OPENAWORK_WRITABLE_PATH_PREFIXES'] = customRoot;
      resetPathTierCachesForTesting();

      const target = join(customRoot, 'nested', 'file.txt');
      expect(evaluateOutsidePathAccess({ safePath: target, access: 'write' })).toMatchObject({
        allowed: true,
        tier: 'configurable',
      });
      expect(evaluateOutsidePathAccess({ safePath: target, access: 'read' })).toMatchObject({
        allowed: true,
        tier: 'configurable',
      });
    } finally {
      rmSync(customRoot, { recursive: true, force: true });
    }
  });
});

describe('describeWritableLocations · 文案必须与实际放行同源', () => {
  it('默认列出工作区与临时目录', () => {
    const locations = describeWritableLocations();

    expect(locations[0]).toContain('会话工作区内');
    // restricted 模式下网关会故意只列工作区（列了 `/tmp` 也是必然失败的
    // 建议），此时不断言临时目录的存在。
    if (!WORKSPACE_ACCESS_RESTRICTED) {
      expect(locations.some((entry) => entry.includes('系统临时目录'))).toBe(true);
    }
  });

  it('关闭 scratch 后不再声称临时目录可用', () => {
    process.env['OPENAWORK_SCRATCH_ACCESS'] = 'off';

    const locations = describeWritableLocations();

    expect(locations.some((entry) => entry.includes('系统临时目录'))).toBe(false);
  });

  it('includeTiered=false（渠道会话）只列工作区，不误导去写 /tmp', () => {
    // 渠道会话不享受分级放宽（见 workspace-safety 的说明），文案必须同步排除。
    const locations = describeWritableLocations({ includeTiered: false });

    expect(locations).toEqual(['会话工作区内（推荐，可用 `temp/` 这类已 gitignore 的目录）']);
  });
});

describe('resolveScratchRoots · 必须覆盖系统公共临时目录', () => {
  it('POSIX 上包含 /tmp（macOS 的 tmpdir() 是另一条路径）', () => {
    if (process.platform === 'win32') return;

    // macOS 的 `os.tmpdir()` 是每用户私有的 `$TMPDIR`（/var/folders/…/T），
    // 而 `/tmp` 是独立路径。只认 tmpdir() 会让「写 /tmp」在 macOS 上依旧报越界。
    expect(resolveScratchRoots()).toContain('/tmp');
  });

  it('结果去重（Linux 上 tmpdir() 就是 /tmp，不该出现两遍）', () => {
    const roots = resolveScratchRoots();

    expect(new Set(roots).size).toBe(roots.length);
  });

  it('/tmp 下的新文件被判定为 scratch 且放行', () => {
    // 这条不依赖 tmpdir() 与 /tmp 是否同一个目录，因此 macOS 上也成立。
    expect(classifyOutsidePath('/tmp/openawork-tiers-probe')).toBe('scratch');
    expect(
      evaluateOutsidePathAccess({ safePath: '/tmp/openawork-tiers-probe', access: 'write' }),
    ).toMatchObject({ allowed: true, tier: 'scratch' });
  });
});

describe('describeGatewayInternalPathNote · 内部数据目录要指名正确的回滚入口', () => {
  it('数据目录下的路径给出专门说明（而不只是「换个目录」）', () => {
    const note = describeGatewayInternalPathNote(
      join(resolveGatewayDataDir(), 'file-backups', 'text', 'abc123.ts'),
    );

    expect(note).not.toBeNull();
    expect(note).toContain('内部数据目录');
    // 必须指向真实存在的入口；否则模型会换个写法继续试。
    expect(note).toContain('workspace_review_revert');
  });

  it('普通工作区路径不追加说明（不误伤普通越界拒绝）', () => {
    expect(describeGatewayInternalPathNote(join(scratchRoot, 'a.txt'))).toBeNull();
  });
});
