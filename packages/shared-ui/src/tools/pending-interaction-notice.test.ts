import { describe, expect, it } from 'vitest';
import { isPendingInteractionNoticeOutput } from './pending-interaction-notice.js';

describe('pending interaction notice', () => {
  it('recognises question / plan approval flow notices', () => {
    expect(
      isPendingInteractionNoticeOutput(
        'Question request b4c2ae33-7d28-4fe7-bfd5-11fe3af547bf has been created. Ask the user to answer it, then resume the session.',
      ),
    ).toBe(true);
    expect(
      isPendingInteractionNoticeOutput(
        'Question request b4c2ae33-7d28-4fe7-bfd5-11fe3af547bf is still pending. Ask the user to answer it, then resume the session.',
      ),
    ).toBe(true);
    expect(
      isPendingInteractionNoticeOutput(
        'Plan approval request p-1 has been created. Ask the user to answer it, then resume the session.',
      ),
    ).toBe(true);
  });

  it('recognises tool approval flow notices (new wording and legacy)', () => {
    expect(
      isPendingInteractionNoticeOutput(
        'Tool "bash" requires approval before it can run. Permission request r-1 has been created. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.',
      ),
    ).toBe(true);
    expect(
      isPendingInteractionNoticeOutput(
        'Tool "bash" is waiting for approval. Permission request r-1 is still pending. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.',
      ),
    ).toBe(true);
    expect(
      isPendingInteractionNoticeOutput(
        'Tool "bash" requires approval before it can run. Permission request r-1 has been created. Ask the user to approve it, then retry.',
      ),
    ).toBe(true);
    expect(
      isPendingInteractionNoticeOutput(
        'Tool "bash" is waiting for approval. Permission request r-1 is still pending. Ask the user to approve it, then retry.',
      ),
    ).toBe(true);
  });

  it('unwraps the stored `{ output }` envelope', () => {
    expect(
      isPendingInteractionNoticeOutput({
        output:
          'Question request q-1 has been created. Ask the user to answer it, then resume the session.',
      }),
    ).toBe(true);
  });

  it('recognises the structured run_code envelope (calls[].status === "pending")', () => {
    // 网关 `handlers/code.ts` 撞审批时的真实形状：整份 output 是对象，文案判据永远不命中。
    expect(
      isPendingInteractionNoticeOutput({
        ok: false,
        result: { error: 'bash 需要用户批准，run_code 已暂停。' },
        logs: [],
        calls: [
          { tool: 'glob', status: 'completed', isError: false, preview: 'a.ts' },
          { tool: 'bash', status: 'pending', isError: true, preview: '等待用户批准。' },
        ],
        failure: { kind: 'pending-approval', message: 'bash 需要用户批准，run_code 已暂停。' },
      }),
    ).toBe(true);
  });

  it('recognises the structured batch envelope (results[].status === "pending")', () => {
    expect(
      isPendingInteractionNoticeOutput({
        results: [
          { tool: 'read', status: 'completed', isError: false, output: 'x' },
          { tool: 'write', status: 'pending', isError: true, output: '等待用户批准。' },
        ],
        total: 2,
      }),
    ).toBe(true);
  });

  it('recognises failure.kind === "pending-approval" even without a pending sub-call', () => {
    expect(
      isPendingInteractionNoticeOutput({
        ok: false,
        calls: [],
        failure: { kind: 'pending-approval', message: '停在等批准' },
      }),
    ).toBe(true);
  });

  it('does not treat a fully completed structured envelope as pending', () => {
    // 全部子调用已完成 / 失败的 run_code 结论不是「等待交互」，仍走正常结论渲染。
    expect(
      isPendingInteractionNoticeOutput({
        ok: true,
        result: { files: ['a.ts'] },
        calls: [
          { tool: 'glob', status: 'completed', isError: false, preview: 'a.ts' },
          { tool: 'read', status: 'error', isError: true, preview: 'ENOENT' },
        ],
      }),
    ).toBe(false);
    expect(
      isPendingInteractionNoticeOutput({
        ok: false,
        calls: [{ tool: 'bash', status: 'error', isError: true, preview: 'exit 1' }],
        failure: { kind: 'exception', message: 'boom' },
      }),
    ).toBe(false);
  });

  it('does not treat real failures as pending interaction', () => {
    // question 工具入参 schema 校验失败——同样 is_error，但这是真失败。
    expect(
      isPendingInteractionNoticeOutput(
        'Tool input validation failed for "question": questions: Required (at least one question)',
      ),
    ).toBe(false);
    expect(
      isPendingInteractionNoticeOutput(
        'Access denied: file "/repo/.env" is protected by agentignore rules.',
      ),
    ).toBe(false);
    // 只出现关键词不能被当成流程提示。
    expect(isPendingInteractionNoticeOutput('Question request queue drained.')).toBe(false);
    expect(isPendingInteractionNoticeOutput('')).toBe(false);
    expect(isPendingInteractionNoticeOutput(null)).toBe(false);
    expect(isPendingInteractionNoticeOutput(undefined)).toBe(false);
    expect(isPendingInteractionNoticeOutput({})).toBe(false);
  });
});
