/**
 * `benignExit` 必须参与结构化 `isError` 的判定（回归）。
 *
 * 背景（真实现场）：`benignExit` 是「这个退出码不是失败」的权威信号
 * （`isBenignExitOne`：grep / rg / git grep / diff / cmp 的退出码 1 = 未匹配 / 有差异）。
 * 但它长期只喂给模型可见的 `<bash_metadata>` 提示与排障包分类，`isError` 仍然只看
 * `exitCode !== 0`，于是**同一条命令拿到两个互相矛盾的结论**：
 *
 *   - 顶层 `ls ... | grep -i playwright`（退出码 1）带 `benignExit: true`，
 *     排障包把它归成「语义正常，不是失败」；
 *   - 同一份结果在 `run_code` 里被 `invokeTool` 读成 `isError === true`，
 *     直接 `throw new Error('工具 bash 返回错误：…')`，整段编排脚本被打断。
 *
 * 模型写「grep 没找到就换条路」这种完全合理的编排必然失败，还要多烧几轮重试。
 * 因此两个出口都必须收敛成 `exitCode !== 0 && !benignExit`，且 `isBenignExitOne`
 * 保持唯一判定源（两处都只读已算好的结果，不重算谓词）。
 *
 * 同时锁住一条回归底线：这次改动**不得**改变模型读到的 `<bash_metadata>` 文案。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResult, SSHToolProxy } from '@openAwork/agent-core';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import type { BashExecutionResult } from '../../tools/bash-tools.js';
import { buildPartialFailureHint } from '../../tools/bash-tools.js';
import type { SandboxHandlerContext } from '../../tools/sandbox/context.js';
import { handleBashTool } from '../../tools/sandbox/handlers/bash.js';
import { executeSshRemoteTool } from '../../tools/ssh-remote-execution.js';
import type { SshRemoteExecutionContext } from '../../tools/ssh-remote-execution.js';

/**
 * `buildBenignExitHint` 的原文。
 *
 * 刻意写成字面量而不是调用该函数：这条断言的意义就是「模型读到的提示一个字都没变」，
 * 用被测函数自身取期望值会让它永远成立。
 */
const BENIGN_EXIT_HINT =
  '命令退出码为 1；对 grep / rg / git grep / diff / cmp 来说，这通常表示' +
  '“未匹配”或“存在差异”，不是执行失败。若预期有匹配，请检查 pattern、路径或比较对象。';

/** grep 无匹配（退出码 1）——`benignExit` 的唯一来源。 */
const GREP_NO_MATCH_COMMAND = 'grep -q __openawork_no_such_pattern__ /dev/null';
/** 同一类命令的真失败（退出码 2：参数错误），`benignExit` 必须缺席。 */
const GREP_BROKEN_COMMAND = 'grep --definitely-not-a-flag x /dev/null';
/** 非 grep 类命令的退出码 1（真失败），`benignExit` 必须缺席。 */
const FAILING_COMMAND = 'cat /__openawork_no_such_file__';

// ─── 本地路径（handlers/bash.ts） ───────────────────────────────────────────

const LOCAL_SESSION_ID = 'benign-exit-iserror-session';
const LOCAL_USER_ID = 'benign-exit-iserror-user';
let localWorkdir = '';

/**
 * 本地路径要真实跑一次 shell，而 `handleBashTool` 会经 `getSessionOwnerUserId`
 * 与 `assertSessionWorkingDirectory` 读 `sessions` —— 所以这里起一个真实的内存库
 * 并建一条绑定了临时工作目录的会话（与 `__tests__/session/*` 的既有做法一致）。
 */
beforeAll(async () => {
  await connectDb();
  await migrate();
  localWorkdir = await mkdtemp(path.join(tmpdir(), 'openawork-benign-exit-'));
  sqliteRun('INSERT OR REPLACE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    LOCAL_USER_ID,
    'benign-exit@example.test',
    'hash',
  ]);
  sqliteRun('INSERT OR REPLACE INTO sessions (id, user_id, metadata_json) VALUES (?, ?, ?)', [
    LOCAL_SESSION_ID,
    LOCAL_USER_ID,
    JSON.stringify({ workingDirectory: localWorkdir }),
  ]);
});

