import { describe, expect, it } from 'vitest';
import { buildTaskToolTerminalMessage } from '../../task/delegated-task-display.js';

describe('buildTaskToolTerminalMessage', () => {
  it('包含 task_id 与 <subagent> 包裹（对齐参考库前台形态），正文取结果文本', () => {
    const message = buildTaskToolTerminalMessage({
      agent: 'explore',
      resultText: '子代理最终结论。',
      sessionId: 'sess-child',
      status: 'done',
    });

    expect(message).toContain('task_id: sess-child');
    expect(message).toContain(
      '<subagent sessionID="sess-child" state="completed">\n子代理最终结论。\n</subagent>',
    );
  });

  it('结果超长时**完整保留**（不做 head-keep 截断，父代理不能只收到一半）', () => {
    const body = 'x'.repeat(25_000);
    const message = buildTaskToolTerminalMessage({
      agent: 'explore',
      resultText: body,
      sessionId: 'sess-child',
      status: 'done',
    });

    // 正文逐字完整：父代理拿到的必须是子代理的完整结论。
    expect(message).toContain(body);
    expect(message).not.toContain('[子代理结果过长，已截断');
    expect(message).toContain('<subagent sessionID="sess-child" state="completed">');
    expect(message).toContain('</subagent>');
    // 25k 正文 + task_id 头部 / 标签，全部保留。
    expect(message.length).toBeGreaterThan(25_000);
  });

  it('失败回退为「任务失败。」（state=error），取消回退为「任务已取消。」', () => {
    expect(
      buildTaskToolTerminalMessage({ agent: 'explore', sessionId: 'sess-child', status: 'failed' }),
    ).toContain('<subagent sessionID="sess-child" state="error">\n任务失败。\n</subagent>');
    expect(
      buildTaskToolTerminalMessage({
        agent: 'explore',
        sessionId: 'sess-child',
        status: 'cancelled',
      }),
    ).toContain('<subagent sessionID="sess-child" state="cancelled">\n任务已取消。\n</subagent>');
  });

  it('错误信息优先于结果文本', () => {
    const message = buildTaskToolTerminalMessage({
      agent: 'explore',
      errorMessage: '子代理执行失败。',
      resultText: '不应出现的结果',
      sessionId: 'sess-child',
      status: 'failed',
    });

    expect(message).toContain('子代理执行失败。');
    expect(message).not.toContain('不应出现的结果');
  });
});
