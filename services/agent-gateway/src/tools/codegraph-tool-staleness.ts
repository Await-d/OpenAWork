import { resolve } from 'node:path';
import { CODEGRAPH_STALE_FILES_MAX, openCodegraphStore } from '../codegraph/store.js';
import { resolveGatewayCodegraphDatabasePath } from '../infra/storage-paths.js';
import { getSessionWorkingDirectory } from '../workspace/workspace-safety.js';
import { isPathWithinRoot } from '../workspace/workspace-paths.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/** 一次编辑最多往库里写多少条 stale 标记（写入侧预算，与读取侧展示预算无关）。 */
const STALE_MARKER_WRITE_LIMIT = 50;

export type CodegraphStaleSnapshot = {
  /** 样本，最多 `CODEGRAPH_STALE_FILES_MAX` 条。 */
  readonly files: readonly string[];
  /** 真实总数（可能远大于 `files.length`）。 */
  readonly totalCount: number;
};

export async function readCodegraphStaleSnapshot(
  workspaceRoot: string,
): Promise<CodegraphStaleSnapshot> {
  let store;
  try {
    store = openCodegraphStore({ databasePath: resolveGatewayCodegraphDatabasePath() });
    store.initialize();
    const root = resolve(workspaceRoot);
    return {
      files: store.getStaleFiles(root, CODEGRAPH_STALE_FILES_MAX),
      totalCount: store.countStaleFiles(root),
    };
  } catch (error) {
    if (error instanceof Error) {
      return { files: [], totalCount: 0 };
    }
    throw error;
  } finally {
    store?.close();
  }
}

export async function markCodegraphFilesStaleBestEffort(input: {
  readonly sessionId: string;
  readonly files: readonly string[];
  readonly reason: string;
}): Promise<void> {
  const activeRoot = getSessionWorkingDirectory(input.sessionId);
  if (!activeRoot || input.files.length === 0) {
    return;
  }

  const workspaceRoot = resolve(activeRoot);
  const scopedFiles = input.files
    .map((file) => resolve(file))
    .filter((file) => isPathWithinRoot(file, workspaceRoot))
    .slice(0, STALE_MARKER_WRITE_LIMIT);
  if (scopedFiles.length === 0) {
    return;
  }

  let store;
  try {
    store = openCodegraphStore({ databasePath: resolveGatewayCodegraphDatabasePath() });
    store.initialize();
    store.markFilesStale({
      workspaceRoot,
      files: scopedFiles,
      reason: input.reason,
    });
  } catch (error) {
    if (error instanceof Error) {
      logGatewayWarn(`[codegraph] stale marker best-effort failed: ${error.message}`);
      return;
    }
    throw error;
  } finally {
    store?.close();
  }
}
