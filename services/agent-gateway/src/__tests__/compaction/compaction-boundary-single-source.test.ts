import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COMPACTION_BOUNDARY_USER_TEXT,
  buildCompactionBoundaryPair,
} from '../../compaction/compaction-marker.js';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** 仓库根：`<repo>/services/agent-gateway/src` 往上三层。 */
const REPO_ROOT = join(SRC_ROOT, '..', '..', '..');

/** 扫描范围：所有可能渲染 / 降级 compaction 边界的生产目录（含前端）。 */
const SCANNED_DIRS = [
  join('services', 'agent-gateway', 'src', 'compaction'),
  join('services', 'agent-gateway', 'src', 'message'),
  join('services', 'agent-gateway', 'src', 'session'),
  join('services', 'agent-gateway', 'src', 'routes'),
  join('services', 'agent-gateway', 'src', 'channels'),
  join('apps', 'web', 'src'),
];

const MARKER_MODULE = join('compaction', 'compaction-marker.ts');

/**
 * 已知的跨层副本：前端用它估算「压缩后上下文占用」（`estimateTokenCount`），
 * 与后端渲染字节必须逐字一致。它不能 import gateway 的模块（跨层依赖被
 * `no-cross-layer-runner-import` 禁止），所以这里**允许存在**，但由
 * 「前端副本文案未漂移」这条用例单独锁定。
 *
 * 彻底消除需要把常量提到 `@openAwork/shared`（见遗留项 L8）。
 */
const KNOWN_EXTERNAL_COPY = join(
  'apps',
  'web',
  'src',
  'components',
  'conversation-runtime',
  'messages',
  'compaction.ts',
);

function listProductionSources(dir: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      collected.push(...listProductionSources(full));
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    collected.push(full);
  }
  return collected;
}

/** 注释里引用这条文案是允许的（文档性说明）；只拦「代码里又硬编码一遍」。 */
function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

describe('compaction 边界合成对的单一真相源', () => {
  it('buildCompactionBoundaryPair 恰好产出 user+assistant 一对', () => {
    const pair = buildCompactionBoundaryPair('SUMMARY');

    expect(pair).toHaveLength(2);
    expect(pair[0]).toEqual({ role: 'user', content: COMPACTION_BOUNDARY_USER_TEXT });
    expect(pair[1]).toEqual({ role: 'assistant', content: 'SUMMARY' });
  });

  it('边界文本只允许在 compaction-marker.ts 与已知前端副本里出现', () => {
    const offenders: string[] = [];
    for (const dir of SCANNED_DIRS) {
      for (const file of listProductionSources(join(REPO_ROOT, dir))) {
        if (file.endsWith(MARKER_MODULE) || file.endsWith(KNOWN_EXTERNAL_COPY)) continue;
        const lines = readFileSync(file, 'utf8').split('\n');
        for (const [index, line] of lines.entries()) {
          if (!line.includes(COMPACTION_BOUNDARY_USER_TEXT) || isCommentLine(line)) continue;
          offenders.push(`${file.slice(REPO_ROOT.length + 1)}:${index + 1}`);
        }
      }
    }

    // 出现第二处就说明「改一处漏一处」的漂移通道又开了：改成引用
    // `COMPACTION_BOUNDARY_USER_TEXT`（纯文本）或 `buildCompactionBoundaryPair`（消息对）。
    // 历史教训：这条文本曾在 5 处独立硬编码，其中三处各自拼 user+assistant 对。
    expect(offenders).toEqual([]);
  });

  it('marker 模块本身仍导出唯一常量与构造器', () => {
    expect(COMPACTION_BOUNDARY_USER_TEXT).toBe('What did we do so far?');
    expect(typeof buildCompactionBoundaryPair).toBe('function');
  });

  it('前端占用估算的副本文案未漂移', () => {
    // 前端的 token 估算必须与后端渲染的字节一致，否则压缩后的占用条会与实际
    // 上下文不符。它拿不到 gateway 的常量，所以这里用「文案仍然存在」锁住漂移：
    // 改了后端常量却忘了改前端，这条会红。
    const source = readFileSync(join(REPO_ROOT, KNOWN_EXTERNAL_COPY), 'utf8');
    expect(source).toContain(COMPACTION_BOUNDARY_USER_TEXT);
  });
});
