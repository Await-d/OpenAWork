import { describe, expect, it } from 'vitest';

import {
  CODE_RUNTIME_ENV_KEY,
  getCodeRuntimeProvider,
  resolveCodeRuntimeProviderFromEnv,
} from '../../tools/sandbox/code-runtime/index.js';
import { nodeVmCodeRuntimeProvider } from '../../tools/sandbox/code-runtime/node-vm-provider.js';

/**
 * 执行基底的选择逻辑。
 *
 * 这些用例守的不是「能否切换」，而是**切换失败时不能装作成功**：
 * 一个部署方把变量设成 `bwrap` 却发现实际仍跑在进程内 vm，是最危险的失效形态
 * （审批策略可能已按「有沙箱」放宽）。所以「未实现的值必须抛错」是核心断言。
 */
describe('执行基底的环境选择', () => {
  it('未设置变量时使用 node-vm', () => {
    expect(resolveCodeRuntimeProviderFromEnv({})).toBe(nodeVmCodeRuntimeProvider);
  });

  it('显式设置 node-vm 时使用 node-vm', () => {
    expect(resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: 'node-vm' })).toBe(
      nodeVmCodeRuntimeProvider,
    );
  });

  it('值两端的空白会被裁掉，不当作未实现', () => {
    expect(resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: '  node-vm  ' })).toBe(
      nodeVmCodeRuntimeProvider,
    );
  });

  it('空串按未设置处理', () => {
    expect(resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: '   ' })).toBe(
      nodeVmCodeRuntimeProvider,
    );
  });

  it('请求尚未实现的基底时抛错，而不是回退 vm', () => {
    expect(() => resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: 'nsjail' })).toThrow(
      /尚未实现/,
    );
  });

  it('大小写拼错同样抛错（不做“容错”）', () => {
    expect(() => resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: 'NSJAIL' })).toThrow(
      /尚未实现/,
    );
  });

  it('错误信息必须点明变量名与当前支持的取值，否则运维无从下手', () => {
    let message = '';
    try {
      resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: 'child-process' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain(CODE_RUNTIME_ENV_KEY);
    expect(message).toContain('child-process');
    expect(message).toContain('node-vm');
    // 拒绝启动的理由要写在错误里：否则下一个人会以为是启动脚本坏了，改成静默回退。
    expect(message).toContain('已拒绝启动');
  });

  it('请求 bwrap 时返回真隔离基底', () => {
    const provider = resolveCodeRuntimeProviderFromEnv({ [CODE_RUNTIME_ENV_KEY]: 'bwrap' });
    expect(provider.id).toBe('bwrap');
    // 这一条是整套设计的落点：只有真隔离才能宣称 isSecurityBoundary。
    expect(provider.isSecurityBoundary).toBe(true);
  });

  it('模块默认状态是 node-vm（保证上面那些用例之外的路径也安全）', () => {
    expect(getCodeRuntimeProvider()).toBe(nodeVmCodeRuntimeProvider);
    expect(getCodeRuntimeProvider().isSecurityBoundary).toBe(false);
  });
});
