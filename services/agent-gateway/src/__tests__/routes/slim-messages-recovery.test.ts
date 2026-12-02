/**
 * Regression tests for `slimMessagesForRecovery` batch/bash structure
 * preservation.
 *
 * Background: the recovery endpoint slims tool outputs to keep the payload
 * small. The generic object slimmer used to collapse any object whose
 * serialized form exceeded `SLIM_OUTPUT_TOTAL_MAX` (4000 chars) into a
 * truncated JSON *string*. For `batch` outputs (`{ results: [...] }`) this
 * destroyed the structure the frontend `BatchToolCallCard` relies on,
 * leaving every sub-row spinning forever after a refresh. Bash outputs
 * (`{ command, exitCode, stdout, stderr, diffs }`) lost their terminal
 * panes for the same reason.
 *
 * The fix keeps batch + bash shaped objects as objects (their long leaf
 * strings / diffs are still truncated), so the cards recover per-sub status
 * and the terminal view after a refresh.
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  OUTPUT_HARD_CAP_BYTES,
  slimMessagesForRecovery,
} from '../../routes/session-route-helpers.js';

function toolResultMessage(output: unknown): Message {
  return {
    id: 'tool-msg-1',
    role: 'tool',
    createdAt: 1,
    content: [
      {
        type: 'tool_result',
        toolCallId: 'call-1',
        toolName: 'batch',
        output,
        isError: false,
      },
    ],
  } as Message;
}

function bigBashSubOutput(label: string) {
  return {
    command: `pnpm ${label}`,
    cwd: '/repo',
    exitCode: 0,
    stdout: 'x'.repeat(2000),
    stderr: '',
    diffs: [
      {
        file: 'package.json',
        before: 'a'.repeat(5000),
        after: 'b'.repeat(5000),
        additions: 0,
        deletions: 0,
        status: 'modified',
      },
    ],
  };
}

describe('slimMessagesForRecovery — batch output structure', () => {
  it('keeps the { results: [...] } object shape even when oversized', () => {
    // Three bash sub-results, each large enough that the whole batch output
    // serialized far exceeds the 4000-char total cap.
    const output = {
      results: [
        { tool: 'bash', isError: false, output: bigBashSubOutput('a') },
        { tool: 'bash', isError: false, output: bigBashSubOutput('b') },
        { tool: 'bash', isError: true, output: bigBashSubOutput('c') },
      ],
    };

    const [msg] = slimMessagesForRecovery([toolResultMessage(output)]);
    const result = msg!.content[0] as { output: unknown };
    const slimmed = result.output as Record<string, unknown>;

    // The fix: output stays an object (not a truncated JSON string).
    expect(typeof slimmed).toBe('object');
    expect(Array.isArray(slimmed)).toBe(false);
    expect(Array.isArray(slimmed.results)).toBe(true);

    const results = slimmed.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(3);
    // Per-sub status fields survive so the card recovers completed/failed.
    expect(results[0]!.tool).toBe('bash');
    expect(results[0]!.isError).toBe(false);
    expect(results[2]!.isError).toBe(true);
  });

  it('truncates long leaf strings inside batch sub-results but keeps structure', () => {
    // stdout 必须超过单字段预算（SLIM_STRING_MAX = 8000）才会被截断；
    // 旧 fixture 用 2000 字符，在 800 上限时代确实会截断，上限放宽到 8000 后
    // 它已属于「正常长度」，测不到截断行为。
    const output = {
      results: [
        {
          tool: 'bash',
          isError: false,
          output: { ...bigBashSubOutput('a'), stdout: 'x'.repeat(20_000) },
        },
      ],
    };

    const [msg] = slimMessagesForRecovery([toolResultMessage(output)]);
    const slimmed = (msg!.content[0] as { output: Record<string, unknown> }).output;
    const sub = (slimmed.results as Array<Record<string, unknown>>)[0]!;
    const subOutput = sub.output as Record<string, unknown>;

    // Bash sub-output keeps its structured fields.
    expect(subOutput.command).toBe('pnpm a');
    expect(subOutput.exitCode).toBe(0);
    // Long stdout is truncated (>SLIM_STRING_MAX → truncation marker appended).
    expect(typeof subOutput.stdout).toBe('string');
    expect(subOutput.stdout as string).toContain('truncated');
    // Diffs are capped/truncated but remain an array.
    expect(Array.isArray(subOutput.diffs)).toBe(true);
  });

  it('keeps a standalone bash output object shaped (not collapsed to string)', () => {
    const msg: Message = {
      id: 'tool-msg-2',
      role: 'tool',
      createdAt: 1,
      content: [
        {
          type: 'tool_result',
          toolCallId: 'call-2',
          toolName: 'bash',
          output: bigBashSubOutput('standalone'),
          isError: false,
        },
      ],
    } as Message;

    const [slimMsg] = slimMessagesForRecovery([msg]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output as Record<string, unknown>;
    expect(typeof slimmed).toBe('object');
    expect(slimmed.command).toBe('pnpm standalone');
    expect(slimmed.exitCode).toBe(0);
  });

  it('still collapses an oversized generic (non-batch, non-bash) object to a string', () => {
    // A generic blob with no results/command/exitCode/stdout/stderr markers
    // should still hit the size guard and become a truncated string.
    const generic: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) {
      generic[`field_${i}`] = 'y'.repeat(50);
    }
    const msg: Message = {
      id: 'tool-msg-3',
      role: 'tool',
      createdAt: 1,
      content: [
        {
          type: 'tool_result',
          toolCallId: 'call-3',
          toolName: 'some_tool',
          output: generic,
          isError: false,
        },
      ],
    } as Message;

    const [slimMsg] = slimMessagesForRecovery([msg]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output;
    expect(typeof slimmed).toBe('string');
    expect(slimmed as string).toContain('truncated');
  });
});

describe('slimMessagesForRecovery — 64KB 字节硬上限', () => {
  it('把超限的 bash 输出压到上限内，同时保住对象结构与退出码', () => {
    // 单个 leaf 逐字段截断后仍可能累加超限：stdout/stderr/diffs 各自独立受
    // `SLIM_STRING_MAX` 约束，但叶子一多总量就无界。这里 20 个子字段各 2000 字符。
    const bash: Record<string, unknown> = {
      command: 'pnpm build',
      cwd: '/repo',
      exitCode: 0,
      stdout: 'x'.repeat(20_000),
      stderr: 'y'.repeat(20_000),
    };
    for (let i = 0; i < 20; i += 1) {
      bash[`extra_${i}`] = 'z'.repeat(2000);
    }
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(bash)]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output as Record<string, unknown>;

    expect(typeof slimmed).toBe('object');
    expect(slimmed.exitCode).toBe(0);
    expect(slimmed.command).toBe('pnpm build');
    const serialized = JSON.stringify(slimmed);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(OUTPUT_HARD_CAP_BYTES);
  });

  it('batch 子结果再多也不会突破字节上限，且 results 结构仍在', () => {
    const results = Array.from({ length: 40 }, (_, index) => ({
      tool: `bash_${index}`,
      status: 'completed',
      isError: false,
      output: { command: `pnpm ${index}`, exitCode: 0, stdout: 'a'.repeat(5000) },
    }));
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage({ results })]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output as Record<string, unknown>;

    expect(Array.isArray(slimmed.results)).toBe(true);
    expect((slimmed.results as unknown[]).length).toBe(40);
    expect(Buffer.byteLength(JSON.stringify(slimmed), 'utf8')).toBeLessThanOrEqual(
      OUTPUT_HARD_CAP_BYTES,
    );
  });

  it('未超限的输出保持原样，不引入任何截断标记', () => {
    const small = { command: 'ls', exitCode: 0, stdout: 'file.txt', stderr: '' };
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(small)]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output as Record<string, unknown>;
    expect(slimmed).toEqual(small);
  });
});

describe('slimMessagesForRecovery — slim 开关', () => {
  it('默认瘦身（不再依赖 messageLimit）', () => {
    const long = { command: 'cat', exitCode: 0, stdout: 'a'.repeat(50_000), stderr: '' };
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(long)]);
    const slimmed = (slimMsg!.content[0] as { output: unknown }).output as Record<string, unknown>;
    expect((slimmed.stdout as string).length).toBeLessThan(50_000);
    expect(slimmed.stdout as string).toContain('truncated');
  });

  it('显式 slim:false 时原样返回（供要把历史写回存储的调用方）', () => {
    const long = { command: 'cat', exitCode: 0, stdout: 'a'.repeat(50_000), stderr: '' };
    const [kept] = slimMessagesForRecovery([toolResultMessage(long)], false);
    const output = (kept!.content[0] as { output: Record<string, unknown> }).output;
    expect(output.stdout).toBe('a'.repeat(50_000));
    expect(output.stdout as string).not.toContain('truncated');
  });
});

/**
 * 整文件快照（`write` / `edit` / `multi_edit`）的结构保留。
 *
 * 这类输出的顶层同时带 `before` / `after` 两份源码快照，前端 `UnifiedCodeDiff`
 * 靠它们画 diff。修复前它会走「整体上限」分支：序列化一旦超过 4000 字符就被
 * 折叠成**截断的 JSON 字符串**，前端既认不出形状也画不出 diff，用户只看到
 * 「内容已截断 · 省略 N 字符」加一坨原始 JSON。
 */
