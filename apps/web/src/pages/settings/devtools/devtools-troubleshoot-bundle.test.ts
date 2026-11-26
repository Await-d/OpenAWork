import { describe, expect, it } from 'vitest';
import {
  buildTroubleshootBundleMarkdown,
  summarizeIssues,
} from './devtools-troubleshoot-bundle.js';
import type { TroubleshootBundleInput } from './devtools-troubleshoot-bundle.js';
import { createInitialDevtoolsSourceStates } from '../state/settings-derived.js';

function baseInput(overrides: Partial<TroubleshootBundleInput> = {}): TroubleshootBundleInput {
  return {
    generatedAt: '2026-09-22T21:30:00.000Z',
    appVersion: '1.1.6',
    buildVersion: '1.1.6+abc1234',
    buildTime: '2026-09-20T10:00:00.000Z',
    gitHash: 'abc1234',
    gitBranch: 'main',
    platform: 'Linux x86_64',
    userAgent: 'Mozilla/5.0 (Test)',
    gatewayUrl: 'http://localhost:3000',
    sourceStates: createInitialDevtoolsSourceStates(),
    diagnostics: [],
    errorLogs: [],
    workers: [],
    ...overrides,
  };
}

describe('buildTroubleshootBundleMarkdown', () => {
  it('空输入时仍输出全部小节并标注（无）', () => {
    const markdown = buildTroubleshootBundleMarkdown(baseInput());

    expect(markdown).toContain('# OpenAWork 排障上下文');
    expect(markdown).toContain('- 应用版本：1.1.6（构建版本 1.1.6+abc1234）');
    expect(markdown).toContain('## 诊断记录（0 条）');
    expect(markdown).toContain('## 错误日志（0 条）');
    expect(markdown).toContain('## Worker 异常（0 个）');
    expect(markdown).toContain('**待排查问题合计：0 项**');
    expect(markdown.match(/（无）/g)).toHaveLength(3);
  });

  it('汇总诊断、错误日志与 Worker 异常的数量与详情', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'packages/agent-core/src/tools/hash-edit.ts',
            message: '编辑失败：锚点哈希不匹配（第 42 行）',
            severity: 'error',
            requestId: 'req-1',
            sessionId: 'ses-1',
            durationMs: 128,
            createdAt: '2026-09-22T21:29:00.000Z',
            toolName: 'edit',
            input: { path: 'hash-edit.ts' },
            output: { error: 'anchor hash mismatch' },
          },
        ],
        errorLogs: [
          {
            level: 'error',
            message: 'stream 中断：缺少 [DONE] 分隔符',
            source: 'gateway',
            timestamp: Date.parse('2026-09-22T21:28:00.000Z'),
            createdAt: '2026-09-22T21:28:00.000Z',
            requestId: 'req-2',
            durationMs: 3021,
            input: { url: 'https://upstream/v1/stream' },
            output: { sawDone: false },
          },
        ],
        workers: [
          {
            id: 'w-1',
            name: 'build-worker',
            status: 'error',
            mode: 'cloud_worker',
            endpoint: 'http://w1',
          },
          { id: 'w-2', name: 'idle-worker', status: 'idle' },
        ],
      }),
    );

    expect(markdown).toContain('- 诊断记录：1 条');
    expect(markdown).toContain('- 错误日志：1 条');
    expect(markdown).toContain('- Worker 异常：1 个');
    expect(markdown).toContain('**待排查问题合计：3 项**');

    expect(markdown).toContain('### 1. 编辑失败：锚点哈希不匹配（第 42 行）');
    expect(markdown).toContain('- 请求 ID：req-1');
    expect(markdown).toContain('"error": "anchor hash mismatch"');

    expect(markdown).toContain('### 1. stream 中断：缺少 [DONE] 分隔符');
    expect(markdown).toContain('- 时间：2026-09-22T21:28:00.000Z');

    expect(markdown).toContain('### 1. build-worker');
    // 非 error 的 Worker 不应出现在异常清单中
    expect(markdown).not.toContain('idle-worker');
  });

  it('诊断与日志载荷中的凭据被脱敏（排障包可外发）', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        gatewayUrl: 'https://user:pass@gateway.example.com',
        diagnostics: [
          {
            filePath: 'providers.json',
            message: '保存失败',
            severity: 'error',
            input: {
              apiKey: 'sk-live-secret',
              headers: { Authorization: 'Bearer abc' },
            },
            output: { endpoint: 'https://user:pass@api.example.com/v1', ok: false },
          },
        ],
        errorLogs: [
          {
            level: 'error',
            message: 'MCP 连接失败',
            source: 'gateway',
            timestamp: Date.parse('2026-09-22T21:28:00.000Z'),
            input: { client_secret: 'oauth-secret' },
            output: { ok: false },
          },
        ],
      }),
    );

    expect(markdown).not.toContain('sk-live-secret');
    expect(markdown).not.toContain('Bearer abc');
    expect(markdown).not.toContain('oauth-secret');
    expect(markdown).not.toContain('user:pass');
    expect(markdown).toContain('- 网关地址：***');
    expect(markdown).toContain('"apiKey": "***"');
    expect(markdown).toContain('"ok": false');
  });

  it('同一事件同时出现在诊断与错误日志时只计一次，并标注重复条数', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'read',
            message: 'Tool error: read',
            severity: 'error',
            requestId: 'call_00_jellyfin',
            createdAt: '2026-10-15T07:44:30.000Z',
            input: { path: '/volume1/docker/1panel/apps/jellyfin/jellyfin/docker-compose.yml' },
            output: 'SSH remote server did not start the sftp subsystem',
          },
        ],
        errorLogs: [
          {
            level: 'error',
            message: 'Tool error: read',
            source: 'tool',
            timestamp: Date.parse('2026-10-15T07:44:30.000Z'),
            createdAt: '2026-10-15T07:44:30.000Z',
            requestId: 'call_00_jellyfin',
            isError: true,
          },
          {
            level: 'error',
            message: 'GET /ssh/files → 501',
            source: 'workflow',
            timestamp: Date.parse('2026-10-15T07:45:00.000Z'),
            createdAt: '2026-10-15T07:45:00.000Z',
            requestId: 'req-sftp-501',
            isError: true,
          },
        ],
      }),
    );

    expect(markdown).toContain('- 诊断记录：1 条');
    expect(markdown).toContain('- 错误日志：2 条（其中 1 条与诊断记录指向同一事件）');
    // 1 条诊断 + 1 条独立的 workflow 错误 = 2 项，而不是直接相加的 3 项。
    expect(markdown).toContain('**待排查问题合计：2 项**');
    expect(markdown).toContain('（已按 requestId 跨数据源去重）');
  });

  it('失败子调用在两个来源中均有对应记录时，仅从合计中去掉 batch 包装错误', () => {
    const output = {
      results: [
        { tool: 'read', isError: true, output: '读取失败' },
        { tool: 'read', isError: false, output: '读取成功' },
        { tool: 'bash', isError: true, output: '命令失败' },
      ],
      total: 3,
    };
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'batch',
            toolName: 'batch',
            message: '批次诊断',
            severity: 'error',
            requestId: 'call_batch',
            output,
          },
          { filePath: 'read', message: '读取诊断', severity: 'error', requestId: 'call_batch:0' },
        ],
        errorLogs: [
          {
            level: 'error',
            source: 'batch',
            message: '批次日志',
            timestamp: 0,
            requestId: 'call_batch',
            output,
          },
          { level: 'error', message: '读取日志', timestamp: 0, requestId: 'call_batch:0' },
          { level: 'error', message: '命令日志', timestamp: 0, requestId: 'call_batch:2' },
        ],
      }),
    );

    expect(markdown).toContain('**待排查问题合计：2 项**');
    expect(markdown).toContain('- 错误日志：3 条（其中 2 条与诊断记录指向同一事件）');
    expect(markdown).toContain('### 1. 批次诊断');
    expect(markdown).toContain('### 1. 批次日志');
    expect(markdown.match(/"results":/g)).toHaveLength(2);
  });

  it.each([
    ['有失败索引缺少对应记录', { results: [{ isError: true }, { isError: true }], total: 2 }],
    ['审计输出省略了部分子结果', { results: [{ isError: true }], total: 2 }],
    ['缺少输出', undefined],
    ['批次自身失败', 'batch requires a non-empty tool_calls array'],
    ['没有失败子项', { results: [{ isError: false }], total: 1 }],
  ])('保留 batch 父错误：%s', (_case, output) => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        errorLogs: [
          {
            level: 'error',
            source: 'batch',
            message: '批次日志',
            timestamp: 0,
            requestId: 'call_batch',
            output,
          },
          { level: 'error', message: '子调用日志', timestamp: 0, requestId: 'call_batch:0' },
        ],
      }),
    );

    expect(markdown).toContain('**待排查问题合计：2 项**');
  });

  it('缺少 requestId 与 id 的记录按各自独立一条计数，不被去重吞掉', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          { filePath: 'read', message: '诊断 A', severity: 'error' },
          { filePath: 'read', message: '诊断 B', severity: 'error' },
        ],
        errorLogs: [
          { level: 'error', message: '日志 C', source: 'gateway', timestamp: 0 },
          { level: 'error', message: '日志 D', source: 'gateway', timestamp: 0 },
        ],
      }),
    );

    expect(markdown).toContain('**待排查问题合计：4 项**');
    expect(markdown).toContain('- 错误日志：2 条\n');
  });

  it('数据源状态表转义竖线，避免破坏表格结构', () => {
    const sourceStates = createInitialDevtoolsSourceStates();
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        sourceStates: {
          ...sourceStates,
          devLogs: {
            ...sourceStates.devLogs,
            status: 'error',
            detail: '响应异常 | 重试中',
            error: 'ECONNREFUSED\n端口 3000',
          },
        },
      }),
    );

    expect(markdown).toContain('响应异常 \\| 重试中');
    expect(markdown).toContain('ECONNREFUSED 端口 3000');
    expect(markdown).toContain('| 失败 |');
  });

  it('按性质拆分待排查项：工具守卫、用户中止、网络中断与需人工判断', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'multi_edit',
            message: 'You must read file "/repo/a.ts" before editing it',
            severity: 'error',
            requestId: 'req-guard',
            toolName: 'multi_edit',
          },
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-abort',
            toolName: 'bash',
            output: { kind: 'aborted', exitCode: 130 },
          },
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-timeout',
            toolName: 'bash',
            output: { kind: 'timeout', exitCode: 124 },
          },
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-eof',
            toolName: 'bash',
            output: {
              kind: 'exit',
              exitCode: 1,
              output: 'failed to get runs: Get "https://api.github.com/x": EOF',
            },
          },
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-real',
            toolName: 'bash',
            output: { kind: 'exit', exitCode: 1, output: 'eslint error: await-thenable' },
          },
        ],
      }),
    );

    expect(markdown).toContain('**待排查问题合计：5 项**');
    expect(markdown).toContain('  - 需人工判断：1 项');
    expect(markdown).toContain('  - 工具守卫拒绝（模型参数不合工具契约）：1 项');
    expect(markdown).toContain('  - 网络 / 超时：2 项');
    expect(markdown).toContain('  - 用户主动中止：1 项');
  });

  it('无可忽略项时不输出性质拆分（避免把概览撑成新噪音源）', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'services/agent-gateway/src/routes/artifacts.ts',
            message: 'Unexpected `await` of a non-Promise (non-"Thenable") value',
            severity: 'error',
            requestId: 'req-real-only',
            toolName: 'bash',
          },
        ],
      }),
    );

    expect(markdown).toContain('**待排查问题合计：1 项**');
    expect(markdown).not.toContain('需人工判断');
  });
});

