import { describe, expect, it } from 'vitest';

import { splitBashMetadata } from './bash-metadata.js';

describe('splitBashMetadata', () => {
  it('没有 metadata 块时原样返回（绝大多数本地成功命令）', () => {
    const raw = 'total 0\ndrwxr-xr-x 2 root root 40 Nov 1 10:00 .';
    expect(splitBashMetadata(raw)).toEqual({ body: raw, notes: [] });
  });

  it('剥掉 SSH 目标行，并把目标提取到 remoteLabel', () => {
    const raw = [
      'nft flush set inet passwall psw_white 2>&1 ; echo "== flush 后 =="',
      '== flush 后 ==',
      '0',
      '',
      '<bash_metadata>',
      '[ssh] executed on root@192.168.123.3:22 (cwd: /)',
      '</bash_metadata>',
    ].join('\n');

    const result = splitBashMetadata(raw);

    // 正文必须原样保留（含空行之后的内容），且不含任何 XML 标签。
    expect(result.body).toContain('== flush 后 ==');
    expect(result.body).toContain('0');
    expect(result.body).not.toContain('bash_metadata');
    expect(result.body).not.toContain('[ssh]');
    // SSH 目标单独提取，由卡片的责任行展示。
    expect(result.remoteLabel).toBe('root@192.168.123.3:22');
    // 目标行不进 notes —— 它不是「提示」，重复展示会让用户看两遍。
    expect(result.notes).toEqual([]);
  });

  it('英文超时提示转成中文', () => {
    const raw = [
      'partial output',
      '',
      '<bash_metadata>',
      'bash tool terminated command after exceeding timeout 120000 ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.',
      '</bash_metadata>',
    ].join('\n');

    expect(splitBashMetadata(raw).notes).toEqual(['命令执行超过 120000 ms 超时上限，已终止']);
  });

  it('中文提示原样保留（不因未命中英文模板被丢掉）', () => {
    const raw = [
      '',
      '<bash_metadata>',
      '命令退出码为 1；对 grep / rg / git grep / diff / cmp 来说，这通常表示未匹配。',
      '</bash_metadata>',
    ].join('\n');

    const result = splitBashMetadata(raw);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain('命令退出码为 1');
  });

  it('SSH 目标与英文提示混排时各归各位', () => {
    const raw = [
      'out',
      '',
      '<bash_metadata>',
      '[ssh] executed on deploy@10.0.0.5:2222 (cwd: /srv/app)',
      'Process terminated by signal SIGTERM (exit code 143).',
      '远端 sshd 以非登录、非交互 shell 执行命令。',
      '</bash_metadata>',
    ].join('\n');

    const result = splitBashMetadata(raw);
    expect(result.remoteLabel).toBe('deploy@10.0.0.5:2222');
    expect(result.notes).toEqual([
      '进程被信号 SIGTERM 终止（退出码 143）',
      '远端 sshd 以非登录、非交互 shell 执行命令。',
    ]);
  });

  it('命令输出里恰好出现 <bash_metadata> 字样但不在结尾时不剥离', () => {
    // 锚定结尾的原因：用户可能 grep 到本仓库的源码 / 测试夹具。
    const raw = 'src/a.ts:12: const x = "<bash_metadata>";\n另有 3 处匹配';
    const result = splitBashMetadata(raw);
    expect(result.body).toBe(raw);
    expect(result.notes).toEqual([]);
  });

  it('空输入与 undefined 不抛错', () => {
    expect(splitBashMetadata(undefined)).toEqual({ body: '', notes: [] });
    expect(splitBashMetadata('')).toEqual({ body: '', notes: [] });
  });
});