describe('slimMessagesForRecovery — 整文件快照结构保留', () => {
  const fileSnapshot = (size: number) => ({
    before: 'a'.repeat(size),
    after: 'b'.repeat(size),
    created: false,
    filediff: {
      file: '/tmp/x.js',
      before: 'a'.repeat(size),
      after: 'b'.repeat(size),
      additions: 3,
      deletions: 4,
    },
    success: true,
    path: '/tmp/x.js',
    bytes: size,
  });

  it('超过整体上限时仍保留对象结构，而不是折叠成截断字符串', () => {
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(fileSnapshot(2539))]);
    const output = (slimMsg!.content[0] as { output: unknown }).output;
    expect(typeof output).toBe('object');
    expect(output).not.toBeNull();
    const snapshot = output as Record<string, unknown>;
    // 两份快照必须都还在，且仍是字符串（前端据此判定能否画 diff）。
    expect(typeof snapshot['before']).toBe('string');
    expect(typeof snapshot['after']).toBe('string');
  });

  it('阈值内的快照原样保留，不引入截断标记', () => {
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(fileSnapshot(2539))]);
    const snapshot = (slimMsg!.content[0] as { output: Record<string, unknown> }).output;
    expect(snapshot['before']).toBe('a'.repeat(2539));
    expect(snapshot['after']).toBe('b'.repeat(2539));
    expect(snapshot['before'] as string).not.toContain('truncated');
  });

  it('超大快照保留结构并按字节预算裁剪，总量仍受 64KB 上限约束', () => {
    const [slimMsg] = slimMessagesForRecovery([toolResultMessage(fileSnapshot(200_000))]);
    const output = (slimMsg!.content[0] as { output: unknown }).output;
    expect(typeof output).toBe('object');
    const bytes = Buffer.byteLength(JSON.stringify(output), 'utf8');
    expect(bytes).toBeLessThanOrEqual(OUTPUT_HARD_CAP_BYTES);
    const snapshot = output as Record<string, unknown>;
    expect(snapshot['before'] as string).toContain('truncated');
  });
});

