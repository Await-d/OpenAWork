import { describe, expect, it } from 'vitest';
import { scanCodeSubCalls } from '../../tools/sandbox/code-runtime/sub-call-scan.js';
import { buildToolPermissionRequestContext } from '../../permission/tool-permission-derivers.js';

/**
 * 静态扫描的契约。
 *
 * 只锁两件事：能认出常见的两种调用写法、以及**动态调用必须被标记出来**。
 * 后者比前者重要：漏掉动态标记会让审批人以为「列表就是全部」。
 */
describe('scanCodeSubCalls', () => {
  it('识别 tools.name(...) 与 tools.call(字面量)', () => {
    const scan = scanCodeSubCalls(
      [
        "const paths = await tools.glob({ pattern: '**/*.ts' });",
        "const out = await tools.call('grep', { pattern: 'TODO' });",
        "await tools.write({ path: 'a.md', content: out });",
      ].join('\n'),
    );

    expect(scan.names).toEqual(['glob', 'grep', 'write']);
    expect(scan.hasDynamic).toBe(false);
  });

  it('method 名 call 本身不算子工具', () => {
    expect(scanCodeSubCalls("await tools.call('read', {});").names).toEqual(['read']);
  });

  it('tools[name] 与 tools.call(变量) 标记为动态', () => {
    expect(scanCodeSubCalls('await tools[name]({});').hasDynamic).toBe(true);
    expect(scanCodeSubCalls('await tools.call(name, {});').hasDynamic).toBe(true);
    expect(scanCodeSubCalls('await tools.call();').hasDynamic).toBe(true);
  });

  it('没有子调用时不留噪声', () => {
    const scan = scanCodeSubCalls("console.log('hi'); return 1;");

    expect(scan.names).toEqual([]);
    expect(scan.hasDynamic).toBe(false);
  });

  it('换行与多余空白不影响识别', () => {
    expect(scanCodeSubCalls('await tools . read ( { path: "a" } );').names).toEqual(['read']);
    expect(scanCodeSubCalls("await tools.call(\n  'grep',\n  {}\n);").names).toEqual(['grep']);
  });
});

/**
 * 审批弹窗的信息量：现在的 run_code 派生器必须把子工具按副作用分组列出来。
 *
 * 这不是"文案好不好看"的问题 —— 审批人看到的若只有「执行 run_code」，就等于盲签；
 * 而这段代码可能紧接着写文件、跑命令。
 */
describe('run_code 审批上下文', () => {
  const derive = (code: string) =>
    buildToolPermissionRequestContext({
      sessionId: 'session-1',
      toolName: 'run_code',
      rawInput: { code },
      sshManaged: false,
    });

  it('列出只读与有副作用的子工具，并把风险抬到 high', () => {
    const context = derive(
      "await tools.glob({ pattern: '*.ts' });\nawait tools.write({ path: 'a.md' });",
    );

    expect(context?.reason).toContain('只读：glob');
    expect(context?.reason).toContain('有副作用：write');
    expect(context?.riskLevel).toBe('high');
  });

  it('纯只读脚本的风险是 medium 且预览写明只读', () => {
    const context = derive("await tools.read({ path: 'a.ts' });");

    expect(context?.riskLevel).toBe('medium');
    expect(context?.previewAction).toBe('执行 run_code（只读子工具）');
  });

  it('动态调用必须在 reason 里说明「仍需单独批准」', () => {
    const context = derive('await tools[name]({});');

    expect(context?.reason).toContain('运行时才能确定');
  });

  it('纯计算脚本说明未发现子调用', () => {
    const context = derive('return 1 + 1;');

    expect(context?.reason).toContain('纯计算');
    expect(context?.previewAction).toBe('执行 run_code（纯计算）');
  });
});
