import {
  useState as useLocalState,
  useEffect as useLocalEffect,
  useRef as useLocalRef,
} from 'react';
import { createWorkspaceClient } from '@openAwork/web-client';

/**
 * 文件树相关实现已迁出本文件：
 * - 渲染 → `file-tree/FileTreeView.tsx`（+ `FileTreeRow.tsx` 行渲染）
 * - 右键目标类型 → `file-tree/file-tree-types.ts`
 * - 父目录解析 → `file-tree/file-tree-path.ts`
 *
 * 这里保留 re-export，是因为既有调用方（`WorkspaceFileTreePanel`、
 * `TeamSidebarWithFileTree`）从 `SidebarHelpers` 导入这两个符号；把导入路径一次性
 * 改掉会牵动十几个测试的 mock，收益不足。**新代码请直接从 `file-tree/` 导入。**
 */
export type { FileTreeContextTarget } from '../file-tree/file-tree-types.js';
export { FileTreeView } from '../file-tree/FileTreeView.js';

export function WorkspaceGitBadge({
  workspacePath,
  gatewayUrl,
  accessToken,
}: {
  workspacePath: string;
  gatewayUrl: string;
  accessToken: string;
}) {
  const [changes, setChanges] = useLocalState<number | null>(null);
  const [error, setError] = useLocalState<string | null>(null);
  const [retryTick, setRetryTick] = useLocalState(0);
  const latestResultRef = useLocalRef<{ changes: number | null; error: string | null }>({
    changes: null,
    error: null,
  });

  useLocalEffect(() => {
    latestResultRef.current = { changes, error };
  }, [changes, error]);

  useLocalEffect(() => {
    let cancelled = false;
    void createWorkspaceClient(gatewayUrl)
      .reviewStatusResult(accessToken, workspacePath)
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (!result.ok) {
          setError(result.errorMessage ?? '无法读取改动状态');
          return;
        }
        setChanges(result.changes.length);
        setError(null);
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : '无法读取改动状态');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath, gatewayUrl, accessToken, retryTick]);

  useLocalEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleOnline = () => {
      if (latestResultRef.current.error) {
        setRetryTick((value) => value + 1);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  if (error) {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          fontSize: 9,
          fontWeight: 700,
          background: 'color-mix(in oklab, var(--danger) 8%, transparent)',
          color: 'var(--danger)',
          border: '1px solid color-mix(in oklab, var(--danger) 24%, var(--border-default) 76%)',
          borderRadius: 4,
          padding: '1px 5px 1px 4px',
          flexShrink: 0,
        }}
        title={changes !== null ? `${error} · ${changes} 处未提交改动` : error}
      >
        {changes !== null && changes > 0 ? `! ${changes}` : '!'}
      </span>
    );
  }

  if (changes === null || changes === 0) return null;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        fontSize: 9,
        fontWeight: 700,
        background: 'var(--accent-muted)',
        color: 'var(--accent)',
        border: '1px solid var(--border-default)',
        borderRadius: 4,
        padding: '1px 5px 1px 4px',
        flexShrink: 0,
      }}
      title={`${changes} 处未提交改动`}
    >
      <svg
        width="8"
        height="8"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3v3m0 12v3M3 12h3m12 0h3" />
      </svg>
      {changes}
    </span>
  );
}
