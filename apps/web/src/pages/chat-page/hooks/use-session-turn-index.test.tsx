// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listTurnsMock } = vi.hoisted(() => ({ listTurnsMock: vi.fn() }));

vi.mock('@openAwork/web-client', () => ({
  createSessionsClient: () => ({ listTurns: listTurnsMock }),
}));

import { useSessionTurnIndex } from './use-session-turn-index.js';

interface TurnPage {
  turns: Array<{ messageId: string; ordinal: number; preview: string; createdAt: number }>;
  total: number;
  more: boolean;
  cursor?: string;
}

function page(input: Partial<TurnPage> & Pick<TurnPage, 'turns' | 'total'>): TurnPage {
  return { more: false, ...input };
}

function turn(messageId: string, ordinal: number): TurnPage['turns'][number] {
  return { messageId, ordinal, preview: messageId, createdAt: ordinal * 1000 };
}

function renderIndex(
  input: {
    sessionId?: string | null;
    userMessageCount?: number;
    token?: string | null;
  } = {},
) {
  return renderHook(
    (props: { sessionId: string | null; userMessageCount: number; token: string | null }) =>
      useSessionTurnIndex({
        sessionId: props.sessionId,
        gatewayUrl: 'http://gateway.test',
        token: props.token,
        userMessageCount: props.userMessageCount,
      }),
    {
      initialProps: {
        sessionId: input.sessionId === undefined ? 's1' : input.sessionId,
        userMessageCount: input.userMessageCount ?? 1,
        token: input.token === undefined ? 'token' : input.token,
      },
    },
  );
}

beforeEach(() => {
  listTurnsMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('useSessionTurnIndex', () => {
  it('首屏拉最新页并暴露 total', async () => {
    listTurnsMock.mockResolvedValueOnce(page({ turns: [turn('m1', 1)], total: 1 }));

    const { result } = renderIndex();

    await waitFor(() => expect(result.current.turns).toHaveLength(1));
    expect(result.current.turns[0]?.ordinal).toBe(1);
    expect(result.current.total).toBe(1);
    expect(result.current.hasOlder).toBe(false);
    expect(listTurnsMock).toHaveBeenCalledWith(
      'token',
      's1',
      expect.objectContaining({ limit: 60 }),
    );
  });

  it('loadOlder 把更早一页前插，并更新 hasOlder', async () => {
    listTurnsMock
      .mockResolvedValueOnce(page({ turns: [turn('m2', 2)], total: 2, more: true, cursor: 'c1' }))
      .mockResolvedValueOnce(page({ turns: [turn('m1', 1)], total: 2, more: false }));

    const { result } = renderIndex();

    await waitFor(() => expect(result.current.hasOlder).toBe(true));

    act(() => {
      result.current.loadOlder();
    });

    await waitFor(() => expect(result.current.turns).toHaveLength(2));
    expect(result.current.turns.map((item) => item.messageId)).toEqual(['m1', 'm2']);
    expect(result.current.hasOlder).toBe(false);
    expect(listTurnsMock).toHaveBeenLastCalledWith('token', 's1', {
      before: 'c1',
      limit: 60,
    });
  });

  it('本地 user 消息数增加时重拉最新页（新提问立刻出现在台账）', async () => {
    listTurnsMock
      .mockResolvedValueOnce(page({ turns: [turn('m1', 1)], total: 1 }))
      .mockResolvedValueOnce(page({ turns: [turn('m1', 1), turn('m2', 2)], total: 2 }));

    const { result, rerender } = renderIndex({ userMessageCount: 1 });
    await waitFor(() => expect(result.current.turns).toHaveLength(1));

    rerender({ sessionId: 's1', userMessageCount: 2, token: 'token' });

    await waitFor(() => expect(result.current.turns).toHaveLength(2));
    expect(result.current.turns.map((item) => item.messageId)).toEqual(['m1', 'm2']);
    expect(result.current.total).toBe(2);
  });

  it('拉取失败降级为空台账，不抛错也不影响后续重拉', async () => {
    listTurnsMock.mockRejectedValueOnce(new Error('boom'));

    const { result } = renderIndex();

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.turns).toEqual([]);
    expect(result.current.total).toBe(0);
  });

  it('没有会话 / token 时不发请求且清空', async () => {
    listTurnsMock.mockResolvedValueOnce(page({ turns: [turn('m1', 1)], total: 1 }));
    const { result, rerender } = renderIndex();
    await waitFor(() => expect(result.current.turns).toHaveLength(1));

    rerender({ sessionId: null, userMessageCount: 1, token: 'token' });

    expect(listTurnsMock).toHaveBeenCalledTimes(1);
    expect(result.current.turns).toEqual([]);
    expect(result.current.total).toBe(0);
  });
});
