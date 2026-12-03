import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_FS_MAGICS, isNetworkFsMagic } from '@openAwork/platform-adapter';
import {
  __resetJournalDecisionLogForTesting,
  applyJournalMode,
  describeJournalDecision,
  effectiveDbPath,
  isNetworkFileSystem,
  journalModeAssignment,
  journalModePragma,
  logJournalDecisionOnce,
  resolveJournalMode,
  sanitizeHostDiscriminator,
  warnIfLegacyDatabaseShadowed,
} from '../../infra/sqlite-journal.js';

/** 本地盘魔数样本（ext4 / tmpfs / overlayfs / btrfs）。 */
const LOCAL_MAGICS = [0xef53, 0x01021994, 0x794c7630, 0x9123683e];

const readLocal = (): number => 0xef53;
const readNfs = (): number => 0x6969;
const readUnavailable = (): null => null;

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'openawork-journal-'));
  __resetJournalDecisionLogForTesting();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('网络文件系统判定', () => {
  it('任务要求的六种网络文件系统魔数都判为网络盘', () => {
    // NFS / SMB / CIFS / FUSE / AFS / 9P / Ceph（任务下限），外加参考实现补齐的其余远端文件系统。
    for (const magic of [
      0x6969, 0x517b, 0xff534d42, 0x65735546, 0x5346414f, 0x01021997, 0xc36400,
    ]) {
      expect(isNetworkFsMagic(magic), `magic 0x${magic.toString(16)}`).toBe(true);
    }
    expect(NETWORK_FS_MAGICS.length).toBeGreaterThanOrEqual(7);
  });

  it('本地文件系统魔数判为本地盘', () => {
    for (const magic of LOCAL_MAGICS) {
      expect(isNetworkFsMagic(magic), `magic 0x${magic.toString(16)}`).toBe(false);
    }
  });

  it('32 位内核符号扩展后的 CIFS 魔数仍能命中', () => {
    // 32 位内核把最高位为 1 的魔数报成负数（CIFS 0xFF534D42 → -11317950）。
    // 只测这一种形态：JS 的 number 无法精确表示 2^64 附近的符号扩展值（ulp 会吃掉低位），
    // 硬写 0xFFFF_FFFF_FF53_4D42 会得到一个被四舍五入后的、低 32 位已变形的数字。
    expect(isNetworkFsMagic(0xff534d42 - 0x100000000)).toBe(true);
    expect(isNetworkFsMagic(-11317950)).toBe(true);
  });

  it('非有限值一律判为本地盘', () => {
    expect(isNetworkFsMagic(Number.NaN)).toBe(false);
    expect(isNetworkFsMagic(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('tmpdir 在真实文件系统上是本地盘（不依赖 CI 机器的具体类型）', () => {
    expect(isNetworkFileSystem(tmpdir())).toBe(false);
  });

  it('注入 NFS 读数时判为网络盘', () => {
    expect(isNetworkFileSystem(workDir, readNfs)).toBe(true);
  });

  it('注入本地读数时判为本地盘', () => {
    expect(isNetworkFileSystem(workDir, readLocal)).toBe(false);
  });

  it('探不到文件系统类型时按本地盘处理（不降级 macOS / Windows 用户）', () => {
    expect(isNetworkFileSystem(workDir, readUnavailable)).toBe(false);
    expect(isNetworkFileSystem('/definitely/not/here', () => null)).toBe(false);
  });

  it('statfs 抛错时按本地盘处理', () => {
    const thrower = (): number => {
      throw new Error('statfs failed');
    };
    expect(isNetworkFileSystem(workDir, thrower)).toBe(false);
  });
});

describe('journal 模式选择', () => {
  it('本地盘选 wal，网络盘选 truncate', () => {
    expect(resolveJournalMode(join(workDir, 'openAwork.db'), readLocal)).toBe('wal');
    expect(resolveJournalMode(join(workDir, 'openAwork.db'), readNfs)).toBe('truncate');
  });

  it(':memory: 恒为 wal（没有落盘日志可言）', () => {
    expect(resolveJournalMode(':memory:', readNfs)).toBe('wal');
  });

  it('PRAGMA 文本与模式一致（两种运行时共用同一份取值）', () => {
    expect(journalModeAssignment('wal')).toBe('journal_mode=WAL');
    expect(journalModeAssignment('truncate')).toBe('journal_mode=TRUNCATE');
    expect(journalModePragma('wal')).toBe('PRAGMA journal_mode=WAL');
    expect(journalModePragma('truncate')).toBe('PRAGMA journal_mode=TRUNCATE');
  });
});

describe('per-host 库文件路径', () => {
  it('wal 模式原样返回（本地盘必须仍是 openAwork.db）', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(effectiveDbPath(dbPath, 'wal', 'some-host')).toBe(dbPath);
  });

  it('truncate 模式加本机后缀', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(effectiveDbPath(dbPath, 'truncate', 'build-box')).toBe(`${dbPath}.build-box`);
  });

  it('已带本机后缀的路径幂等（不会拼出 .host.host）', () => {
    const dbPath = join(workDir, 'openAwork.db');
    const once = effectiveDbPath(dbPath, 'truncate', 'build-box');
    expect(effectiveDbPath(once, 'truncate', 'build-box')).toBe(once);
  });

  it(':memory: 永远不加后缀', () => {
    expect(effectiveDbPath(':memory:', 'truncate', 'build-box')).toBe(':memory:');
  });

  it('主机名清洗：只保留 [A-Za-z0-9._-]，统一小写，去掉首尾分隔符', () => {
    expect(sanitizeHostDiscriminator('Build-Box')).toBe('build-box');
    expect(sanitizeHostDiscriminator('MacBook Pro/16')).toBe('macbookpro16');
    expect(sanitizeHostDiscriminator('.host_with.dots-')).toBe('host_with.dots');
    expect(sanitizeHostDiscriminator('主机一')).toBe('unknown-host');
    expect(sanitizeHostDiscriminator('')).toBe('unknown-host');
    expect(sanitizeHostDiscriminator(null)).toBe('unknown-host');
    expect(sanitizeHostDiscriminator(undefined)).toBe('unknown-host');
  });

  it('主机名长度封顶，避免超长文件名', () => {
    const tag = sanitizeHostDiscriminator('a'.repeat(200));
    expect(tag.length).toBe(32);
  });

  it('清洗后为空时回落 unknown-host，路径仍然可用', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(effectiveDbPath(dbPath, 'truncate', '///')).toBe(`${dbPath}.unknown-host`);
  });
});

describe('决策描述', () => {
  it('网络盘给出 network-fs + truncate + per-host 路径', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(describeJournalDecision(dbPath, readNfs, 'build-box')).toEqual({
      mode: 'truncate',
      effectivePath: `${dbPath}.build-box`,
      reason: 'network-fs',
    });
  });

  it('本地盘给出 local-fs + wal + 原始路径', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(describeJournalDecision(dbPath, readLocal, 'build-box')).toEqual({
      mode: 'wal',
      effectivePath: dbPath,
      reason: 'local-fs',
    });
  });

  it('探不到文件系统类型给出 statfs-unavailable + wal', () => {
    const dbPath = join(workDir, 'openAwork.db');
    expect(describeJournalDecision(dbPath, readUnavailable, 'build-box')).toEqual({
      mode: 'wal',
      effectivePath: dbPath,
      reason: 'statfs-unavailable',
    });
  });
});

