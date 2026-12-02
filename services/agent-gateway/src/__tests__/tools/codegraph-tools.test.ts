import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tempDirs: string[] = [];

const mocks = vi.hoisted(() => ({
  sqliteAllMock: vi.fn(() => []),
  sqliteGetMock: vi.fn((query: string) => {
    if (query.includes('SELECT user_id FROM sessions')) {
      return { user_id: 'user-1' };
    }
    if (query.includes('SELECT metadata_json')) {
      return {
        metadata_json: JSON.stringify({ workingDirectory: '/tmp/openawork-codegraph-test' }),
      };
    }
    return undefined;
  }),
  sqliteRunMock: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  WORKSPACE_ACCESS_RESTRICTED: false,
  WORKSPACE_ROOT: '/tmp/openawork-codegraph-test',
  WORKSPACE_ROOTS: ['/tmp/openawork-codegraph-test'],
  sqliteAll: mocks.sqliteAllMock,
  sqliteGet: mocks.sqliteGetMock,
  sqliteRun: mocks.sqliteRunMock,
}));

async function createWorkspace(): Promise<string> {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'openawork-codegraph-tools-'));
  tempDirs.push(workspaceRoot);
  return workspaceRoot;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

/**
 * 收集对象树里所有值为 `undefined` 的路径。
 *
 * 为什么要递归：工具出口的归一化是**深度**的，只断言顶层会漏掉
 * `freshness.degradedReason` 这类嵌套字段。
 */
function collectUndefinedPaths(value: unknown, prefix = ''): string[] {
  if (value === undefined) return [prefix === '' ? '<root>' : prefix];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectUndefinedPaths(item, `${prefix}[${index}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) =>
      collectUndefinedPaths(item, prefix === '' ? key : `${prefix}.${key}`),
    );
  }
  return [];
}

describe('codegraph tool definitions and sandbox boundary', () => {
  it('exposes all model-visible codegraph tool schemas with bounded parameters', async () => {
    // Given
    const { buildGatewayToolDefinitions } = await import('../../tools/tool-definitions.js');

    // When
    const tools = buildGatewayToolDefinitions();
    const byName = new Map(tools.map((tool) => [tool.function.name, tool.function.parameters]));

    // Then
    for (const name of [
      'codegraph_status',
      'codegraph_index',
      'codegraph_search',
      'codegraph_node',
      'codegraph_callers',
      'codegraph_impact',
    ]) {
      expect(byName.has(name)).toBe(true);
      expect(byName.get(name)?.additionalProperties).toBe(false);
    }
    expect(byName.get('codegraph_search')?.properties.limit).toMatchObject({
      maximum: 100,
    });
    expect(byName.get('codegraph_node')?.properties.limit).toMatchObject({
      maximum: 2000,
    });
    expect(byName.get('codegraph_node')?.anyOf).toEqual([
      { type: 'object', required: ['symbol'] },
      { type: 'object', required: ['file'] },
    ]);
    expect(byName.get('codegraph_impact')?.properties.maxDepth).toMatchObject({
      maximum: 5,
    });
  });

  it('adds read/review access to read-only codegraph tools but not cache-writing index', async () => {
    // Given
    const { TOOLSET_TO_TOOL_NAMES } = await import('../../handoff/capability/toolset-gate.js');

    // When
    const readTools = TOOLSET_TO_TOOL_NAMES.read;
    const reviewTools = TOOLSET_TO_TOOL_NAMES.review;

    // Then
    expect(readTools).toEqual(expect.arrayContaining(['codegraph_search', 'codegraph_node']));
    expect(readTools).not.toContain('codegraph_index');
    expect(reviewTools).not.toContain('codegraph_index');
  });

  it('rejects codegraph_index paths outside the active workspace before cache access', async () => {
    // Given
    const workspaceRoot = await createWorkspace();
    const dataDir = await createWorkspace();
    vi.stubEnv('OPENAWORK_DATA_DIR', dataDir);
    mocks.sqliteGetMock.mockImplementation((query: string) => {
      if (query.includes('SELECT user_id FROM sessions')) {
        return { user_id: 'user-1' };
      }
      if (query.includes('SELECT metadata_json')) {
        return { metadata_json: JSON.stringify({ workingDirectory: workspaceRoot }) };
      }
      return undefined;
    });
    const { createDefaultSandbox } = await import('../../tools/tool-sandbox.js');
    const sandbox = createDefaultSandbox();

    // When
    const result = await sandbox.execute(
      {
        toolCallId: 'call-codegraph-index-outside',
        toolName: 'codegraph_index',
        rawInput: { path: '../outside.ts' },
      },
      new AbortController().signal,
      'session-1',
    );

    // Then
    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('active workspace');
  });

  it('returns a bounded status smoke result through the real sandbox boundary', async () => {
    // Given
    const workspaceRoot = await createWorkspace();
    mocks.sqliteGetMock.mockImplementation((query: string) => {
      if (query.includes('SELECT user_id FROM sessions')) {
        return { user_id: 'user-1' };
      }
      if (query.includes('SELECT metadata_json')) {
        return { metadata_json: JSON.stringify({ workingDirectory: workspaceRoot }) };
      }
      return undefined;
    });
    const { createDefaultSandbox } = await import('../../tools/tool-sandbox.js');
    const sandbox = createDefaultSandbox();

    // When
    const result = await sandbox.execute(
      {
        toolCallId: 'call-codegraph-status',
        toolName: 'codegraph_status',
        rawInput: {},
      },
      new AbortController().signal,
      'session-1',
    );

    // Then
    expect(result.isError).toBe(false);
    expect(result.output).toMatchObject({
      workspaceRoot,
      freshness: {
        status: 'not_indexed',
      },
    });
    expect(JSON.stringify(result.output).length).toBeLessThan(4000);

    // 回归（2026-12-01 排障）：`latestRun` 在未索引时没有值，而实现原先显式写成
    // `latestRun: undefined`。这与「键不存在」并不等价——`JSON.stringify` 会丢掉它，
    // 但 `Object.entries()` 会把它当成一项，于是 `run_code` 里
    // `JSON.stringify(v).length` 这类完全合理的遍历写法直接抛 TypeError。
    // 工具返回给模型的数据必须整棵树都没有 `undefined` 值。
    expect(collectUndefinedPaths(result.output)).toEqual([]);
  });
});
