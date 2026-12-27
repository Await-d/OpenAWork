/**
 * 注入脚本的覆盖面守卫。
 *
 * 这个脚本跑在**被观测页面的 window 里**，node 环境无法执行它，所以行为级验证
 * 只能靠真实浏览器（见 `harness/`）。但有一类缺陷可以在这里挡住：
 *
 * **漏接一个 API 是静默的。** 少接 `console.table` 的表现不是报错，而是「这条
 * 日志就是不出现」——用户会以为是工具坏了，而排查方向会完全错（去查通道、查引擎、
 * 查浏览器安装）。这类「静默缺失」用清单式断言钉住，比任何注释都可靠。
 *
 * 同理，脚本里混入 ES6+ 语法也是静默的：语法错误会让**整个 IIFE 都不执行**，
 * 连 console 代理一起失效，页面上什么都不显示。
 */

import { describe, expect, it } from 'vitest';

import { buildConsoleProxyScript, injectConsoleProxy } from './console-proxy.js';

/** 基础五档走 level 循环替换，其余每个都要显式赋值。 */
const LOOP_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/** 除基础五档外、必须显式接管的 console 方法。 */
const EXPLICIT_CONSOLE_METHODS = [
  'table',
  'trace',
  'dir',
  'group',
  'groupCollapsed',
  'groupEnd',
  'assert',
  'count',
  'countReset',
  'time',
  'timeEnd',
  'timeLog',
] as const;

const script = buildConsoleProxyScript();

describe('buildConsoleProxyScript', () => {
  it('是纯函数：两次调用结果完全一致', () => {
    expect(buildConsoleProxyScript()).toBe(script);
  });

  it('生成的脚本是合法 JS（语法错误会让整个 IIFE 静默失效）', () => {
    // `new Function` 只解析函数体、不执行，足以捕获括号不匹配这类真语法错误。
    expect(() => new Function(script)).not.toThrow();
  });

  it('保持 ES5 写法（注入到老页面时，一个语法错误就全盘失效）', () => {
    // 这不是洁癖：脚本整体是 ES5（`var` + `function`），一旦混入 ES6+ 语法，
    // 不支持它的页面会在解析阶段整段丢弃 —— console 代理、网络钩子全部不装，
    // 而且没有任何报错可见。注释里的 `...` 用反引号包裹，不会被下面的正则误伤。
    expect(script).not.toMatch(/=>/);
    expect(script).not.toMatch(/\b(const|let)\s/);
    expect(script).not.toMatch(/\.\.\.[A-Za-z_$]/);
    expect(script).not.toContain('`');
  });

  it('备份了全部 console 方法（改坏时能保留原始输出）', () => {
    for (const method of [...LOOP_LEVELS, ...EXPLICIT_CONSOLE_METHODS]) {
      expect(script).toContain(`${method}: console.${method}`);
    }
  });

  it('基础五档通过 level 循环替换', () => {
    expect(script).toContain(`['${LOOP_LEVELS.join("','")}'].forEach`);
    expect(script).toContain('console[level] = function');
  });

  it('其余 console 方法逐个显式接管', () => {
    for (const method of EXPLICIT_CONSOLE_METHODS) {
      expect(script).toContain(`console.${method} = function`);
    }
  });

  it('保留防重入 marker（重复注入时直接退出）', () => {
    expect(script).toContain('__OAW_PROXY_INSTALLED__');
  });

  it('网络来源覆盖 fetch / xhr / websocket / eventsource / beacon', () => {
    for (const source of ['fetch', 'xhr', 'websocket', 'eventsource', 'beacon']) {
      expect(script).toContain(`source: '${source}'`);
    }
  });

  it('劫持 WebSocket 并保留 instanceof 语义', () => {
    expect(script).toContain('window.WebSocket = WrappedWS');
    // 原型共享：页面里 `x instanceof WebSocket` 的分支不能走错
    expect(script).toContain('WrappedWS.prototype = OrigWS.prototype');
    for (const constant of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
      expect(script).toContain(`'${constant}'`);
    }
  });

  it('劫持 EventSource 并保留 instanceof 语义', () => {
    expect(script).toContain('window.EventSource = WrappedES');
    expect(script).toContain('WrappedES.prototype = OrigES.prototype');
  });

  it('劫持 navigator.sendBeacon', () => {
    expect(script).toContain('navigator.sendBeacon = newSendBeacon');
  });

  it('同步 pushState / replaceState / popstate 与 hashchange 导航', () => {
    expect(script).toContain("['pushState', 'replaceState'].forEach");
    expect(script).toContain("window.addEventListener('popstate'");
    expect(script).toContain("window.addEventListener('hashchange'");
    expect(script).toContain('notify(method)');
  });

  it('把 target=_blank 和 window.open 转发为宿主新标签请求', () => {
    expect(script).toContain("anchor.target !== '_blank'");
    expect(script).toContain("type: 'oaw-open-tab'");
    expect(script).toContain('window.open = function(url)');
  });

  /**
   * 这条断言守的是一个**刻意的设计取舍**，不是实现细节。
   *
   * WebSocket / EventSource 是流式高频通道（一个聊天页每秒几十条消息）。逐条上报
   * 会把网络面板直接打死 —— 面板是「列表 + 按 networkId 归并」模型，不是日志流。
   * 用户需要从面板回答的是「为什么没数据」，那 99% 是连接没建立或中途断了，所以
   * 只报 open / close / error 就够。
   *
   * 如果将来要给消息内容做可视化，应当是独立功能（需要 UI 支持展开流），
   * 而不是把 `addEventListener('message')` 加回这里。
   */
  it('长连接不逐条上报 message（会打死面板）', () => {
    expect(script).not.toContain("addEventListener('message'");
  });
});

describe('injectConsoleProxy', () => {
  it('把脚本作为 <script> 追加到 iframe 的 head', () => {
    const appended: Array<{ textContent: string }> = [];
    const fakeWindow = {
      document: {
        createElement: () => ({ textContent: '' }),
        head: {
          appendChild: (node: { textContent: string }) => {
            appended.push(node);
          },
        },
      },
    } as unknown as Window;

    injectConsoleProxy(fakeWindow);

    expect(appended).toHaveLength(1);
    expect(appended[0]?.textContent).toBe(script);
  });

  it('跨域（读 document 抛错）时静默返回，不向调用方抛错', () => {
    const fakeWindow = {
      document: {
        createElement: () => ({ textContent: '' }),
        get head(): never {
          throw new Error('SecurityError: cross-origin');
        },
      },
    } as unknown as Window;

    expect(() => injectConsoleProxy(fakeWindow)).not.toThrow();
  });
});
