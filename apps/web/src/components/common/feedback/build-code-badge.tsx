import { useEffect, useState } from 'react';
import { formatServerDateTime } from '@openAwork/shared';
import { copyTextToClipboard } from '@openAwork/shared-ui';

declare const __APP_VERSION__: string;
declare const __APP_BUILD_CODE__: string;
declare const __APP_BUILD_TIME__: string;
declare const __APP_GIT_HASH__: string;
declare const __APP_GIT_BRANCH__: string;

/** 无 vite define 注入时的版本兜底（vite dev 也会注入真实版本，这里只兜真·裸环境）。 */
const FALLBACK_VERSION = 'dev';
/** 复制成功的视觉反馈时长（只换配色、不换文案，避免右下角角标宽度跳动）。 */
const COPY_FEEDBACK_MS = 1200;

type BuildIdentity = {
  readonly version: string;
  readonly buildCode: string;
  readonly buildTime: string;
  readonly gitHash: string;
  readonly gitBranch: string;
};

/**
 * 读取编译期注入的构建身份。
 *
 * `__APP_*__` 由 `scripts/build/vite-plugin-version.mjs` 的 `define` 在构建期替换成字面量；
 * 在未注入的环境（vitest / 第三方构建）里它们是未定义标识符，所以一律用 `typeof` 判定 ——
 * 直接访问会抛 ReferenceError，而这个组件挂在全局根节点上，一次抛错就是整页白屏。
 */
function readBuildIdentity(): BuildIdentity {
  return {
    version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : FALLBACK_VERSION,
    buildCode: typeof __APP_BUILD_CODE__ === 'string' ? __APP_BUILD_CODE__ : '',
    buildTime: typeof __APP_BUILD_TIME__ === 'string' ? __APP_BUILD_TIME__ : '',
    gitHash: typeof __APP_GIT_HASH__ === 'string' ? __APP_GIT_HASH__ : '',
    gitBranch: typeof __APP_GIT_BRANCH__ === 'string' ? __APP_GIT_BRANCH__ : '',
  };
}

const VISUALLY_HIDDEN = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
} as const;

/**
 * 全局右下角的构建角标：版本号 + 构建码 + GitHub 入口。
 *
 * 构建码（`b<YYMMDD>-<短哈希>[-dirty]`）是「这份产物是哪次构建」的唯一线索：
 * 同一 semver 下会存在多次构建，光看版本号无法区分它们。完整构建信息（构建时间、提交）
 * 放在 tooltip 与点击复制里——右下角这层只有 8px 边距，硬塞第二行会盖住下层浮层。
 */
export default function BuildCodeBadge() {
  const { version, buildCode, buildTime, gitHash, gitBranch } = readBuildIdentity();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const details = [
    buildTime ? `构建于 ${formatServerDateTime(buildTime, { fallback: buildTime })}` : '',
    gitHash ? `提交 ${gitBranch || 'unknown'}@${gitHash}` : '',
  ].filter((item) => item.length > 0);

  const handleCopy = () => {
    const payload = [`OpenAWork v${version}`, buildCode ? `构建码 ${buildCode}` : '', ...details]
      .filter((item) => item.length > 0)
      .join(' · ');
    // 必须走公共封装：`navigator.clipboard` 只在安全上下文（HTTPS / localhost）存在，
    // 通过 `http://<内网 IP>` 访问时它是 undefined —— 直接取 `.writeText` 会在事件处理器里
    // **同步**抛 TypeError，`.catch()` 接不住（它挂在 Promise 链上，而异常发生在属性访问阶段），
    // 结果就是点一下角标打崩整页。封装内部会回落隐藏 textarea + execCommand。
    void copyTextToClipboard(payload)
      .then(() => {
        setCopied(true);
      })
      .catch((error: unknown) => {
        // 两条路径都失败时只提示不打断；用户仍可手选文本复制。
        console.warn('[build-code-badge] 复制构建信息失败', error);
      });
  };

  // 无注入版本（裸脚本 / 第三方构建）时角标没有信息量，与改动前的 `version === 'dev'` 行为一致。
  // 放在 hooks 之后：提前 return 不能跨过 useState / useEffect，否则就是条件调用 Hook。
  if (version === FALLBACK_VERSION) return null;

  return (
    // 用 <footer aria-label> 而非 div：固定悬浮的版本角标此前不在任何 landmark 内，
    // axe 的 region 规则会报「部分内容不在 landmark 内」（样式不变）。
    // 定位与悬浮层样式在 index.css 的 `.build-code-badge`：`bottom` 需要被「存在贴底状态条」
    // 的规则（`--build-badge-bottom`，见 TerminalPanel.css）覆盖，内联值会把它压死。
    <footer aria-label="版本信息" className="build-code-badge">
      <span style={{ pointerEvents: 'none' }}>v{version}</span>
      {buildCode ? (
        <>
          <span aria-hidden="true" style={{ pointerEvents: 'none', opacity: 0.45 }}>
            ·
          </span>
          <button
            type="button"
            onClick={handleCopy}
            title={[`构建码 ${buildCode}`, ...details, '点击复制完整构建信息'].join(' · ')}
            aria-label={`构建码 ${buildCode}，点击复制完整构建信息`}
            className="build-code-badge__chip"
            data-copied={copied ? 'true' : undefined}
          >
            {buildCode}
          </button>
        </>
      ) : null}
      <span aria-live="polite" style={VISUALLY_HIDDEN}>
        {copied ? '构建信息已复制' : ''}
      </span>
      <a
        href="https://github.com/Await-d/OpenAWork"
        target="_blank"
        rel="noopener noreferrer"
        title="GitHub 仓库"
        style={{
          color: 'var(--fg-muted)',
          lineHeight: 1,
          display: 'flex',
          alignItems: 'center',
          pointerEvents: 'auto',
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="currentColor"
          role="img"
          aria-label="GitHub 仓库"
        >
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
        </svg>
      </a>
    </footer>
  );
}
