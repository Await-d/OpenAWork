import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodegraphIndexer } from '../../codegraph/indexer.js';
import { CODEGRAPH_STALE_FILES_MAX, openCodegraphStore } from '../../codegraph/store.js';
import type { CodegraphLspManager, LspDocumentSymbol } from '../../codegraph/contracts.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'openawork-codegraph-bounding-'));
  tempDirs.push(dir);
  return dir;
}

async function createWorkspace(fileCount: number): Promise<string> {
  const dir = await createTempDir();
  await mkdir(join(dir, 'src'), { recursive: true });
  for (let index = 0; index < fileCount; index += 1) {
    await writeFile(
      join(dir, `src/file-${index}.ts`),
      `export const value${index} = ${index};\n`,
      'utf8',
    );
  }
  return dir;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function symbol(name: string, kind: number, startLine: number): LspDocumentSymbol {
  const position = { line: startLine, character: 0 };
  return {
    name,
    kind,
    range: { start: position, end: position },
    selectionRange: { start: position, end: position },
  };
}

/** 模拟 LSP 依赖缺失：返回空数组且**不抛错**（这正是生产上的真实形态）。 */
class EmptyLspManager implements CodegraphLspManager {
  async documentSymbols(): Promise<readonly LspDocumentSymbol[]> {
    return [];
  }
}

class WorkingLspManager implements CodegraphLspManager {
  async documentSymbols(): Promise<readonly LspDocumentSymbol[]> {
    return [symbol('value', 14, 0)];
  }
}

describe('codegraph stale 样本封顶', () => {
  it('staleFiles 只回样本、staleFileCount 保留真实总数', () => {
    const store = openCodegraphStore({ databasePath: ':memory:' });
    store.initialize();
    const workspaceRoot = '/tmp/codegraph-stale-bounding';
    const total = CODEGRAPH_STALE_FILES_MAX + 7;
    const files = Array.from(
      { length: total },
      (_unused, index) => `${workspaceRoot}/f-${index}.ts`,
    );

    store.markFilesStale({ workspaceRoot, files, reason: 'test' });

    // 样本被封顶
    expect(store.getStaleFiles(workspaceRoot)).toHaveLength(CODEGRAPH_STALE_FILES_MAX);
    // 总数不受影响
    expect(store.countStaleFiles(workspaceRoot)).toBe(total);

    // 从未索引过 ⇒ status 仍是 not_indexed（没有可「陈旧」的基线），
    // 但 stale 样本与总数都必须如实反映——这正是「未索引工作区回包 200KB」的场景。
    const freshness = store.getFreshness(workspaceRoot);
    expect(freshness.status).toBe('not_indexed');
    expect(freshness.staleFiles).toHaveLength(CODEGRAPH_STALE_FILES_MAX);
    expect(freshness.staleFileCount).toBe(total);
    store.close();
  });

  it('未索引且无 stale 标记时两个字段都是 0 / 空', () => {
    const store = openCodegraphStore({ databasePath: ':memory:' });
    store.initialize();
    const freshness = store.getFreshness('/tmp/codegraph-never-indexed');

    expect(freshness.status).toBe('not_indexed');
    expect(freshness.staleFiles).toEqual([]);
    expect(freshness.staleFileCount).toBe(0);
    store.close();
  });
});

describe('codegraph 索引的降级上报', () => {
  it('文件预算被顶满时显式降级，不再静默截断', async () => {
    const workspaceRoot = await createWorkspace(5);
    const store = openCodegraphStore({ databasePath: ':memory:' });
    store.initialize();
    const indexer = new CodegraphIndexer({
      store,
      lspManager: new WorkingLspManager(),
      limits: { maxFiles: 3 },
    });

    const result = await indexer.indexWorkspace({ workspaceRoot });

    expect(result.filesScanned).toBe(3);
    expect(result.status).toBe('degraded');
    expect(result.degradedReason).toContain('file budget reached');
    store.close();
  });

  it('符号抽取全为空时判定为降级，并指向 LSP 依赖缺失', async () => {
    const workspaceRoot = await createWorkspace(3);
    const store = openCodegraphStore({ databasePath: ':memory:' });
    store.initialize();
    const indexer = new CodegraphIndexer({ store, lspManager: new EmptyLspManager() });

    const result = await indexer.indexWorkspace({ workspaceRoot });

    expect(result.filesIndexed).toBe(3);
    expect(result.symbolsIndexed).toBe(0);
    expect(result.status).toBe('degraded');
    expect(result.degradedReason).toContain('0 symbols');
    expect(result.degradedReason).toContain('LSP dependencies');
    store.close();
  });

  it('符号正常抽取时不得误报降级', async () => {
    const workspaceRoot = await createWorkspace(3);
    const store = openCodegraphStore({ databasePath: ':memory:' });
    store.initialize();
    const indexer = new CodegraphIndexer({ store, lspManager: new WorkingLspManager() });

    const result = await indexer.indexWorkspace({ workspaceRoot });

    expect(result.status).toBe('indexed');
    expect(result.degradedReason).toBeUndefined();
    expect(result.symbolsIndexed).toBeGreaterThan(0);
    store.close();
  });
});
