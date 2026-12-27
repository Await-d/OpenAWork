import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { Effect, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { describe, expect, it } from 'vitest';
import {
  buildNativeModel,
  type UpstreamProtocolKind,
} from '../../v2-runtime/upstream/native-model.js';
import type { ExtendedThinkingConfig } from '../../v2-runtime/upstream/provider-options.js';
import { runUpstreamStream } from '../../v2-runtime/upstream/stream-runner.js';

const thinking = {
  config: { type: 'enabled', budgetTokens: 16_384 },
  effort: 'high',
  providerType: 'openai',
  supportsThinking: true,
} satisfies ExtendedThinkingConfig;

const writeResponsesStream = (response: ServerResponse): void => {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const writeEvent = (type: string, body: Readonly<Record<string, unknown>>): void => {
    response.write(`event: ${type}\n`);
    response.write(`data: ${JSON.stringify({ type, ...body })}\n\n`);
  };
  writeEvent('response.output_item.added', {
    output_index: 0,
    item: { id: 'message-fixture', type: 'message', role: 'assistant', status: 'in_progress' },
  });
  writeEvent('response.content_part.added', {
    item_id: 'message-fixture',
    output_index: 0,
    content_index: 0,
    part: { type: 'output_text', text: '', annotations: [] },
  });
  writeEvent('response.output_text.delta', {
    item_id: 'message-fixture',
    output_index: 0,
    content_index: 0,
    delta: 'fixture-ok',
  });
  writeEvent('response.completed', {
    response: {
      id: 'response-fixture',
      status: 'completed',
      service_tier: 'priority',
      output: [],
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
  });
  response.end();
};

const writeChatCompletionsStream = (response: ServerResponse): void => {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.write(
    `data: ${JSON.stringify({
      id: 'chat-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      service_tier: 'priority',
      model: 'gpt-5.4',
      choices: [
        { index: 0, delta: { role: 'assistant', content: 'fixture-ok' }, finish_reason: null },
      ],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: 'chat-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-5.4',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      service_tier: 'priority',
    })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
};

const expectedPath = (protocol: UpstreamProtocolKind): string =>
  protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions';

describe('OpenAI Chat 上游断流恢复', () => {
  it.each([
    { reasoningStarted: false, expectedAttempts: 2 },
    { reasoningStarted: true, expectedAttempts: 2 },
  ])(
    '收到中断错误帧后自动重试（已输出思考：$reasoningStarted）',
    async ({ reasoningStarted, expectedAttempts }) => {
      let attempts = 0;
      const server = createServer((request, response) => {
        request.resume();
        if (++attempts > 1) {
          writeChatCompletionsStream(response);
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (reasoningStarted) {
          response.write(
            'data: {"choices":[{"index":0,"delta":{"reasoning_content":"partial"}}]}\n\n',
          );
        }
        // 上游保留连接，不发送 [DONE]，让测试覆盖真实 HTTP body 的收尾。
        response.write(
          'data: {"error":{"type":"upstream_error","message":"Upstream response stream was interrupted"}}\n\n',
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          throw new Error('local upstream fixture did not expose a TCP port');
        }
        const model = buildNativeModel({
          providerType: 'custom',
          upstreamProtocol: 'chat_completions',
          apiKey: 'fixture-key',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
          allowInsecureLocalhost: true,
          model: 'gpt-5.4',
        });
        const chunks = await Effect.runPromise(
          runUpstreamStream({
            model,
            messages: [OpenCodeLLM.Message.user('ping')],
            maxRetries: 1,
            retryIntervalMs: 0,
          }).pipe(Stream.runCollect, Effect.timeout('10 seconds')),
        );
        expect(attempts).toBe(expectedAttempts);
        expect(chunks.filter((chunk) => chunk.type === 'thinking_delta')).toHaveLength(
          reasoningStarted ? 1 : 0,
        );
        expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
        expect(chunks.at(-1)).toMatchObject({ type: 'done', stopReason: 'end_turn' });
      } finally {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    },
  );

  it('流内 504 错误帧发生在工具入参流到一半时：丢弃半截入参并自动重试', async () => {
    let attempts = 0;
    const server = createServer((request, response) => {
      request.resume();
      if (++attempts > 1) {
        writeChatCompletionsStream(response);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // 现场形态：工具入参流到一半（`tool-input-delta` 之后）中转超时，
      // 流内 error 帧报 504。半截入参不能流给下游，重试时整段丢弃。
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'bash', arguments: '{"cmd":' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          error: { code: 504, message: '上游流式响应长时间无数据返回，已终止本次请求' },
        })}\n\n`,
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('local upstream fixture did not expose a TCP port');
      }
      const model = buildNativeModel({
        providerType: 'custom',
        upstreamProtocol: 'chat_completions',
        apiKey: 'fixture-key',
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        allowInsecureLocalhost: true,
        model: 'gpt-5.4',
      });
      const chunks = await Effect.runPromise(
        runUpstreamStream({
          model,
          messages: [OpenCodeLLM.Message.user('ping')],
          maxRetries: 1,
          retryIntervalMs: 0,
        }).pipe(Stream.runCollect, Effect.timeout('10 seconds')),
      );
      expect(attempts).toBe(2);
      expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
      expect(
        chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-1'),
      ).toBe(false);
      expect(chunks.at(-1)).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
});

describe('OpenAI upstream parameter forwarding', () => {
  it.each([
    { providerType: 'openai', upstreamProtocol: 'responses' },
    { providerType: 'openai', upstreamProtocol: 'chat_completions' },
    { providerType: 'azure', upstreamProtocol: 'chat_completions' },
    { providerType: 'custom', upstreamProtocol: 'responses' },
    { providerType: 'custom', upstreamProtocol: 'chat_completions' },
  ] as const)(
    'sends Fast tier and reasoning effort to the $upstreamProtocol endpoint for $providerType',
    async ({ providerType, upstreamProtocol }) => {
      let requestPath: string | undefined;
      let requestBody: string | undefined;
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.once('end', () => {
          requestPath = request.url;
          requestBody = Buffer.concat(chunks).toString('utf8');
          if (upstreamProtocol === 'responses') {
            writeResponsesStream(response);
            return;
          }
          writeChatCompletionsStream(response);
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();

      if (address === null || typeof address === 'string') {
        server.close();
        throw new Error('local upstream fixture did not expose a TCP port');
      }

      try {
        let finishInfo: unknown;
        let diagnostics: unknown;
        const model = buildNativeModel({
          providerType,
          upstreamProtocol,
          apiKey: 'fixture-key',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
          allowInsecureLocalhost: true,
          model: 'gpt-5.4',
        });
        const chunks = Array.from(
          await Effect.runPromise(
            Stream.runCollect(
              runUpstreamStream({
                model,
                modelId: 'gpt-5.4',
                messages: [OpenCodeLLM.Message.user('ping')],
                sessionId: 'session-cache-fixture',
                providerType,
                upstreamProtocol,
                openaiFastMode: true,
                thinking,
                onFinish: (info) => {
                  finishInfo = info;
                },
                onDiagnostics: (info) => {
                  diagnostics = info;
                },
              }),
            ),
          ),
        );

        expect(chunks.some((chunk) => chunk.type === 'text_delta')).toBe(true);
        expect(finishInfo).toMatchObject({
          providerMetadata: { openai: { serviceTier: 'priority' } },
        });
        expect(diagnostics).toMatchObject({ openaiServiceTier: 'priority' });
        expect(requestPath).toBe(expectedPath(upstreamProtocol));
        expect(JSON.parse(requestBody ?? 'null')).toMatchObject({
          model: 'gpt-5.4',
          service_tier: 'priority',
          ...(upstreamProtocol === 'responses'
            ? { reasoning: { effort: 'high' } }
            : { reasoning_effort: 'high' }),
        });
        expect(JSON.parse(requestBody ?? 'null')).not.toHaveProperty('openaiFastMode');
        expect(JSON.parse(requestBody ?? 'null')).not.toHaveProperty('fast');
        // Responses uses request-level affinity; Chat enables it only for
        // providers whose endpoint compatibility explicitly supports the field.
        if (
          upstreamProtocol === 'responses' ||
          providerType === 'openai' ||
          providerType === 'azure'
        ) {
          expect(JSON.parse(requestBody ?? 'null')).toMatchObject({
            prompt_cache_key: 'session-cache-fixture',
          });
        } else {
          expect(JSON.parse(requestBody ?? 'null')).not.toHaveProperty('prompt_cache_key');
        }
      } finally {
        const closed = once(server, 'close');
        server.close();
        await closed;
      }
    },
  );
});
