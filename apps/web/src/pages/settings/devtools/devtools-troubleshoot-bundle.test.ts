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

  it('按性质拆分待排查项：工具守卫、客户端断开、网络中断与需人工判断', () => {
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
    expect(markdown).toContain('  - 客户端主动断开：1 项');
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

    const { other, toolGuard, benignExit, transport, capabilityUnavailable, userAbort } =
      summary.breakdown;
    // 求和用 `Object.values` 而不是展开字段：新增类别时不必改这一行，
    // 而「各项之和 = 合计」这条不变量对每个新类别自动成立。
    const breakdownSum = Object.values(summary.breakdown).reduce((sum, value) => sum + value, 0);
    expect(breakdownSum).toBe(summary.total);
    // 守卫 1、中止 1、子调用 1、Worker 异常 1；batch 包装被剔除，同条日志去重。
    expect(toolGuard).toBe(1);
    expect(userAbort).toBe(1);
    expect(transport).toBe(0);
    expect(other).toBe(2);
    expect(summary.total).toBe(4);
    expect(summary.duplicatedLogs).toBe(1);
  });

  it('HTTP 501 归入「能力未启用」，不再算需人工判断', () => {
    const summary = summarizeIssues({
      diagnostics: [],
      errorLogs: [
        {
          level: 'error',
          message: 'GET /ssh/files → 501',
          timestamp: 0,
          requestId: 'req-sftp-501',
          // 真实形状：`request_workflow` 的步骤数组，501 藏在 `fields.statusCode` 里。
          output: [
            {
              name: 'request.handle',
              status: 'error',
              fields: { method: 'GET', path: '/ssh/files', statusCode: 501 },
              children: [
                {
                  name: 'ssh.files.list',
                  status: 'error',
                  message: '远端服务器未启用 SFTP 子系统…',
                },
              ],
            },
          ],
        },
      ],
      workers: [],
    });

    // 关键：这类记录的 message 已经带可执行指引（启用远端 sftp 或改用远端命令），
    // 读者不需要再判断什么；留在 `other` 只会把真缺陷淹掉。
    expect(summary.breakdown.capabilityUnavailable).toBe(1);
    expect(summary.breakdown.other).toBe(0);
    expect(summary.total).toBe(1);
  });

  it('HTTP 400 / 413 / 422 归入「预期拒绝」，404 仍留在需人工判断', () => {
    const summary = summarizeIssues({
      diagnostics: [],
      errorLogs: [
        {
          level: 'error',
          message: 'GET /ssh/file → 400',
          timestamp: 0,
          requestId: 'req-ssh-directory',
          // 真实形状：`request_workflow` 的步骤数组，状态码藏在 `fields.statusCode` 里。
          output: [
            {
              name: 'request.handle',
              status: 'error',
              fields: { method: 'GET', path: '/ssh/file', statusCode: 400 },
              children: [
                {
                  name: 'ssh.file.read',
                  status: 'error',
                  message: '远端路径是目录，无法作为文件预览。',
                },
              ],
            },
          ],
        },
        {
          // 404 刻意不收：它可能是「前端调了不存在的路由」这种真接线错误。
          level: 'error',
          message: 'GET /sessions/x → 404',
          timestamp: 0,
          requestId: 'req-missing-route',
          output: [
            {
              name: 'request.handle',
              status: 'error',
              fields: { method: 'GET', path: '/sessions/x', statusCode: 404 },
            },
          ],
        },
      ],
      workers: [],
    });

    // 400 是「请求本身不合法」：客户端按提示纠正即可（这里是改为进入目录），
    // 不是服务端故障；留在 `other` 会把真缺陷淹掉。
    expect(summary.breakdown.expectedRejection).toBe(1);
    // 404 不在名单里：路由 / 资源缺失常常指向真的接线错误，必须留给人看。
    expect(summary.breakdown.other).toBe(1);
    expect(summary.total).toBe(2);
  });

  it('并发保护（SESSION_ALREADY_RUNNING）归入独立类别，不再算需人工判断', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'route:SESSION_CONFLICT',
          message: '当前会话已有请求正在运行。',
          severity: 'error',
          requestId: 'req-session-conflict',
          sessionId: 'ses-1',
          toolName: 'route:SESSION_CONFLICT',
          // 真实形状：网关返回的结构化错误码，不是文案。
          output: { message: '当前会话已有请求正在运行。', code: 'SESSION_ALREADY_RUNNING' },
        },
      ],
      errorLogs: [],
      workers: [],
    });

    // 这是预期行为而非缺陷：前端把它回流到待发队列（内容不丢，只延后发送）。
    // 留在 `other` 会让「连发两条消息」这种常态操作天天顶高「需人工判断」。
    expect(summary.breakdown.concurrencyGuard).toBe(1);
    expect(summary.breakdown.other).toBe(0);
    expect(summary.total).toBe(1);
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

  it('客户端断开的 499 workflow 记录归入客户端主动断开', () => {
    // 真实形态：`runtime/request-workflow.ts` 的 `onRequestAbort` 落
    // `flushRequestWorkflow(request, 499, 'request aborted')`，output 是
    // **workflow 步骤数组**，499 在 fields.statusCode 里。此前 `readOutputField`
    // 只读对象字段，取不到任何信号 ⇒ 全部落进「需人工判断」。
    const summary = summarizeIssues({
      diagnostics: [],
      errorLogs: [
        {
          level: 'error',
          message: 'request aborted',
          source: 'request_workflow',
          timestamp: Date.parse('2026-11-28T11:59:52.000Z'),
          requestId: '686d1776-6796-4e68-9411-d8d500eb53ce',
          output: [
            {
              name: 'request.handle',
              status: 'error',
              message: 'request aborted',
              durationMs: 855,
              fields: { method: 'GET', path: '/sessions/x/status', statusCode: 499 },
            },
          ],
        },
      ],
      workers: [],
    });

    expect(summary.breakdown.userAbort).toBe(1);
    expect(summary.breakdown.other).toBe(0);
  });

  it('单文件 edit 的两条校验失败文案归入工具守卫', () => {
    // `Edit #` 前缀只覆盖 `multi_edit` 与远程多段编辑；单文件 `edit` 走的是
    // `edit-replacers.ts` / `edit-tools.ts` 里两条**不带前缀**的文案。漏收它们
    // 会让最常见的模型参数错误落进「需人工判断」（2026-12-01 排障包里 2 项）。
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'edit',
          message:
            'Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings. STOP: Read the file immediately to see its actual current state before retrying the edit.',
          severity: 'error',
          requestId: 'call_edit_old_string_missing',
        },
        {
          filePath: 'edit',
          message:
            'newString must be different from oldString. STOP: Read the file immediately to see its actual current state before retrying the edit.',
          severity: 'error',
          requestId: 'call_edit_noop',
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.toolGuard).toBe(2);
    expect(summary.breakdown.other).toBe(0);
  });

  it('message 说 aborted 但步骤里没有 499 时仍留在需人工判断', () => {
    // 只认 message 会把「原因未知的 499」一并藏掉，两条判据必须同时成立。
    const summary = summarizeIssues({
      diagnostics: [],
      errorLogs: [
        {
          level: 'error',
          message: 'request aborted',
          source: 'request_workflow',
          timestamp: Date.parse('2026-11-28T11:59:52.000Z'),
          requestId: 'req-aborted-without-499',
          output: [{ name: 'request.handle', status: 'error', fields: { statusCode: 500 } }],
        },
      ],
      workers: [],
    });

    expect(summary.breakdown.userAbort).toBe(0);
    expect(summary.breakdown.other).toBe(1);
  });

  it('多行命令拒绝归入工具守卫拒绝（与 sudo 同口径）', () => {
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message:
            'Multi-line commands are not allowed; chain with && (bash/pwsh) or `; if ($?) { ... }`',
          severity: 'error',
          requestId: 'req-multiline',
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.toolGuard).toBe(1);
    expect(summary.breakdown.other).toBe(0);
  });

  it('run_code 转述的工具守卫拒绝归入工具守卫，不得顶高「需人工判断」', () => {
    // 2026-12-01 排障包现场：同一次 run_code 调用留下两条记录 —— 子调用
    // `call_...:code:0` 被判成 tool-guard，run_code 本身却是 `Tool error: run_code`。
    // 后者是前者经「工具 <名> 返回错误：」+ `Error: ` 两层信封转述的结果。
    const wrapped = 'Error: 工具 bash 返回错误：Command substitution `$(...)` is not allowed.';
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message: 'Command substitution `$(...)` is not allowed.',
          severity: 'error',
          requestId: 'call_guard:code:0',
          toolName: 'bash',
        },
        {
          // 新数据：网关摘要已提取 failure.message，message 直接是信封形态。
          filePath: 'run_code',
          message: wrapped,
          severity: 'error',
          requestId: 'call_guard',
          toolName: 'run_code',
        },
        {
          // 存量数据：message 仍是兜底的 `Tool error: run_code`，真错误在 failure.message。
          filePath: 'run_code',
          message: 'Tool error: run_code',
          severity: 'error',
          requestId: 'call_legacy',
          toolName: 'run_code',
          output: {
            ok: false,
            calls: [{ tool: 'bash', status: 'error', isError: true }],
            failure: { kind: 'exception', message: wrapped },
          },
        },
        {
          // 另一种信封动词：子工具**抛异常**（code.ts 的「执行失败」分支）。
          filePath: 'run_code',
          message: 'Error: 工具 write 执行失败：目标路径超出当前工作区范围：/tmp/x',
          severity: 'error',
          requestId: 'call_guard_write',
          toolName: 'run_code',
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.toolGuard).toBe(4);
    expect(summary.breakdown.other).toBe(0);
  });

  it('不含 run_code 信封的守卫文案仍留在需人工判断（不得放宽成包含匹配）', () => {
    // `grep 'Command substitution' src/x.ts` 的失败回显会包含守卫文案，但它不是
    // 守卫拒绝。只剥已知信封、不做 includes，才不会把真缺陷藏进「可忽略」。
    const summary = summarizeIssues({
      diagnostics: [
        {
          filePath: 'bash',
          message: 'Tool error: bash',
          severity: 'error',
          requestId: 'req-grep-guard-literal',
          output: {
            kind: 'exit',
            exitCode: 1,
            output: 'src/x.ts:12: throw new Error("Command substitution is not allowed")',
          },
        },
      ],
      errorLogs: [],
      workers: [],
    });

    expect(summary.breakdown.toolGuard).toBe(0);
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

describe('诊断明细的性质标注', () => {
  it('可归因的条目在明细里标出性质，`other` 不标', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        diagnostics: [
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-grep-no-match',
            // 真实形态：grep 无匹配 → exit 1，但语义上不是失败。
            output: { kind: 'exit', exitCode: 1, benignExit: true, output: '' },
          },
          {
            filePath: 'bash',
            message: 'Tool error: bash',
            severity: 'error',
            requestId: 'req-real-failure',
            output: { kind: 'exit', exitCode: 2, output: 'error TS2304' },
          },
        ],
      }),
    );

    // 概览与明细必须同口径：只数概览会让读者逐条看时把 benign exit 当成缺陷。
    expect(markdown).toContain('- 性质：退出码语义正常（未匹配 / 有差异，非失败）');
    // 只有一条有归因；`other` 那条不写「性质」行（写了只是噪音）。
    expect(markdown.match(/^- 性质：/gm)).toHaveLength(1);
  });

  it('错误日志明细同样标出性质（与概览口径一致）', () => {
    const markdown = buildTroubleshootBundleMarkdown(
      baseInput({
        errorLogs: [
          {
            level: 'error',
            message: 'request aborted',
            source: 'request_workflow',
            timestamp: Date.parse('2026-12-02T00:03:54.000Z'),
            requestId: 'wf-abort',
            output: [
              {
                name: 'request.handle',
                status: 'error',
                fields: { method: 'GET', path: '/sessions/x/status', statusCode: 499 },
              },
            ],
          },
        ],
      }),
    );

    // 概览说「客户端主动断开：1 项」，明细里必须能对上号——否则读者只能回头数。
    expect(markdown).toContain('  - 客户端主动断开：1 项');
    expect(markdown).toContain('- 性质：客户端主动断开（切会话 / 取消轮询 / 等待超时）');
  });
});