describe('applyJournalMode', () => {
  function recordExec(): { statements: string[]; db: { exec(sql: string): void } } {
    const statements: string[] = [];
    return {
      statements,
      db: {
        exec(sql: string): void {
          statements.push(sql);
        },
      },
    };
  }

  it('wal 模式只发一条 PRAGMA', () => {
    const { statements, db } = recordExec();
    applyJournalMode(db, 'wal');
    expect(statements).toEqual(['PRAGMA journal_mode=WAL']);
  });

  it('truncate 模式先独占再切模式，最后退回 NORMAL', () => {
    const { statements, db } = recordExec();
    applyJournalMode(db, 'truncate');
    expect(statements).toEqual([
      'PRAGMA locking_mode=EXCLUSIVE',
      'PRAGMA journal_mode=TRUNCATE',
      'PRAGMA locking_mode=NORMAL',
    ]);
  });

  it('切换失败时仍退回 NORMAL 并保留原始错误', () => {
    const statements: string[] = [];
    const db = {
      exec(sql: string): void {
        statements.push(sql);
        if (sql.includes('journal_mode')) {
          throw new Error('database is locked');
        }
      },
    };
    expect(() => applyJournalMode(db, 'truncate')).toThrow('database is locked');
    expect(statements.at(-1)).toBe('PRAGMA locking_mode=NORMAL');
  });
});

describe('启动日志', () => {
  it('决策日志只打一次（同进程内不重复刷屏）', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbPath = join(workDir, 'openAwork.db');

    logJournalDecisionOnce(dbPath);
    logJournalDecisionOnce(dbPath);
    logJournalDecisionOnce(dbPath);

    expect(log.mock.calls.length + warn.mock.calls.length).toBe(1);
  });

  it('旧库存在且 per-host 库不存在时告警（不自动接管数据）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbPath = join(workDir, 'openAwork.db');
    writeFileSync(dbPath, '');
    const decision = describeJournalDecision(dbPath, readNfs, 'build-box');

    warnIfLegacyDatabaseShadowed(dbPath, decision);

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('per-host 库已存在时不再告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbPath = join(workDir, 'openAwork.db');
    const decision = describeJournalDecision(dbPath, readNfs, 'build-box');
    writeFileSync(dbPath, '');
    writeFileSync(decision.effectivePath, '');

    warnIfLegacyDatabaseShadowed(dbPath, decision);

    expect(warn).not.toHaveBeenCalled();
  });

  it('本地盘（wal）永远不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbPath = join(workDir, 'openAwork.db');
    writeFileSync(dbPath, '');

    warnIfLegacyDatabaseShadowed(dbPath, describeJournalDecision(dbPath, readLocal, 'build-box'));

    expect(warn).not.toHaveBeenCalled();
  });

  /**
   * 读取器抛错必须与「探不到」同口径。
   *
   * `describeJournalDecision` 跑在 `db.ts` 的**模块求值**路径上
   * （`resolveEffectiveDbPath()`），异常冒出去就是网关在 import 阶段直接起不来，
   * 而错误信息只会指向「数据库模块加载失败」。两条路径（`isNetworkFileSystem` /
   * `describeJournalDecision`）必须共用同一个安全读取器，否则只兜一处会留下
   * 「工具路径没事、启动路径崩」的不对称。
   */
  it('statfs 读取器抛错时按「探不到」处理，不向上抛', () => {
    const throwing = (): number => {
      throw new Error('statfs exploded');
    };
    const dbPath = join(workDir, 'openAwork.db');

    expect(() => resolveJournalMode(dbPath, throwing)).not.toThrow();
    expect(resolveJournalMode(dbPath, throwing)).toBe('wal');

    const decision = describeJournalDecision(dbPath, throwing, 'build-box');
    expect(decision.reason).toBe('statfs-unavailable');
    expect(decision.mode).toBe('wal');
    expect(decision.effectivePath).toBe(dbPath);
  });
});