/**
 * `modified_files_summary` 的 `files[].before` / `after` 是**整文件全文**：
 * 实测单条 15.31 MiB / 401 个文件（库里该类 part 合计 232 MiB）。
 *
 * 而 `slimContentItem` 原先只处理 `tool_result` / `tool_call`，其余类型原样返回——
 * 于是这 15 MB **完全不经过瘦身**直接进客户端，解析成对象约 22 MiB、再序列化成
 * `content` 字符串（含中文 → UTF-16 每字符 2 字节）约 25 MiB。切几个活跃会话就能
 * 把标签页压到 1.5 GB（现场反馈）。
 *
 * 所有消费方都只读元数据：卡片渲染 `file` / `status` / `additions` / `deletions`
 * （且最多 6 条），`affected-changes` 按 `file` / `clientRequestId` 反查请求键，
 * 模型侧只读 `title` + `summary`。完整内容走
 * `GET /sessions/:id/file-changes?includeText=true`。
 */
function modifiedFilesSummaryMessage(fileCount: number, bodyLength: number): Message {
  return {
    id: 'summary-msg-1',
    role: 'assistant',
    createdAt: 1,
    content: [
      {
        type: 'modified_files_summary',
        title: `本轮修改了 ${fileCount} 个文件`,
        summary: 'a.ts · +1 / -1',
        files: Array.from({ length: fileCount }, (_, index) => ({
          file: `/repo/f${index}.ts`,
          before: 'a'.repeat(bodyLength),
          after: 'b'.repeat(bodyLength),
          additions: 1,
          deletions: 1,
          status: 'modified' as const,
          clientRequestId: `req-${index}`,
        })),
      },
    ],
  } as Message;
}

