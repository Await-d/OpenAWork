import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const MODEL_ID = 'chat-e2e-model';
export const TOOL_CALL_ID = 'call_web_approval';
export const MARKER_CONTENT = 'approved by the browser\n';

export interface Scenario {
  prompt: string;
  first: string;
  last: string;
  markerPath?: string;
}

interface UpstreamMessage {
  role?: string;
  content?: string | { text?: string }[];
  tool_call_id?: string;
}

function messageText(message: UpstreamMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? '').join('');
}

function frame(res: ServerResponse, delta: object, finishReason: string | null = null) {
  const chunk = {
    id: 'chatcmpl-e2e',
    object: 'chat.completion.chunk',
    model: MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function finish(res: ServerResponse, reason: 'stop' | 'tool_calls') {
  frame(res, {}, reason);
  res.end('data: [DONE]\n\n');
}

export async function startScriptedModel() {
  let active: (Scenario & { release: Promise<void> }) | undefined;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages?: UpstreamMessage[];
        stream?: boolean;
        tools?: { function?: { name?: string } }[];
      };
      const scenario = active;
      const messages = body.messages ?? [];
      const isScenario =
        scenario &&
        messages.some(
          (message) => message.role === 'user' && messageText(message).trim() === scenario.prompt,
        );
      // 标题等旁路请求不能推进主用例的屏障。
      if (!isScenario || !body.stream || (scenario.markerPath && !body.tools?.length)) {
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          frame(res, { content: '测试会话' });
          finish(res, 'stop');
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              id: 'chatcmpl-e2e-title',
              model: MODEL_ID,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: '测试会话' },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
        }
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (
        messages.some((message) => message.role === 'tool' && message.tool_call_id === TOOL_CALL_ID)
      ) {
        frame(res, { content: scenario.last });
        finish(res, 'stop');
        return;
      }
      frame(res, { content: scenario.first });
      await scenario.release;
      if (res.destroyed) return;
      if (scenario.markerPath) {
        frame(res, {
          tool_calls: [
            {
              index: 0,
              id: TOOL_CALL_ID,
              type: 'function',
              function: {
                name: 'write',
                arguments: JSON.stringify({ path: scenario.markerPath, content: MARKER_CONTENT }),
              },
            },
          ],
        });
        finish(res, 'tool_calls');
      } else {
        frame(res, { content: scenario.last });
        finish(res, 'stop');
      }
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end('Invalid test model request');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    stage(scenario: Scenario) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      active = { ...scenario, release: promise };
      return resolve;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
