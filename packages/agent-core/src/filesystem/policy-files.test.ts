import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  POLICY_FILE_BASENAMES,
  assertNotPolicyFilePath,
  formatPolicyFileDenial,
  isPolicyFilePath,
} from './policy-files.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'policy-files-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('POLICY_FILE_BASENAMES', () => {
  it('只包含两个策略文件名', () => {
    expect([...POLICY_FILE_BASENAMES].sort()).toEqual([
      '.agentignore',
      '.openawork.permissions.json',
    ]);
  });
});

describe('isPolicyFilePath', () => {
  it('命中 .agentignore', async () => {
    const target = join(root, '.agentignore');
    await writeFile(target, '/deploy/\n', 'utf8');
    expect(isPolicyFilePath(target)).toBe(true);
  });

  it('命中 .openawork.permissions.json', async () => {
    const target = join(root, '.openawork.permissions.json');
    await writeFile(target, '{"rules":[]}', 'utf8');
    expect(isPolicyFilePath(target)).toBe(true);
  });

  it('命中子目录中的同名策略文件', async () => {
    const nested = join(root, 'packages', 'app');
    await mkdir(nested, { recursive: true });
    const target = join(nested, '.openawork.permissions.json');
    await writeFile(target, '{"rules":[]}', 'utf8');
    expect(isPolicyFilePath(target)).toBe(true);
  });

  it('命中尚不存在的路径（新建场景按 basename 判定）', () => {
    expect(isPolicyFilePath(join(root, 'not-created-yet', '.agentignore'))).toBe(true);
  });

  it('大小写变体同样命中', async () => {
    const target = join(root, '.AgentIgnore');
    await writeFile(target, '', 'utf8');
    expect(isPolicyFilePath(target)).toBe(true);
  });

  it('symlink 指向策略文件时命中', async () => {
    const real = join(root, '.agentignore');
    await writeFile(real, '', 'utf8');
    const link = join(root, 'fake.txt');
    await symlink(real, link);
    expect(isPolicyFilePath(link)).toBe(true);
  });

  it('不误伤 .agentignore.bak', async () => {
    const target = join(root, '.agentignore.bak');
    await writeFile(target, '', 'utf8');
    expect(isPolicyFilePath(target)).toBe(false);
  });

  it('不误伤 .openawork.permissions.json.tmp', () => {
    expect(isPolicyFilePath(join(root, '.openawork.permissions.json.tmp'))).toBe(false);
  });

  it('不误伤 bash 超限输出落盘目录', () => {
    expect(isPolicyFilePath(join(root, '.openAwork', 'tool-output', 'bash_123.txt'))).toBe(false);
  });

  it('不误伤普通源码文件', async () => {
    const target = join(root, 'src', 'index.ts');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(target, 'export {};\n', 'utf8');
    expect(isPolicyFilePath(target)).toBe(false);
  });
});

describe('assertNotPolicyFilePath', () => {
  it('命中时抛错，文案点明是策略文件且给出替代路径', () => {
    const target = join(root, '.agentignore');
    expect(() => assertNotPolicyFilePath('file', target)).toThrowError(/policy file/i);
    expect(() => assertNotPolicyFilePath('file', target)).toThrowError(/设置页/);
  });

  it('未命中时不抛错', () => {
    expect(() => assertNotPolicyFilePath('file', join(root, 'src', 'index.ts'))).not.toThrow();
  });

  it('directory 目标同样被拒', () => {
    const target = join(root, '.openawork.permissions.json');
    expect(() => assertNotPolicyFilePath('directory', target)).toThrowError(
      /directory ".*\.openawork\.permissions\.json"/,
    );
  });
});

describe('formatPolicyFileDenial', () => {
  it('区分 file 与 directory 两种目标', () => {
    const asFile = formatPolicyFileDenial('file', '/w/.agentignore');
    const asDir = formatPolicyFileDenial('directory', '/w/.agentignore');
    expect(asFile).toContain('file "/w/.agentignore"');
    expect(asDir).toContain('directory "/w/.agentignore"');
    expect(asFile).not.toBe(asDir);
  });

  it('文案说明两个文件各自的语义', () => {
    const text = formatPolicyFileDenial('file', '/w/.agentignore');
    expect(text).toContain('访问控制');
    expect(text).toContain('审批档位');
    expect(text).toContain('自我提权');
  });
});