describe('summarizeIssues 性质拆分', () => {
  it('各项之和恒等于合计，且 batch 包装错误被剔除时不计入', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message: 'Command substitution `$(...)` is not allowed.',
          severity: 'error',
          requestId: 'call_guard',
        },
        {
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'call_abort',
          output: { kind: 'aborted' },
        },
        {
          filePath: 'bash',
          message: 'Tool error: batch',
          severity: 'error',
          requestId: 'call_batch',
          toolName: 'batch',
          output: { results: [{ isError: true }, { isError: false }], total: 2 },
        },
        {
          filePath: 'bash',
          message: '子调用失败',
          severity: 'error',
          requestId: 'call_batch:0',
        },
      ],
      // 与诊断记录同一条事件：应计入重复数，不得再算一项。
      errorLogs: [
        { level: 'error', message: '同一条守卫错误', timestamp: 0, requestId: 'call_guard' },
      ],
      workers: [{ id: 'w-1', name: 'worker', status: 'error' }],
    });

    const { other, toolGuard, benignExit, transport, userAbort } = summary.breakdown;
    expect(other + toolGuard + benignExit + transport + userAbort).toBe(summary.total);
    // 守卫 1、中止 1、子调用 1、Worker 异常 1；batch 包装被剔除，同条日志去重。
    expect(toolGuard).toBe(1);
    expect(userAbort).toBe(1);
    expect(transport).toBe(0);
    expect(other).toBe(2);
    expect(summary.total).toBe(4);
    expect(summary.duplicatedLogs).toBe(1);
  });

  it('传输标记只认句式：heredoc 的 EOF 与源码里的错误码常量不得误判', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-heredoc',
          output: { kind: 'exit', exitCode: 1, output: 'heredoc 必须以 EOF 结尾（第 12 行）' },
        },
        {
          // 命令回显里出现错误码常量，说明模型 grep 了源码后被 exit 1 打断，
          // 不是网络中断——归 transport 会把一条真问题藏进「可忽略」。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-source-echo',
          output: { kind: 'exit', exitCode: 1, output: 'grep -n "ECONNRESET" src/net.ts' },
        },
        {
          // 真正的 Go 传输错误形态，必须仍被识别。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-real-eof',
          output: {
            kind: 'exit',
            exitCode: 1,
            output: 'failed to get runs: Get "https://api.github.com/x": EOF',
          },
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.transport).toBe(1);
    expect(summary.breakdown.other).toBe(2);
  });

  it('bash 的 benignExit 标记归入「退出码语义正常」，且优先于传输标记', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-grep-no-match',
          // 真实形态：typecheck 通过但 `| head` 截断管道 / grep 无匹配 → exit 1。
          output: {
            kind: 'exit',
            exitCode: 1,
            benignExit: true,
            output:
              '=== 错误数 ===\n0\n\n<bash_metadata>\n命令退出码为 1；…未匹配…\n</bash_metadata>',
          },
        },
        {
          // 命令自身输出里带 `: EOF` 的 grep：结构字段优先，不能被错归成网络中断。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-grep-eof-literal',
          output: {
            kind: 'exit',
            exitCode: 1,
            benignExit: true,
            output: 'grep -n ": EOF" notes.md',
          },
        },
        {
          // 字符串 'true' 不认：只接受真正的布尔，避免旧数据里同名字段被误判。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-string-flag',
          output: { kind: 'exit', exitCode: 1, benignExit: 'true' },
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.benignExit).toBe(2);
    expect(summary.breakdown.transport).toBe(0);
    expect(summary.breakdown.other).toBe(1);
  });

  it('被 SIGTERM / SIGINT 打断的命令归入用户中止，SIGKILL 不得被当成可忽略', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          // 新数据：bash 工具会写入结构化 `signal` 字段。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-sigterm',
          toolName: 'bash',
          output: { kind: 'exit', exitCode: 143, signal: 'SIGTERM' },
        },
        {
          // 存量数据没有 `signal` 字段，退化为 `128 + signalNumber`。
          // close 先于 abort 结算时 kind 仍是 'exit'，不能只认 kind='aborted'。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-legacy-sigterm',
          toolName: 'bash',
          output: { kind: 'exit', exitCode: 143 },
        },
        {
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-sigint-legacy',
          toolName: 'bash',
          output: { kind: 'exit', exitCode: 130 },
        },
        {
          // SIGKILL 可能是 OOM killer 或 kill -9：属环境故障，必须留在需人工判断。
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-sigkill',
          toolName: 'bash',
          output: { kind: 'exit', exitCode: 137, signal: 'SIGKILL' },
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.userAbort).toBe(3);
    expect(summary.breakdown.other).toBe(1);
    expect(summary.total).toBe(4);
  });
});
