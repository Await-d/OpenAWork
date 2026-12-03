import { describe, expect, it, vi } from 'vitest';
import {
  PromptOptimizerImpl,
  PromptOptimizerResultParseError,
  PromptOptimizerResultTruncatedError,
  PromptOptimizerUpstreamError,
} from './prompt-optimizer.js';

describe('PromptOptimizerImpl', () => {
  it('从 markdown 包裹的响应中提取 JSON 并回填默认推荐项', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () =>
        [
          '这里是优化结果：',
          '```json',
          JSON.stringify({
            candidates: [
              {
                text: '请以中文分步骤回答，并先列出假设条件。',
                improvements: ['增加步骤分解', '补充输出约束'],
              },
            ],
            rationale: '保留原意的同时增强了执行约束。',
          }),
          '```',
        ].join('\n'),
      ),
    );

    const result = await optimizer.optimize({
      originalPrompt: '帮我优化这个提示词',
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      id: 'candidate-1',
      text: '请以中文分步骤回答，并先列出假设条件。',
      improvements: ['增加步骤分解', '补充输出约束'],
    });
    expect(result.recommended).toBe('candidate-1');
    expect(result.rationale).toBe('保留原意的同时增强了执行约束。');
  });

  it('候选缺少 id 或 improvements 时会自动归一化', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () =>
        JSON.stringify({
          candidates: [
            {
              id: '',
              text: '版本一',
            },
            {
              id: 'candidate-2',
              text: '版本二',
              improvements: ['专业术语替换'],
            },
            {
              id: 'candidate-2',
              text: '版本三',
              improvements: [],
            },
          ],
          recommended: 'missing-id',
        }),
      ),
    );

    const result = await optimizer.optimize({
      originalPrompt: '优化它',
    });

    expect(result.candidates).toHaveLength(3);
    expect(result.candidates.map((candidate) => candidate.id)).toEqual([
      'candidate-1',
      'candidate-2',
      'candidate-2-2',
    ]);
    expect(result.candidates[0]?.improvements).toEqual([]);
    expect(result.recommended).toBe('candidate-1');
  });

  it('忽略前置噪声对象并继续解析后续合法结果', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () =>
        [
          '先给一个示例对象：{"draft":true}',
          '最终结果如下：',
          JSON.stringify({
            candidates: [
              {
                text: '最终版本',
                improvements: ['增强执行约束'],
              },
            ],
            rationale: '后一个对象才是合法结果。',
          }),
        ].join('\n'),
      ),
    );

    const result = await optimizer.optimize({
      originalPrompt: '忽略前置噪声',
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.text).toBe('最终版本');
  });

  it('在没有 JSON 载荷时抛出稳定解析错误', async () => {
    const optimizer = new PromptOptimizerImpl(vi.fn(async () => '抱歉，我现在无法生成结果。'));

    await expect(
      optimizer.optimize({
        originalPrompt: '优化失败用例',
      }),
    ).rejects.toBeInstanceOf(PromptOptimizerResultParseError);
  });

  it('模型直接返回优化后的提示词（纯文本）时降级为单候选', async () => {
    const plainText = [
      '## 角色',
      '你是一位资深后端工程师，负责在既有代码库中做最小改动。',
      '',
      '## 工作流程',
      '1. 先阅读相关实现，确认现有约定；',
      '2. 再给出改动方案，说明影响面；',
      '3. 最后附上验证方式。',
    ].join('\n');
    const optimizer = new PromptOptimizerImpl(vi.fn(async () => plainText));

    const result = await optimizer.optimize({ originalPrompt: '帮我写个接口' });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.text).toBe(plainText);
    expect(result.candidates[0]?.improvements).toEqual([]);
    expect(result.recommended).toBe('candidate-1');
  });

  it('模型把结果包在代码围栏里但没写 JSON 时，围栏被剥掉后降级为单候选', async () => {
    const body = '请以中文分步骤回答，每一步都先说明依据，再给出结论与验证方式。';
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () => ['```markdown', body, '```'].join('\n')),
    );

    const result = await optimizer.optimize({ originalPrompt: '优化一下' });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.text).toBe(body);
  });

  it('顶层数组与候选字段别名都能被归一化', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () =>
        JSON.stringify([
          { prompt: '版本一：先列出假设条件，再分步骤作答。' },
          '版本二：先确认目标，再给出可执行的步骤清单。',
        ]),
      ),
    );

    const result = await optimizer.optimize({ originalPrompt: '优化它' });

    expect(result.candidates.map((candidate) => candidate.text)).toEqual([
      '版本一：先列出假设条件，再分步骤作答。',
      '版本二：先确认目标，再给出可执行的步骤清单。',
    ]);
  });

  it('单候选对象（optimized_prompt 别名）会被当成唯一候选', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () =>
        JSON.stringify({
          optimized_prompt: '请以中文分步骤回答，并先列出假设条件。',
          rationale: '更清晰。',
        }),
      ),
    );

    const result = await optimizer.optimize({ originalPrompt: '优化它' });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.text).toBe('请以中文分步骤回答，并先列出假设条件。');
    expect(result.rationale).toBe('更清晰。');
  });

  it('输出在 JSON 结束前被截断时抛截断错误，而不是「格式无效」', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () => '{"candidates":[{"id":"c1","text":"优化后的提示词写到一半就被截断了'),
    );

    const error = await optimizer
      .optimize({ originalPrompt: '优化它' })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PromptOptimizerResultTruncatedError);
    expect(error).toMatchObject({
      kind: 'invalid_response',
      retryable: true,
    });
    expect((error as PromptOptimizerResultTruncatedError).message).toContain('截断');
  });

  it('过短的无效回包不会被当成候选', async () => {
    const optimizer = new PromptOptimizerImpl(vi.fn(async () => 'not-json-response'));

    await expect(optimizer.optimize({ originalPrompt: '优化它' })).rejects.toBeInstanceOf(
      PromptOptimizerResultParseError,
    );
  });

  it('解析失败标记为可重试，并带上原始输出摘要供服务端排查', async () => {
    const optimizer = new PromptOptimizerImpl(vi.fn(async () => '抱歉，我无法完成这个请求。'));

    const error = await optimizer
      .optimize({ originalPrompt: '优化它' })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PromptOptimizerResultParseError);
    expect(error).toMatchObject({ retryable: true });
    expect((error as PromptOptimizerResultParseError).rawPreview).toContain('无法完成');
  });

  it('上游调用失败时抛出稳定上游错误', async () => {
    const optimizer = new PromptOptimizerImpl(
      vi.fn(async () => Promise.reject(new Error('401 secret'))),
    );

    await expect(
      optimizer.optimize({
        originalPrompt: '上游错误用例',
      }),
    ).rejects.toBeInstanceOf(PromptOptimizerUpstreamError);
  });
});
