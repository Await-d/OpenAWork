import { describe, expect, it } from 'vitest';

import { resolveBashTerminalView } from './tool-call-card-bash-terminal.js';

/**
 * `resolveBashTerminalView` 是 bash 卡的唯一数据入口。
 *
 * 这里守的是「模型可见元信息不得进入用户视图」：网关把 `<bash_metadata>` 拼在 `output`
 * 末尾，其中既有 SSH 目标行，也有给模型的超时 / 中止提示。渲染前必须拆开，同时**不能**
 * 因此丢掉「这条命令跑在哪台机器上」——那是远端操作最不能丢的信息。
 */
describe('resolveBashTerminalView — bash_metadata 处理', () => {
  const baseOutput = {
    command: 'nft list ruleset',
    cwd: '/',
    exitCode: 0,
    kind: 'exit' as const,
    truncated: false,
  };

  it('结构化 remote 字段优先，且展示内容不含 XML 标签', () => {
    const view = resolveBashTerminalView('bash', baseOutput, {
      ...baseOutput,
      output:
        'chain input {\n}\n\n<bash_metadata>\n[ssh] executed on root@192.168.123.3:22 (cwd: /)\n</bash_metadata>',
      remote: { host: '192.168.123.3', label: 'root@192.168.123.3:22', workdir: '/' },
    });

    expect(view).toBeDefined();
    expect(view?.remoteLabel).toBe('root@192.168.123.3:22');
    expect(view?.output).toBe('chain input {\n}');
    expect(view?.output).not.toContain('bash_metadata');
    // 没有额外提示时不设该字段（与其它可选字段一致），避免渲染层判断 `length > 0`。
    expect(view?.notes).toBeUndefined();
  });

  it('历史数据没有 remote 字段时，从 metadata 文本回退解析目标', () => {
    // 旧会话里存下来的结果没有 `remote`，只有 metadata 那一行。
    const view = resolveBashTerminalView('bash', baseOutput, {
      ...baseOutput,
      output:
        'ok\n\n<bash_metadata>\n[ssh] executed on deploy@10.0.0.5:2222 (cwd: /srv)\n</bash_metadata>',
    });

    expect(view?.remoteLabel).toBe('deploy@10.0.0.5:2222');
    expect(view?.output).toBe('ok');
  });

  it('本地执行的超时提示转成中文 notes，正文保持干净', () => {
    const view = resolveBashTerminalView('bash', baseOutput, {
      ...baseOutput,
      exitCode: 124,
      kind: 'timeout' as const,
      output:
        'waiting...\n\n<bash_metadata>\nbash tool terminated command after exceeding timeout 30000 ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.\n</bash_metadata>',
    });

    expect(view?.output).toBe('waiting...');
    expect(view?.notes).toEqual(['命令执行超过 30000 ms 超时上限，已终止']);
    // 本地执行没有远端目标。
    expect(view?.remoteLabel).toBeUndefined();
  });

  it('普通成功输出不产生 notes / remoteLabel', () => {
    const view = resolveBashTerminalView('bash', baseOutput, {
      ...baseOutput,
      output: 'total 0\ndrwxr-xr-x 2 root root 40 Nov 1 10:00 .',
    });

    expect(view?.output).toBe('total 0\ndrwxr-xr-x 2 root root 40 Nov 1 10:00 .');
    expect(view?.notes).toBeUndefined();
    expect(view?.remoteLabel).toBeUndefined();
  });
});