describe('slimMessagesForRecovery — modified_files_summary 剥离全文', () => {
  it('把 files[].before / after 置空，且保留全部清单元数据', () => {
    const [slimMsg] = slimMessagesForRecovery([modifiedFilesSummaryMessage(401, 20_000)]);
    const summary = slimMsg!.content[0] as {
      type: string;
      title: string;
      summary: string;
      files: Array<{
        file: string;
        before: string;
        after: string;
        additions: number;
        deletions: number;
        status?: string;
        clientRequestId?: string;
      }>;
    };

    // 清单条数不变：卡片要显示「另外还有 N 个文件变更未展开」。
    expect(summary.files).toHaveLength(401);
    expect(summary.title).toBe('本轮修改了 401 个文件');
    expect(summary.summary).toBe('a.ts · +1 / -1');

    // 元数据逐项保留。
    expect(summary.files[0]!.file).toBe('/repo/f0.ts');
    expect(summary.files[0]!.additions).toBe(1);
    expect(summary.files[0]!.deletions).toBe(1);
    expect(summary.files[0]!.status).toBe('modified');
    expect(summary.files[0]!.clientRequestId).toBe('req-0');
    expect(summary.files[400]!.file).toBe('/repo/f400.ts');

    // 全文被剥离。
    expect(summary.files.every((file) => file.before === '' && file.after === '')).toBe(true);
  });

  it('体积从数十 MB 压到几十 KB 量级', () => {
    const original = modifiedFilesSummaryMessage(401, 20_000);
    const [slimMsg] = slimMessagesForRecovery([original]);

    const beforeBytes = Buffer.byteLength(JSON.stringify(original.content), 'utf8');
    const afterBytes = Buffer.byteLength(JSON.stringify(slimMsg!.content), 'utf8');

    // 原始 ≈ 401 × 40000 字符 ≈ 15 MB；剥离后只剩路径与计数。
    expect(beforeBytes).toBeGreaterThan(15 * 1024 * 1024);
    expect(afterBytes).toBeLessThan(100 * 1024);
    expect(beforeBytes / afterBytes).toBeGreaterThan(100);
  });

  it('不污染原对象（库里同一批 files 可能被其它路径共享）', () => {
    const original = modifiedFilesSummaryMessage(2, 100);
    const files = (original.content[0] as { files: Array<{ before: string }> }).files;

    slimMessagesForRecovery([original]);

    expect(files[0]!.before).toBe('a'.repeat(100));
    expect(files[1]!.before).toBe('a'.repeat(100));
  });

  it('没有 files 的畸形 summary 不会抛错', () => {
    const malformed = {
      id: 'summary-bad',
      role: 'assistant',
      createdAt: 1,
      content: [{ type: 'modified_files_summary', title: 'x', summary: 'y', files: [] }],
    } as unknown as Message;

    expect(() => slimMessagesForRecovery([malformed])).not.toThrow();
  });
});
