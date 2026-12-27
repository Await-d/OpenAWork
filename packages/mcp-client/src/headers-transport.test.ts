import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPClientAdapterImpl } from './adapter.js';

const capture = vi.hoisted(() => ({
  streamable: [] as unknown[],
  sse: [] as unknown[],
  failFirstConnect: false,
}));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    async connect(): Promise<void> {
      if (capture.failFirstConnect) {
        capture.failFirstConnect = false;
        throw new Error('streamable unsupported');
      }
    }
    async close(): Promise<void> {}
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(_url: URL, options?: unknown) {
      capture.streamable.push(options);
    }
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({
  SSEClientTransport: class {
    constructor(_url: URL, options?: unknown) {
      capture.sse.push(options);
    }
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    constructor(_options: unknown) {}
  },
}));

afterEach(() => {
  capture.streamable.length = 0;
  capture.sse.length = 0;
  capture.failFirstConnect = false;
  vi.unstubAllEnvs();
});

describe('MCP HTTP transport headers', () => {
  it('把配置的 headers 通过 requestInit 传给 StreamableHTTP 传输', async () => {
    await new MCPClientAdapterImpl().connect({
      id: 'ailinkmarket',
      transport: 'sse',
      url: 'https://www.awitk.cn/api/mcp',
      headers: { Authorization: 'Bearer token-123' },
    });

    expect(capture.streamable).toHaveLength(1);
    expect(capture.streamable[0]).toEqual({
      requestInit: { headers: { Authorization: 'Bearer token-123' } },
    });
    expect(capture.sse).toHaveLength(0);
  });

  it('回退到 SSE 传输时同样带 headers', async () => {
    capture.failFirstConnect = true;

    await new MCPClientAdapterImpl().connect({
      id: 'legacy-sse',
      transport: 'sse',
      url: 'https://example.test/sse',
      headers: { 'x-api-key': 'abc' },
    });

    expect(capture.streamable).toHaveLength(1);
    expect(capture.sse).toHaveLength(1);
    expect(capture.sse[0]).toEqual({ requestInit: { headers: { 'x-api-key': 'abc' } } });
  });

  it('无 headers 且无 authProvider 时 transport 选项保持 undefined', async () => {
    await new MCPClientAdapterImpl().connect({
      id: 'plain',
      transport: 'sse',
      url: 'https://example.test/mcp',
    });

    expect(capture.streamable[0]).toBeUndefined();
  });

  it('headers 值里的环境变量占位符在传给 transport 前展开', async () => {
    vi.stubEnv('AILM_TOKEN', 'expanded-token');

    await new MCPClientAdapterImpl().connect({
      id: 'env-header',
      transport: 'sse',
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer $AILM_TOKEN' },
    });

    expect(capture.streamable[0]).toEqual({
      requestInit: { headers: { Authorization: 'Bearer expanded-token' } },
    });
  });
});
