import { createRoot } from 'react-dom/client';
import { UnifiedCodeDiff } from '@openAwork/shared-ui';
// 生产入口（main.tsx）先加载 layout-tokens 再加载 index.css；harness 必须一致，
// 否则 --spacing-* / --radius-* 全部未定义，间距类断言与视觉效果都会失真。
import '../src/styles/layout-tokens.css';
import '../src/index.css';

document.documentElement.dataset.theme = 'carbon';
document.documentElement.dataset.mode = new URLSearchParams(location.search).get('mode') ?? 'dark';

/**
 * 这四个场景分别对应一次真实缺陷，改动展示层后必须逐个回归：
 *
 * - `single`：单行替换 —— 块头**不该**出现（它只是把下面两行复述一遍）；
 * - `multi`：单行 import 拆成多行 —— 用户报的那个场景，块头 `−1 +4`，
 *   且未变化的 `import type …` 必须归为上下文而不是被误报为删除；
 * - `rewrite`：整段重写 —— 块头 `−3 +3`，块内先全删再全增；
 * - `inline`：行内词级差异 —— 分号保持中性，且该行仍保留语法着色。
 */
const SAMPLES = {
  single: {
    before: ['const a = 1;', 'const b = 2;', 'const c = 3;'].join('\n'),
    after: ['const a = 1;', 'const b = 22;', 'const c = 3;'].join('\n'),
  },
  multi: {
    before: [
      "import { describe, expect, it } from 'vitest';",
      "import { buildTroubleshootBundleMarkdown } from './devtools-troubleshoot-bundle.js';",
      "import type { TroubleshootBundleInput } from './devtools-troubleshoot-bundle.js';",
      'const tail = 1;',
    ].join('\n'),
    after: [
      "import { describe, expect, it } from 'vitest';",
      'import {',
      '  buildTroubleshootBundleMarkdown,',
      '  summarizeIssues,',
      "} from './devtools-troubleshoot-bundle.js';",
      "import type { TroubleshootBundleInput } from './devtools-troubleshoot-bundle.js';",
      'const tail = 1;',
    ].join('\n'),
  },
  rewrite: {
    // 前三行完全改写、第四行不动 —— 这样才能得到「单个块 −3 +3」。
    // （若把「只改前两行」当成三行重写，断言验的就是错前提了。）
    before: ['alphaOne', 'alphaTwo', 'alphaThree', 'shared'].join('\n'),
    after: ['betaOne', 'betaTwo', 'betaThree', 'shared'].join('\n'),
  },
  inline: {
    before: ['head', '  sum += item.price;', 'tail'].join('\n'),
    after: ['head', '  sum += item.price * (1 + rate);', 'tail'].join('\n'),
  },
} as const;

function Harness() {
  return (
    <main className="block-harness">
      <h1>变更块 / 行内差异验收</h1>

      <section data-case="single">
        <h2>单行替换 · 不应出现变更块头</h2>
        <UnifiedCodeDiff
          beforeText={SAMPLES.single.before}
          afterText={SAMPLES.single.after}
          filePath="apps/web/src/single.ts"
          chrome="minimal"
          hideHeader
          viewMode="unified"
          maxHeight={240}
        />
      </section>

      <section data-case="multi">
        <h2>单行 import 拆成多行 · 块头 −1 +4，未变的 import type 应归上下文</h2>
        <UnifiedCodeDiff
          beforeText={SAMPLES.multi.before}
          afterText={SAMPLES.multi.after}
          filePath="apps/web/src/devtools-troubleshoot-bundle.test.ts"
          chrome="minimal"
          hideHeader
          viewMode="unified"
          maxHeight={320}
        />
      </section>

      <section data-case="rewrite">
        <h2>整段重写 · 块头 −3 +3，块内先全删后全增</h2>
        <UnifiedCodeDiff
          beforeText={SAMPLES.rewrite.before}
          afterText={SAMPLES.rewrite.after}
          filePath="apps/web/src/rewrite.ts"
          chrome="minimal"
          hideHeader
          viewMode="unified"
          maxHeight={240}
        />
      </section>

      <section data-case="inline">
        <h2>行内差异 · 分号保持中性，且保留语法着色</h2>
        <UnifiedCodeDiff
          beforeText={SAMPLES.inline.before}
          afterText={SAMPLES.inline.after}
          filePath="apps/web/src/inline.ts"
          chrome="minimal"
          hideHeader
          viewMode="unified"
          maxHeight={240}
        />
      </section>

      <section data-case="inline-split">
        <h2>同上 · 双栏布局下也应保留行内差异</h2>
        <UnifiedCodeDiff
          beforeText={SAMPLES.inline.before}
          afterText={SAMPLES.inline.after}
          filePath="apps/web/src/inline.ts"
          viewMode="split"
          maxHeight={240}
        />
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('diff-block harness 缺少 root');
createRoot(root).render(<Harness />);