afterAll(async () => {
  sqliteRun('DELETE FROM sessions WHERE id = ?', [LOCAL_SESSION_ID]);
  sqliteRun('DELETE FROM users WHERE id = ?', [LOCAL_USER_ID]);
  await closeDb();
  await rm(localWorkdir, { recursive: true, force: true });
});

function makeLocalContext(command: string): SandboxHandlerContext {
  const rawInput = { command, description: '验证 benignExit 参与 isError 判定' };
  return {
    request: { toolCallId: 'call-bash', toolName: 'bash', rawInput },
    sessionId: LOCAL_SESSION_ID,
    rawInput,
    signal: new AbortController().signal,
    observability: undefined,
    executionContext: undefined,
    sshResolution: null,
    executeGatewayManagedTool: async () => null,
    executeNestedTool: async () => {
      throw new Error('本用例不涉及再入派发');
    },
  };
}

async function runLocalBash(command: string) {
  const result = await handleBashTool(makeLocalContext(command));
  if (!result) throw new Error('handleBashTool 对 bash 请求不应返回 null');
  return { isError: result.isError, execution: result.output as BashExecutionResult };
}

describe('本地 bash：benignExit 参与 isError 判定', () => {
  it.skipIf(process.platform === 'win32')('grep 无匹配（退出码 1）不再被判成失败', async () => {
    const { isError, execution } = await runLocalBash(GREP_NO_MATCH_COMMAND);

    expect(execution.exitCode).toBe(1);
    expect(execution.benignExit).toBe(true);
    // 本次改动的全部意义：结构化字段说了「不是失败」，isError 必须跟着说。
    expect(isError).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('同一命令退出码 2 仍然判成失败', async () => {
    const { isError, execution } = await runLocalBash(GREP_BROKEN_COMMAND);

    expect(execution.exitCode).toBeGreaterThan(1);
    expect(execution.benignExit).toBeUndefined();
    expect(isError).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('非 grep 的退出码 1 仍然判成失败', async () => {
    const { isError, execution } = await runLocalBash(FAILING_COMMAND);

    expect(execution.exitCode).toBe(1);
    expect(execution.benignExit).toBeUndefined();
    // 回归底线：退出码 1 只有在 `isBenignExitOne` 命中时才是成功语义，
    // 不能退化成「退出码 1 一律不报错」。
    expect(isError).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    '模型可见的 <bash_metadata> 提示一个字都没变',
    async () => {
      const { execution } = await runLocalBash(GREP_NO_MATCH_COMMAND);

      expect(execution.output).toContain('<bash_metadata>');
      expect(execution.output).toContain(BENIGN_EXIT_HINT);
    },
  );

  /**
   * 退出码 2 的补充解释（2026-12-02 排障）。
   *
   * 现场：`grep -n pattern a.ts b.ts c.ts` 里有一个路径不存在，grep 仍把其余
   * 路径的匹配写进 stdout，然后以 2 退出。`isBenignExitOne` 只覆盖 1，于是这条
   * 走 `isError`，模型只看到「工具返回错误」，既不知道错在哪个路径，也不知道
   * stdout 里已有的匹配仍然可用。
   *
   * 两条不变量必须同时成立：① **仍然是失败**（退出码 2 确实有错误，不能判成
   * benign）；② 模型必须拿到「2 = 部分路径有问题」这句解释。
   */
  it.skipIf(process.platform === 'win32')(
    'grep 退出码 2 追加「部分路径不存在」的解释，但仍是失败',
    async () => {
      const { isError, execution } = await runLocalBash(
        'grep -n __openawork_probe__ /tmp/__openawork_missing_target__.ts /dev/null',
      );

      expect(execution.exitCode).toBe(2);
      expect(execution.benignExit).toBeUndefined();
      // 回归底线不变：退出码 2 依然是失败。
      expect(isError).toBe(true);
      // 但模型必须知道「2 = 有输入路径有问题」，而不是「没有匹配」。
      expect(execution.output).toContain('<bash_metadata>');
      expect(execution.output).toContain('有输入路径不存在或不可读');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'grep 退出码 2 且 stderr 是正则语法错误时，归因到 pattern 而不是路径',
    async () => {
      // 现场原形（2026-12-04）：`grep -n 'setGroupNodes([])' f.ts` 里的 `[]` 是
      // 空字符类，GNU grep 报 `Unmatched [`、BSD grep 报 `brackets ([ ]) not
      // balanced`，两者都以 2 退出。旧实现一律断言「有输入路径不存在或不可读」，
      // 模型据此去核对一个确实存在的文件。
      const { isError, execution } = await runLocalBash("grep -n 'setGroupNodes([])' /dev/null");

      expect(execution.exitCode).toBe(2);
      expect(isError).toBe(true);
      expect(execution.output).toContain('正则语法错误');
      // 回归底线：不得再把成因说死成路径问题。
      expect(execution.output).not.toContain('有输入路径不存在或不可读');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'grep 退出码 2 且 stderr 是选项错误时，归因到 flag',
    async () => {
      const { execution } = await runLocalBash(GREP_BROKEN_COMMAND);

      expect(execution.exitCode).toBe(2);
      expect(execution.output).toContain('选项 / 参数错误');
      expect(execution.output).not.toContain('有输入路径不存在或不可读');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'grep 退出码 2 且 stderr 无已知特征时，给中性归因（不猜成因）',
    async () => {
      // 直接喂纯函数，不真跑 shell：真实 grep 的退出码 2 几乎总带可识别特征
      // （正则 / 路径 / 选项），造不出「未知成因」这个分支——用真命令写的用例
      // 会静默变成一条永远不会失败的假测试。
      const hint = buildPartialFailureHint({
        command: 'grep -n probe notes.md',
        exitCode: 2,
        kind: 'exit',
        isPowerShell: false,
        output: 'grep: something went wrong',
      });

      expect(hint).toContain('执行过程中有错误');
      expect(hint).toContain('按上面的 stderr 原文判断');
      // 中性文案会**列举**三种成因，所以不能用 `not.toContain('正则语法错误')`：
      // 那会把「列举」误判成「断言」。要钉的是断言句式。
      expect(hint).not.toContain('报的是**正则语法错误**');
      expect(hint).not.toContain('有输入路径不存在或不可读');
    },
  );

  it('BSD grep（macOS）的正则错误特征同样归因到 pattern', () => {
    // CI 跑 Linux（GNU grep），BSD 的文案永远碰不到；单独钉一条纯函数用例，
    // 否则那几条 `not balanced` / `invalid repetition count` 特征没人守。
    const hint = buildPartialFailureHint({
      command: "grep -n 'setGroupNodes([])' notes.md",
      exitCode: 2,
      kind: 'exit',
      isPowerShell: false,
      output: 'grep: brackets ([ ]) not balanced',
    });

    expect(hint).toContain('正则语法错误');
    expect(hint).not.toContain('有输入路径不存在或不可读');
  });

  it('拿不到 output 时不猜成因（老调用方 / 未接线）', () => {
    const hint = buildPartialFailureHint({
      command: 'grep -n probe notes.md',
      exitCode: 2,
      kind: 'exit',
      isPowerShell: false,
    });

    expect(hint).toContain('执行过程中有错误');
    expect(hint).not.toContain('报的是**正则语法错误**');
    expect(hint).not.toContain('有输入路径不存在或不可读');
  });

  it.skipIf(process.platform === 'win32')(
    '非搜索类命令的退出码 2 不追加该解释（避免噪音）',
    async () => {
      // `ls` 两个不存在的路径同样以 2 退出，但它不是「部分输入」语义：
      // 单个路径不存在就是彻底失败，给「stdout 里还有结果」的暗示会误导。
      const { isError, execution } = await runLocalBash(
        'ls /__openawork_missing_a__ /__openawork_missing_b__',
      );

      expect(execution.exitCode).toBe(2);
      expect(isError).toBe(true);
      expect(execution.output).not.toContain('有输入路径不存在或不可读');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'grep 退出码 1 不带「部分路径」解释（两条提示互斥）',
    async () => {
      const { execution } = await runLocalBash(GREP_NO_MATCH_COMMAND);

      expect(execution.exitCode).toBe(1);
      expect(execution.output).toContain(BENIGN_EXIT_HINT);
      expect(execution.output).not.toContain('有输入路径不存在或不可读');
    },
  );
});

// ─── SSH 远端路径（ssh-remote-execution.ts） ────────────────────────────────

function createProxy(execCommand: () => Promise<ExecResult>): SSHToolProxy {
  return {
    execCommand,
    readFile: async () => ({ path: '/tmp/probe', content: '', encoding: 'utf8', truncated: false }),
    readFileBytes: async () => ({
      data: Buffer.alloc(0),
      size: 0,
      truncated: false,
      isDirectory: false,
    }),
    writeFile: async () => undefined,
    listFiles: async () => [],
  };
}

function createRemoteContext(proxy: SSHToolProxy): SshRemoteExecutionContext {
  return {
    sessionId: 'benign-exit-iserror-session',
    boundSessionId: 'benign-exit-iserror-session',
    connectionId: 'conn-1',
    host: '192.168.123.5',
    username: 'await',
    port: 2719,
    baseDir: '/home/await',
    proxy,
  };
}

async function runRemoteBash(command: string, exitCode: number, stderr = '') {
  const proxy = createProxy(async () => ({ stdout: '', stderr, exitCode }));
  const result = await executeSshRemoteTool({
    request: { toolCallId: 'call-remote-bash', toolName: 'bash', rawInput: { command } },
    sessionId: 'benign-exit-iserror-session',
    context: createRemoteContext(proxy),
  });
  if (!result) throw new Error('executeSshRemoteTool 对 bash 请求不应返回 null');
  return { isError: result.isError, execution: result.output as BashExecutionResult };
}

describe('SSH 远端 bash：benignExit 参与 isError 判定', () => {
  it('远端 grep 无匹配（退出码 1）不再被判成失败', async () => {
    const { isError, execution } = await runRemoteBash('grep -c "foo" notes.md', 1);

    expect(execution.exitCode).toBe(1);
    expect(execution.benignExit).toBe(true);
    expect(isError).toBe(false);
  });

  it('远端同一命令退出码 2 仍然判成失败', async () => {
    const { isError, execution } = await runRemoteBash('grep -c "foo" notes.md', 2);

    expect(execution.exitCode).toBe(2);
    expect(execution.benignExit).toBeUndefined();
    expect(isError).toBe(true);
  });

  it('远端非 grep 的退出码 1 仍然判成失败', async () => {
    const { isError, execution } = await runRemoteBash('cat /root/secret', 1);

    expect(execution.exitCode).toBe(1);
    expect(execution.benignExit).toBeUndefined();
    expect(isError).toBe(true);
  });

  it('远端模型可见的 <bash_metadata> 提示与本地同源', async () => {
    const { execution } = await runRemoteBash('grep -c "foo" notes.md', 1);

    expect(execution.output).toContain('<bash_metadata>');
    expect(execution.output).toContain(BENIGN_EXIT_HINT);
  });

  /**
   * 远端退出码 2 的成因分叉必须与本地同源。
   *
   * 远端曾整段缺失这条提示，于是同一条 `grep 'x('` 在本地能拿到成因、在远端只
   * 得到一句「工具返回错误」——两侧分类口径当场分叉。
   */
  it('远端 grep 退出码 2 的成因分叉与本地同源', async () => {
    const { isError, execution } = await runRemoteBash(
      "grep -n 'setGroupNodes([])' notes.md",
      2,
      'grep: Unmatched [, [^, [:, [., or [=',
    );

    expect(isError).toBe(true);
    expect(execution.output).toContain('正则语法错误');
    expect(execution.output).not.toContain('有输入路径不存在或不可读');
  });

  it('远端 grep 退出码 2 且 stderr 是路径不存在时，仍归因到路径', async () => {
    const { execution } = await runRemoteBash(
      'grep -n probe missing.ts',
      2,
      'grep: missing.ts: No such file or directory',
    );

    expect(execution.output).toContain('有输入路径不存在或不可读');
    expect(execution.output).not.toContain('正则语法错误');
  });
});
