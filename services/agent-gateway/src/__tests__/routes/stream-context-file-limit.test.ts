/**
 * Workspace context exposes a bounded path index rather than injecting
 * project-rule bodies, and keeps README content on demand.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as StreamModule from '../../routes/stream.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let buildWorkspaceContext: typeof StreamModule.buildWorkspaceContext;
let tempDir = '';

beforeAll(async () => {
  const dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  buildWorkspaceContext = (await import('../../routes/stream.js')).buildWorkspaceContext;
});

afterAll(async () => {
  const dbModule = await import('../../infra/db.js');
  await dbModule.closeDb();
});

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'openawork-context-file-limit-'));
});

afterEach(() => {
  delete process.env['OPENAWORK_CONTEXT_FILE_MAX_BYTES'];
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe('buildWorkspaceContext path index', () => {
  it('AGENTS.md 无论正文大小都只注入路径，README 只提示按需读取', async () => {
    writeFileSync(join(tempDir, 'AGENTS.md'), 'A'.repeat(50_000), 'utf8');
    writeFileSync(join(tempDir, 'README.md'), '# Hello small readme', 'utf8');

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).not.toBeNull();
    expect(context).toContain(join(tempDir, 'AGENTS.md'));
    expect(context).not.toContain('AAAAA');
    expect(context).toContain('README.md 可按需读取');
    expect(context).not.toContain('Hello small readme');
  });

  it('上限内的 AGENTS.md 只注入路径引用，不注入文件正文', async () => {
    writeFileSync(join(tempDir, 'AGENTS.md'), '# Project agent guide', 'utf8');

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).toContain('directory_agents');
    expect(context).toContain(join(tempDir, 'AGENTS.md'));
    expect(context).not.toContain('Project agent guide');
  });

  it('项目规则以绝对路径引用注入，不包含规则正文', async () => {
    const rulesDir = join(tempDir, '.cursor', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, 'coding.mdc'), 'Use strict TypeScript.', 'utf8');

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).toContain('<project_rules mode="path-index">');
    expect(context).toContain(join(rulesDir, 'coding.mdc'));
    expect(context).not.toContain('Use strict TypeScript.');
  });

  it('规则与 AGENTS 共用扫描预算并注入路径索引，不注入正文', async () => {
    writeFileSync(join(tempDir, 'AGENTS.md'), `# Project guide\n${'A'.repeat(30_000)}`, 'utf8');
    writeFileSync(join(tempDir, 'CLAUDE.md'), `# Secondary guide\n${'C'.repeat(30_000)}`, 'utf8');
    writeFileSync(join(tempDir, 'README.md'), `# Readme\n${'R'.repeat(20_000)}`, 'utf8');

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).toContain(join(tempDir, 'AGENTS.md'));
    expect(context).toContain(join(tempDir, 'CLAUDE.md'));
    expect(context).not.toContain('Project guide');
    expect(context).not.toContain('Secondary guide');
    expect(context).not.toContain('A'.repeat(100));
    expect(context).not.toContain('C'.repeat(100));
    expect(context).toContain('README.md 可按需读取');
    expect(context).not.toContain('R'.repeat(100));
    expect(context!.length).toBeLessThan(60_000);
  });

  it('规则路径超过索引预算时给出省略提示且不注入文件正文', async () => {
    const rulesDir = join(tempDir, '.cursor', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    for (let index = 0; index < 40; index += 1) {
      writeFileSync(join(rulesDir, `rule-${String(index).padStart(2, '0')}.mdc`), 'not injected');
    }

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).toContain('路径索引预算不足');
    expect(context!.length).toBeLessThan(12_000);
    expect(context).not.toContain('not injected');
  });

  it('目录清单受字符预算约束并标记省略项', async () => {
    for (let index = 0; index < 100; index += 1) {
      const name = `${String(index).padStart(3, '0')}-${'x'.repeat(180)}.txt`;
      writeFileSync(join(tempDir, name), '');
    }

    const context = await buildWorkspaceContext(JSON.stringify({ workingDirectory: tempDir }));

    expect(context).toContain('目录列表因上下文预算省略其余项目');
    expect(context!.length).toBeLessThan(10_000);
  });
});
