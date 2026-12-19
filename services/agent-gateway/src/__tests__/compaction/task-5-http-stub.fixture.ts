import { createServer, type Server } from 'node:http';

export type HttpStubResponse = {
  readonly body: string;
  readonly contentType?: string;
  readonly onRequest?: (body: string) => void;
  readonly keepOpen?: boolean;
  readonly onResponseStarted?: () => void;
  readonly onResponseClosed?: () => void;
  readonly status: number;
};

export type UsageFixture = {
  readonly completionTokens: number;
  readonly promptTokens: number;
};

export type HttpSseStub = {
  readonly baseUrl: string;
  readonly requests: string[];
  enqueue(response: HttpStubResponse): void;
  close(): Promise<void>;
};

export function createSseBody(text: string, usage?: UsageFixture): string {
  const frames = [
    {
      id: 'task-5-chat-completion',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: text },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'task-5-chat-completion',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...(usage
        ? {
            usage: {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.promptTokens + usage.completionTokens,
            },
          }
        : {}),
    },
  ];

  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;
}

export function createCompactionSummary(text: string): string {
  return `## 主要请求与意图\n${text}`;
}

export function createAnthropicSseBody(id: string, text: string, usage: UsageFixture): string {
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'task-5-http-model',
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: usage.promptTokens, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: usage.completionTokens },
    },
    { type: 'message_stop' },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

export function createResponsesSseBody(id: string, text: string, usage: UsageFixture): string {
  const itemId = `msg_${id}`;
  const frames = [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress' },
    },
    {
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.completed',
      response: {
        id: `resp_${id}`,
        status: 'completed',
        output: [],
        usage: {
          input_tokens: usage.promptTokens,
          output_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens,
        },
      },
    },
  ];
  return frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

export async function startHttpSseStub(): Promise<HttpSseStub> {
  const responses: HttpStubResponse[] = [];
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
      }
      requests.push(body);
      const next = responses.shift() ?? {
        body: createSseBody('default task-5 response'),
        contentType: 'text/event-stream',
        status: 200,
      };
      next.onRequest?.(body);
      response.writeHead(next.status, {
        'Content-Type': next.contentType ?? 'application/json',
        'Cache-Control': 'no-cache',
      });
      if (next.onResponseClosed) response.once('close', next.onResponseClosed);
      if (next.keepOpen) {
        response.write(next.body);
      } else {
        response.end(next.body);
      }
      next.onResponseStarted?.();
    })().catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error), { cause: error }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('HTTP stub 未分配 TCP 端口');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    enqueue: (response) => {
      responses.push(response);
    },
    close: () => closeServer(server),
  };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}
