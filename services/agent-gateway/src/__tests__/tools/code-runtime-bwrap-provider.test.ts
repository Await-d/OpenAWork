import { describe, expect, it } from 'vitest';

import {
  buildBwrapArgs,
  createBwrapCodeRuntimeProvider,
  findBwrapBinary,
  resolveEvalArgs,
  resolveRuntimeDir,
} from '../../tools/sandbox/code-runtime/bwrap-provider.js';

/**
 * bwrap 执行基底。
 *
 * 分两层：剖面（纯函数，任何机器都能跑）与端到端（需要本机有 bwrap，没有则跳过）。
 * 分开是因为 CI 镜像未必装 bubblewrap —— 那不该让剖面断言一起消失。
 */
describe('bwrap 剖面构造', () => {
  it('默认拒绝：整棵根树只读，而不是逐条放行', () => {
    const args = buildBwrapArgs({ runtimePath: '/usr/bin/node', runtimeArgs: ['-e', 'x'] });
    const roBindRoot = args.indexOf('--ro-bind');
    expect(args[roBindRoot + 1]).toBe('/');
    expect(args[roBindRoot + 2]).toBe('/');
    // 没有 --bind（可写挂载）：沙箱里不该有任何可写的宿主路径。
    expect(args).not.toContain('--bind');
  });

  it('敏感目录一律被 tmpfs 盖掉', () => {
    const args = buildBwrapArgs({ runtimePath: '/usr/bin/node', runtimeArgs: [] });
    for (const dir of ['/home', '/root', '/run', '/tmp']) {
      expect(args.join(' ')).toContain(`--tmpfs ${dir}`);
    }
  });

  it('网络与父子进程生命周期都隔离', () => {
    const args = buildBwrapArgs({ runtimePath: '/usr/bin/node', runtimeArgs: [] });
    expect(args).toContain('--unshare-all');
    expect(args).toContain('--die-with-parent');
  });

  it('运行时在 /home 下时单独挂回来（否则 /home 被 tmpfs 盖掉后跑不起来）', () => {
    const args = buildBwrapArgs({ runtimePath: '/home/u/.bun/bin/bun', runtimeArgs: [] });
    expect(args.join(' ')).toContain('--ro-bind /home/u/.bun/bin /home/u/.bun/bin');
  });

  it('运行时在系统路径下时不额外挂载（根树只读已经够）', () => {
    const args = buildBwrapArgs({ runtimePath: '/usr/bin/node', runtimeArgs: [] });
    expect(args.join(' ')).not.toContain('--ro-bind /usr/bin');
  });

  it('把运行时目录与命令行正确拼成尾段', () => {
    const args = buildBwrapArgs({
      runtimePath: '/usr/bin/node',
      runtimeArgs: ['--input-type=module', '--eval', 'code'],
    });
    expect(args.slice(-7)).toEqual([
      '--chdir',
      '/tmp',
      '--',
      '/usr/bin/node',
      '--input-type=module',
      '--eval',
      'code',
    ]);
  });

  it('resolveRuntimeDir 对根目录下的可执行文件不返回空串', () => {
    expect(resolveRuntimeDir('/node')).toBe('/');
    expect(resolveRuntimeDir('/usr/bin/node')).toBe('/usr/bin');
  });

  it('bun 与 node 的 eval 旗标不同（node 要声明模块类型才能用顶层 await）', () => {
    expect(resolveEvalArgs('/x/bun', 'code')).toEqual(['--eval', 'code']);
    expect(resolveEvalArgs('/x/node', 'code')).toEqual(['--input-type=module', '--eval', 'code']);
  });
});

const bwrapBinary = findBwrapBinary();
const runnable = bwrapBinary !== null;

describe.skipIf(!runnable)('bwrap 端到端', () => {
  const provider = createBwrapCodeRuntimeProvider();

  it('能执行代码并拿回返回值', async () => {
    const result = await provider.run({
      code: 'return 6 * 7;',
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(42);
  }, 30_000);

  it('工具调用经协议往返宿主，参数与返回值都保真', async () => {
    const calls: Array<{ tool: string; params: unknown }> = [];
    const result = await provider.run({
      code: `
        const a = await tools.read({ file_path: '/tmp/a.txt' });
        const b = await tools.call('glob', { pattern: '*.ts' });
        return { a, b };
      `,
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
      invokeTool: async (toolName, parameters) => {
        calls.push({ tool: toolName, params: parameters });
        return toolName === 'read' ? '文件内容' : ['x.ts'];
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({ a: '文件内容', b: ['x.ts'] });
    expect(calls).toEqual([
      { tool: 'read', params: { file_path: '/tmp/a.txt' } },
      { tool: 'glob', params: { pattern: '*.ts' } },
    ]);
  }, 30_000);

  it('沙箱子进程不继承网关环境变量', async () => {
    const key = 'OPENAWORK_PTC_TEST_SECRET';
    const previous = process.env[key];
    process.env[key] = 'gateway-secret';

    try {
      const result = await provider.run({
        code: `return globalThis.process?.env[${JSON.stringify(key)}] ?? null;`,
        timeoutMs: 20_000,
        globals: {},
        onTimeout: () => {},
      });

      expect(result.error).toBeUndefined();
      expect(result.value).toBeNull();
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }, 30_000);

  it('子进程 console 日志会转发回网关日志通道', async () => {
    const logs: Array<{ level: string; text: string }> = [];
    const result = await provider.run({
      code: "console.info('扫描完成', { files: 3 }); return 'ok';",
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
      onLog: (level, text) => logs.push({ level, text }),
    });

    expect(result.error).toBeUndefined();
    expect(result.value).toBe('ok');
    expect(logs).toEqual([{ level: 'info', text: '扫描完成 {"files":3}' }]);
  }, 30_000);

  it('沙箱内代码不能直接写宿主文件系统', async () => {
    const result = await provider.run({
      code: `
        const { writeFileSync } = await import('node:fs');
        try {
          writeFileSync('/etc/probe-escape.txt', 'x');
          return 'escaped';
        } catch (error) {
          return 'blocked:' + error.code;
        }
      `,
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toBe('blocked:EROFS');
  }, 30_000);

  it('代码抛错时以 exception 呈现，且带上原因', async () => {
    const result = await provider.run({
      code: 'throw new Error("炸了");',
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
    });
    expect(result.failure).toBe('exception');
    expect(result.error).toContain('炸了');
  }, 30_000);

  it('工具桥缺失时明确报错，而不是把调用当成 undefined', async () => {
    const result = await provider.run({
      code: 'const v = await tools.read({}); return v;',
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
    });
    expect(result.failure).toBe('exception');
    expect(result.error).toContain('宿主未提供工具桥');
  }, 30_000);

  it('超时后终止并归为 timeout', async () => {
    let timedOut = false;
    const result = await provider.run({
      code: 'while (true) {}',
      timeoutMs: 500,
      globals: {},
      onTimeout: () => {
        timedOut = true;
      },
    });
    expect(timedOut).toBe(true);
    expect(result.failure).toBe('timeout');
  }, 30_000);

  it('return 的值不可序列化时归为 exception 并说明原因', async () => {
    const result = await provider.run({
      code: 'const a = {}; a.self = a; return a;',
      timeoutMs: 20_000,
      globals: {},
      onTimeout: () => {},
    });
    expect(result.failure).toBe('exception');
    expect(result.error).toContain('无法序列化');
  }, 30_000);
});
