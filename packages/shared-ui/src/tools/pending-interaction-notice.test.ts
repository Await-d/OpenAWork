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

  it('recognises tool approval flow notices', () => {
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
