import { beforeAll, describe, expect, it } from 'vitest';
import type * as StreamModule from '../../routes/stream.js';
import type * as TeamResumeModule from '../../team/team-resume-context.js';

process.env['DATABASE_URL'] = ':memory:';
delete process.env['OPENAWORK_DATABASE_PATH'];

let stream: typeof StreamModule;
let teamResume: typeof TeamResumeModule;

beforeAll(async () => {
  stream = await import('../../routes/stream.js');
  teamResume = await import('../../team/team-resume-context.js');
});

describe('resolveStreamUserVisibleMessage', () => {
  it('团队上下文注入不得覆盖执行层任务派发提示词', () => {
    const taskPrompt = '你是实施工程师（Executor）...\n\n**任务**：初始化博客项目基础';
    expect(
      stream.resolveStreamUserVisibleMessage({
        requestMessage: taskPrompt,
        teamResumeRootSessionId: 'root-session-1',
      }),
    ).toBe(taskPrompt);
  });

  it('真正的后台恢复轮仍显示「恢复团队会话」', () => {
    const requestData = teamResume.buildTeamResumeBackgroundRequestData({
      rootSessionId: 'root-session-1',
    });
    expect(requestData['message']).toBe('恢复团队会话');
    expect(
      stream.resolveStreamUserVisibleMessage({
        displayMessage: requestData['displayMessage'] as string | undefined,
        requestMessage: requestData['message'] as string,
        teamResumeRootSessionId: 'root-session-1',
      }),
    ).toBe('恢复团队会话');
  });

  it('普通会话消息保持原样', () => {
    expect(
      stream.resolveStreamUserVisibleMessage({
        requestMessage: '普通用户消息',
      }),
    ).toBe('普通用户消息');
  });
});
