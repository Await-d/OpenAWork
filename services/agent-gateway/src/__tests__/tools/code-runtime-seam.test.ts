import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getCodeRuntimeProvider } from '../../tools/sandbox/code-runtime/index.js';

/**
 * 执行基底的**源码级**红线。
 *
 * 为什么用源码文本断言而不是行为断言：这一层的价值全在「依赖方向」上。行为测试无法
 * 区分「handler 走 seam」和「handler 自己跑了一份 vm」——两者对外表现完全一样，
 * 但后者会让未来接入沙箱时又要改 handler。所以直接把依赖方向钉死。
 */

const HANDLER = new URL('../../tools/sandbox/handlers/code.ts', import.meta.url);
const PROVIDER = new URL('../../tools/sandbox/code-runtime/node-vm-provider.ts', import.meta.url);

describe('run_code 执行基底 seam', () => {
  it('handler 不直接依赖 node:vm', () => {
    const source = readFileSync(HANDLER, 'utf8');

    expect(source).not.toContain("from 'node:vm'");
    expect(source).not.toContain('createContext(');
    expect(source).not.toContain('runInContext(');
    // 必须通过 seam 拿基底。
    expect(source).toContain('getCodeRuntimeProvider()');
  });

  it('node:vm 只存在于 provider 里（执行逻辑有且仅有一处）', () => {
    const source = readFileSync(PROVIDER, 'utf8');

    expect(source).toContain("from 'node:vm'");
    expect(source).toContain('createContext(');
  });

  it('默认基底是 node-vm，且自报不是安全边界', () => {
    const provider = getCodeRuntimeProvider();

    expect(provider.id).toBe('node-vm');
    // 写 true 之前必须有可验证的隔离证据；node:vm 在 Bun 下可逃逸。
    expect(provider.isSecurityBoundary).toBe(false);
  });
});
