import { getRelativePath, joinDirectoryPath } from '../../../utils/workspace-path.js';

/**
 * 新建 / 重命名时禁止使用的目录名——**只禁依赖库与 VCS 元数据**。
 *
 * 与网关 `services/agent-gateway/src/workspace/workspace-ignored-dirs.ts` 的
 * `WORKSPACE_BROWSABLE_IGNORED_DIRS` 同口径（该集合驱动文件树 / 按名查找 / 全文
 * 搜索 / `@` 提及的遍历剪枝）。两边各自维护是因为前端不能 import 网关内部模块，
 * **改一处必须同步改另一处**。
 *
 * 构建产物（`dist` / `build` / `out`）、工具状态（`.husky` / `.codegraph`）与 IDE
 * 配置（`.vscode` / `.idea`）不再列入：它们里面也可能有用户想建 / 想看的文件。
 */
const HIDDEN_FILE_TREE_ENTRY_NAMES = new Set([
  // 依赖库 / 包管理器存储
  'node_modules',
  '.pnpm-store',
  '.yarn',
  // Python 虚拟环境与字节码缓存
  '.venv',
  'venv',
  '__pycache__',
  // VCS 元数据 / OS 垃圾
  '.git',
  '.hg',
  '.svn',
  '.DS_Store',
]);

export function joinFileTreePath(directoryPath: string, entryName: string): string {
  return joinDirectoryPath(directoryPath, entryName);
}

export function isValidFileTreeEntryName(entryName: string): boolean {
  return (
    entryName.length > 0 &&
    !/[\\/]/.test(entryName) &&
    entryName !== '.' &&
    entryName !== '..' &&
    !HIDDEN_FILE_TREE_ENTRY_NAMES.has(entryName)
  );
}

export async function getResponseErrorMessage(
  response: Response,
  fallbackMessage: string,
): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.length > 0) {
      return data.error;
    }
  } catch (error) {
    console.warn('读取接口错误信息失败', error);
    return fallbackMessage;
  }

  return fallbackMessage;
}

export function getFileTreeRelativePath(
  rootPath: string | null,
  targetPath: string,
): string | null {
  if (!rootPath) {
    return null;
  }
  return getRelativePath(targetPath, rootPath);
}

function copyWithHiddenTextArea(text: string): void {
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('当前环境不支持复制操作。');
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  try {
    const copied = document.execCommand('copy');
    if (!copied) {
      throw new Error('浏览器未允许当前复制操作。');
    }
  } finally {
    document.body.removeChild(textarea);
  }
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (
    typeof navigator !== 'undefined' &&
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      // Async Clipboard API 存在 ≠ 可用：文档失焦、用户拒绝过剪贴板权限、
      // 站点被 Permissions-Policy 限制都会让它 reject。旧实现在这里直接
      // 把异常抛给调用方，而调用方普遍 `.catch(() => undefined)`，结果就是
      // 「点了复制什么都没有」——既没写入也没提示。回落 execCommand 后
      // 多数场景仍能写入；真失败时调用方会拿到异常并展示失败态。
      console.warn('[clipboard] navigator.clipboard 写入失败，回退 execCommand', error);
    }
  }

  copyWithHiddenTextArea(text);
}
