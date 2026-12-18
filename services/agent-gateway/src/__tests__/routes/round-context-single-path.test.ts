/**
 * 「一轮」组装的单一真源守卫。
 *
 * 同一个回合有两条执行入口：`routes/stream.ts`（正常轮 / 唤醒轮）与
 * `routes/stream-runtime.ts`（审批续跑 / 后台派遣）。它们必须产出**同一份**
 * `tools` 与 stable system 字节 —— 否则同一个会话在相邻两次请求之间 prefix 变化，
 * 上游 prompt-cache 整段失效（现场：点一次「批准」之后 fresh input 暴涨），
 * 而且不会有任何行为测试失败。
 *
 * 历史上这些组装各写了两份并已漂移出四类差异（flat MCP 只对 team 生效、
 * `effectiveSkills` / `pinnedSkillsPrompt` 缺失、动态工作区工具缺失、思考档位
 * 无三级回退）。本文件用源码级断言把「必须共用同一实现」变成红灯，行为由各自的
 * 单测覆盖。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = new URL('../../', import.meta.url);

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, SRC_ROOT), 'utf8');
}

/** 取出一段源码：从 `startMarker` 到其后第一个 `endMarker`。 */
function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) return '';
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) return '';
  return source.slice(start, end);
}

const STREAM_ENTRY_FILES = ['routes/stream.ts', 'routes/stream-runtime.ts'] as const;

describe('两条流式入口共用同一份「一轮」组装', () => {
  for (const file of STREAM_ENTRY_FILES) {
    it(`${file} 走 assembleStreamToolSurface 组装工具面`, () => {
      expect(readSource(file)).toMatch(/assembleStreamToolSurface\s*\(/);
    });

    it(`${file} 走 resolveRoundSkillContext 解析技能上下文`, () => {
      expect(readSource(file)).toMatch(/resolveRoundSkillContext\s*\(/);
    });

    it(`${file} 走 resolveFrozenTeamInstructionStack 冻结团队指令栈`, () => {
      expect(readSource(file)).toMatch(/resolveFrozenTeamInstructionStack\s*\(/);
    });
  }

  it('stream-runtime.ts 走 resolveRoundThinkingSelection 解析思考档位', () => {
    // 漏了这一步，stable system 的 `thinkingLanguagePrompt` 槽位会在审批前后翻转。
    expect(readSource('routes/stream-runtime.ts')).toMatch(/resolveRoundThinkingSelection\s*\(/);
  });
});

describe('思考判据只有一个真源', () => {
  it('渲染路径用 resolveThinkingConfig，不自己判旧布尔', () => {
    const source = readSource('routes/stream-model-round.ts');
    expect(source).toMatch(/resolveThinkingConfig\s*\(/);
    expect(source).not.toMatch(/requestData\.thinkingEnabled\s*===\s*true/);
  });

  it('判据模块只提供 resolveThinkingConfig', () => {
    const source = readSource('routes/thinking-request-config.ts');
    expect(source).toMatch(/export function resolveThinkingConfig/);
    expect(source).not.toMatch(/resolveRoundThinkingEnabled/);
  });
});

describe('用户消息不再携带语言提示', () => {
  it('stream.ts 不计算或持久化 thinkingLanguageHint', () => {
    const source = readSource('routes/stream.ts');
    expect(source).not.toMatch(/thinkingLanguageHint/);
    expect(source).not.toMatch(/detectThinkingLanguageHintFromText/);
  });
});

describe('每轮重算的活状态不得进入 system 段', () => {
  it('teamStatusPrompt 不进 dynamicSystemTail', () => {
    const source = readSource('routes/stream-model-round.ts');
    const tail = sliceBetween(source, 'const dynamicSystemTail = [', '.filter(');
    expect(tail.length).toBeGreaterThan(0);
    // 任务树快照每轮都会变；放进 system 等于插在**所有**历史之前，任务一推进就
    // 让整段对话缓存失效。它必须挂在会话末尾的合成消息上（尾部本就是缓存断点）。
    expect(tail).not.toContain('teamStatusPrompt');
    expect(source).toMatch(/trailingSyntheticMessages/);
  });
});

describe('待发队列插入的消息与首条用户消息同源', () => {
  it('steering 落库带 syntheticContext', () => {
    const source = readSource('routes/stream.ts');
    const body = sliceBetween(
      source,
      'export function applyComposerQueueSteeringInsertion(',
      'export function resolveStreamRequestUpstreamRetry(',
    );
    expect(body.length).toBeGreaterThan(0);
    // 缺 envelope 时 `injectSyntheticRequestContextUnified` 会在后续轮次内存里补上，
    // 下一轮用户再发言又消失 —— 该消息之后的缓存前缀反复失效。
    expect(body).toMatch(/syntheticContext:\s*input\.syntheticContext/);
    expect(body).not.toMatch(/thinkingLanguageHint/);
  });
});
