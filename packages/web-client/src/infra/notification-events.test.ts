import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNotificationEventsConnection,
  type SessionReviewChangedFrame,
} from './notification-events.js';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly CLOSED = 3;
  static readonly OPEN = 1;

  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = MockWebSocket.OPEN;
  sentPayloads: string[] = [];
  url: string;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }
}

function emitFrame(socket: MockWebSocket, frame: unknown): void {
  socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
}

afterEach(() => {
  MockWebSocket.instances.length = 0;
  vi.unstubAllGlobals();
});

describe('createNotificationEventsConnection · session.review.changed', () => {
  it('转发 session.review.changed 帧（含未识别的 reason）', () => {
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    const onSessionReviewChanged = vi.fn();
    const connection = createNotificationEventsConnection({
      gatewayUrl: 'http://localhost:3000',
      handlers: { onSessionReviewChanged },
      token: 'token-1',
    });

    const socket = MockWebSocket.instances[0];
    expect(socket).toBeTruthy();

    emitFrame(socket!, {
      reason: 'review_decided',
      sessionId: 'session-1',
      timestamp: 1,
      type: 'session.review.changed',
    });
    emitFrame(socket!, {
      reason: 'future_reason',
      sessionId: 'session-2',
      timestamp: 2,
      type: 'session.review.changed',
    });

    expect(onSessionReviewChanged).toHaveBeenCalledTimes(2);
    expect(onSessionReviewChanged.mock.calls[0]?.[0]).toMatchObject<
      Partial<SessionReviewChangedFrame>
    >({
      reason: 'review_decided',
      sessionId: 'session-1',
      type: 'session.review.changed',
    });

    connection.close();
  });

  it('缺少 sessionId 的帧被丢弃，未知 type 不抛错', () => {
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    const onSessionReviewChanged = vi.fn();
    const connection = createNotificationEventsConnection({
      gatewayUrl: 'http://localhost:3000',
      handlers: { onSessionReviewChanged },
      token: 'token-1',
    });

    const socket = MockWebSocket.instances[0];
    emitFrame(socket!, { reason: 'review_decided', type: 'session.review.changed' });
    emitFrame(socket!, { sessionId: 'session-1', type: 'something.else' });

    expect(onSessionReviewChanged).not.toHaveBeenCalled();
    connection.close();
  });
});
