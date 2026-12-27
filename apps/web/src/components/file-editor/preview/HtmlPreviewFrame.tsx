import { useEffect, useMemo, useState } from 'react';
import { createWorkspaceClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useWorkspaceReadIdentity } from '../../../stores/ui/uiState.js';
import {
  buildPreviewDocument,
  getPreviewSandbox,
  getPreviewTitle,
} from '../../../utils/file/file-preview.js';
import { inlinePreviewResources } from '../../../utils/file/preview-asset-inliner.js';
import {
  buildPreviewReadAttempts,
  runWithReadIdentityFallback,
} from '../../../utils/file/preview-read-identity.js';

export interface HtmlPreviewFrameProps {
  /** 预览文件自身的绝对路径，相对引用以它的目录为基准解析。 */
  readonly path: string;
  /** 文件当前内容（编辑器里可能尚未保存）。 */
  readonly content: string;
  /** 会话绑定的工作区根；用于网关侧的跨工作区读取校验。 */
  readonly workspaceRoot?: string | null;
  readonly testId?: string;
  /**
   * 占位高度。iframe 首次加载发生在资源内联完成之后，占位与 iframe 同高可以
   * 避免预览面板在加载瞬间跳一下。
   */
  readonly minHeight?: number;
  /** 磁盘版本令牌：变化时重新内联引用的脚本 / 样式 / 图片。 */
  readonly refreshToken?: number;
}

/**
 * HTML 预览框：在沙箱 iframe 中按真实行为运行页面。
 *
 * 相比「直接把内容塞进 `srcDoc`」，这里多做了一步：把同工作区的相对引用
 * （`<script src="./app.js">`、`<link rel="stylesheet" href="./a.css">`、
 * `<img src="./logo.png">`）通过网关读成字节后内联进文档。原因见
 * `utils/file/preview-asset-inliner.ts` 的模块注释——`srcDoc` 的文档基址是
 * `about:srcdoc`，相对路径一律解析不到真实文件。
 *
 * 脚本在 `allow-scripts` + **不带** `allow-same-origin` 的沙箱里运行，因此
 * 读不到宿主 token / localStorage，也操作不了 `top`。这条隔离是放开脚本执行
 * 的前提，不要为了「让某某 API 能用」去补 `allow-same-origin`。
 *
 * 内联失败（文件不存在、超出大小上限、SSH 身份不可用……）一律降级为原始内容，
 * 预览不会因为一个缺失的 favicon 变成白屏。
 */
export function HtmlPreviewFrame({
  path,
  content,
  workspaceRoot = null,
  testId = 'file-editor-preview-frame',
  minHeight = 320,
  refreshToken = 0,
}: HtmlPreviewFrameProps) {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const identity = useWorkspaceReadIdentity();
  const client = useMemo(() => createWorkspaceClient(gatewayUrl), [gatewayUrl]);

  // `null` 表示「资源内联还没跑完」。此阶段不渲染 iframe：先跑一遍脚本、
  // 内联完成后再换 `srcDoc` 会让脚本执行两次（定时器 / 请求都会翻倍）。
  const [documentHtml, setDocumentHtml] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const buildPlain = (): string => buildPreviewDocument('html', content, { allowScripts: true });

    const build = async (): Promise<string> => {
      // 未登录 / 网关地址缺失时没有可用的读取通道，直接按纯内容预览。
      if (!token) {
        return buildPlain();
      }
      const attempts = buildPreviewReadAttempts(workspaceRoot, identity, {
        allowOutsideWorkspace: true,
      });
      const inlined = await inlinePreviewResources(content, {
        documentPath: path,
        workspaceRoot,
        readAsset: async (absolutePath) => {
          const data = await runWithReadIdentityFallback(attempts, (options) =>
            client.readFileBinary(token, absolutePath, { ...options, fresh: true }),
          );
          return { buffer: data.buffer, contentType: data.contentType };
        },
      });
      return buildPreviewDocument('html', inlined.html, { allowScripts: true });
    };

    void build()
      .then((next) => {
        if (!cancelled) setDocumentHtml(next);
      })
      .catch(() => {
        // 内联是增强项，任何失败都退回原始内容。
        if (!cancelled) setDocumentHtml(buildPlain());
      });

    return () => {
      cancelled = true;
    };
  }, [client, content, identity, path, refreshToken, token, workspaceRoot]);

  const frameStyle = useMemo(
    () => ({
      flex: 1,
      minHeight,
      width: '100%',
      border: '1px solid var(--border-subtle)',
      borderRadius: 14,
      // 沙箱 srcdoc 不继承宿主 CSS 变量：iframe 元素本身也用字面浅色纸底，
      // 避免暗色主题下「近黑底 + 初始黑字」。
      background: '#ffffff',
      display: 'block',
      boxShadow: '0 18px 36px var(--bg-base)',
    }),
    [minHeight],
  );

  if (documentHtml === null) {
    return <div aria-hidden="true" style={frameStyle} />;
  }

  return (
    <iframe
      data-testid={testId}
      title={getPreviewTitle('html')}
      sandbox={getPreviewSandbox('html')}
      referrerPolicy="no-referrer"
      loading="lazy"
      srcDoc={documentHtml}
      style={frameStyle}
    />
  );
}
