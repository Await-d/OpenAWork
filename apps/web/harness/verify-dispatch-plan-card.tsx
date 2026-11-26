/**
 * 派工计划卡视觉验收：渲染**真实组件 + 真实 CSS + 真实 token**。
 *
 * 与 demo 的区别：demo 是手写 HTML，样式只是「看起来一样」；这里用
 * `renderToStaticMarkup` 渲染 `dispatch-plan-card.tsx` 得到的真实 DOM，
 * 并引入 `index.css` 的正式 token，能抓到组件与 token 不匹配的问题。
 *
 * 断言：三种状态可渲染、文字对比度达标、无横向溢出。
 *
 * 用法：
 *   NODE_PATH=packages/browser-automation/node_modules \
 *   PLAYWRIGHT_BROWSERS_PATH=~/.local/share/OpenAWork/native-gateway/browsers \
 *   bun apps/web/harness/verify-dispatch-plan-card.tsx
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DispatchDetail, DispatchItem, DispatchStatus } from '@openAwork/shared';
import { DispatchPlanCard } from '../src/components/chat/dispatch/dispatch-plan-card.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
const SHOTS = join(HERE, 'design-proposals/shots/dispatch-plan-card');

let seq = 0;
function attempt(status: string, result: string | null) {
  seq += 1;
  return {
    id: `a-${seq}`,
    threadId: 't-1',
    number: 1,
    kind: 'initial' as const,
    status: status as DispatchItem['attempts'][number]['status'],
    question: null,
    result,
    error: status === 'failed' ? ('generation-failed' as const) : null,
    stopRequested: false,
    createdAt: Date.now(),
    finishedAt: Date.now(),
  };
}

function item(
  id: string,
  title: string,
  objective: string,
  a: ReturnType<typeof attempt>,
): DispatchItem {
  return {
    id,
    title,
    objective,
    acceptance: '覆盖关键条款',
    role: 'summarize',
    hasEarlierAttempts: false,
    attempts: [a],
  };
}

function detail(
  id: string,
  title: string,
  status: DispatchStatus,
  items: DispatchItem[],
): DispatchDetail {
  return {
    id,
    title,
    status,
    total: items.length,
    succeeded: items.filter((i) => i.attempts[0]?.status === 'succeeded').length,
    updatedAt: Date.now(),
    revision: 1,
    request: '过一下这份合同',
    excerpt: '第三条 付款周期为验收后 30 日内。',
    selection: { providerId: 'anthropic', modelId: 'claude-sonnet' },
    draftItems: [],
    items,
  };
}

const cases: { id: string; label: string; detail: DispatchDetail }[] = [
  {
    id: 'running',
    label: '进行中：一完成 / 一运行 / 一排队',
    detail: detail('d1', '季度采购合同', 'running', [
      item(
        'i1',
        '付款节点与账期',
        '提取分期比例、验收口径',
        attempt('succeeded', '分三期：签约 30%、验收后 40%、质保期满 30%。'),
      ),
      item('i2', '违约与解除条件', '违约金比例、上限与单方解除触发点', attempt('running', null)),
      item('i3', '不利条款清单', '标出单方义务与缺失保护', attempt('queued', null)),
    ]),
  },
  {
    id: 'done',
    label: '已完成：全部成功',
    detail: detail('d2', '接口文档梳理', 'succeeded', [
      item(
        'i1',
        '端点清单',
        '列出所有端点与参数',
        attempt('succeeded', '共 23 个端点，其中 4 个缺少鉴权说明。'),
      ),
      item(
        'i2',
        '错误码对照',
        '整理错误码语义',
        attempt('succeeded', '统一为 5 类，3 个与规范不一致。'),
      ),
    ]),
  },
  {
    id: 'partial',
    label: '部分完成：一成功 / 一失败',
    detail: detail('d3', '竞品定价对比', 'partial', [
      item(
        'i1',
        '公开报价',
        '抓取官网定价页',
        attempt('succeeded', '三档：基础 99 / 团队 299 / 企业面议。'),
      ),
      item('i2', '折扣策略', '推断批量折扣区间', attempt('failed', null)),
    ]),
  },
];

const tokens = readFileSync(join(ROOT, 'apps/web/src/index.css'), 'utf8');
const cardCss = readFileSync(
  join(ROOT, 'apps/web/src/components/chat/dispatch/dispatch-plan-card.css'),
  'utf8',
);

mkdirSync(SHOTS, { recursive: true });

const failures: string[] = [];
const browser = await chromium.launch({ headless: true });

try {
  for (const mode of ['dark', 'light'] as const) {
    for (const one of cases) {
      for (const [width, tag] of [
        [1440, 'wide'],
        [375, 'narrow'],
      ] as const) {
        const markup = renderToStaticMarkup(
          createElement(
            'div',
            { className: 'harness-shell' },
            createElement(DispatchPlanCard, { detail: one.detail }),
          ),
        );

        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.setContent(
          `<!doctype html><html data-theme="nebula" data-mode="${mode}"><head><style>${tokens}\n${cardCss}\n` +
            `body{margin:0;background:var(--bg-base);font-family:Inter,system-ui,sans-serif;font-size:13px;line-height:1.65}` +
            `.harness-shell{padding:24px;max-width:720px;margin:0 auto}</style></head>` +
            `<body><div id="root">${markup}</div></body></html>`,
          { waitUntil: 'load' },
        );
        await page.waitForTimeout(80);

        const name = `${one.id}-${mode}-${tag}`;
        await page.screenshot({ path: join(SHOTS, `${name}.png`) });

        const overflow = await page.evaluate(() =>
          Math.max(
            document.documentElement.scrollWidth - document.documentElement.clientWidth,
            document.body.scrollWidth - document.body.clientWidth,
          ),
        );
        if (overflow > 0) failures.push(`${name}: 横向溢出 ${overflow}px`);

        const checked = await page.evaluate(() => {
          const parse = (c: string) => {
            const m = c.match(/rgba?\(([^)]+)\)/);
            if (!m?.[1]) return null;
            const p = m[1].split(',').map((x) => parseFloat(x));
            return { r: p[0] ?? 0, g: p[1] ?? 0, b: p[2] ?? 0, a: p[3] ?? 1 };
          };
          type C = { r: number; g: number; b: number; a: number };
          const over = (fg: C, bg: C): C => ({
            r: fg.r * fg.a + bg.r * (1 - fg.a),
            g: fg.g * fg.a + bg.g * (1 - fg.a),
            b: fg.b * fg.a + bg.b * (1 - fg.a),
            a: 1,
          });
          const lum = (c: C) => {
            const f = (v: number) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            };
            return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
          };
          const bgOf = (el: Element): C => {
            let acc: C | null = null;
            let node: Element | null = el;
            while (node && node !== document.documentElement) {
              const c = parse(getComputedStyle(node).backgroundColor);
              if (c && c.a > 0) acc = acc === null ? c : over(acc, c);
              if (acc && acc.a >= 1) break;
              node = node.parentElement;
            }
            const base = parse(getComputedStyle(document.body).backgroundColor) ?? {
              r: 0,
              g: 0,
              b: 0,
              a: 1,
            };
            return acc ? over(acc, base) : base;
          };
          const out: { text: string; ratio: number; size: number }[] = [];
          for (const el of document.querySelectorAll('.dispatch-plan *')) {
            const text = (el.textContent ?? '').trim();
            if (!text || el.children.length > 0) continue;
            const cs = getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.display === 'none') continue;
            const fg = parse(cs.color);
            if (!fg) continue;
            const bg = bgOf(el);
            const eff = fg.a < 1 ? over(fg, bg) : fg;
            const l1 = lum(eff);
            const l2 = lum(bg);
            const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            out.push({
              text: text.slice(0, 20),
              ratio: Number(ratio.toFixed(2)),
              size: parseFloat(cs.fontSize),
            });
          }
          return out;
        });

        for (const entry of checked) {
          const min = entry.size >= 24 ? 3 : 4.5;
          if (entry.ratio < min) {
            failures.push(`${name}: 「${entry.text}」对比度 ${entry.ratio} < ${min}`);
          }
        }

        await page.close();
        const ok = overflow <= 0;
        console.log(`${ok ? 'PASS' : 'FAIL'} ${name}（检查 ${checked.length} 处文字）`);
      }
    }
  }
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error('\n失败项：');
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`\n全部通过：${cases.length} 状态 × 2 主题 × 2 宽度，共 ${cases.length * 4} 张截图`);
