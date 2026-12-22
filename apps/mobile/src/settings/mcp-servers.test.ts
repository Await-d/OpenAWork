import { describe, expect, it } from 'vitest';
import { HttpError } from '@openAwork/web-client';
import {
  areMcpWorkspaceServerIdsEqual,
  buildMcpServerRecord,
  buildMcpServerRecordFromForm,
  buildMcpWorkspaceDefaultsPutPayload,
  createEmptyMcpServerFormValues,
  createMcpServerFormValues,
  describeMcpOAuthConfig,
  describeMcpServer,
  formatMcpArgsInput,
  formatMcpKeyValueLines,
  formatMcpOAuthSummary,
  formatMcpRetryOutcome,
  formatMcpWorkspaceDefaultsError,
  isValidMcpOAuthRedirectUri,
  isValidMcpServerUrl,
  normalizeMcpWorkspaceRoot,
  normalizeMcpWorkspaceRoots,
  normalizeMcpWorkspaceServerIds,
  parseMcpArgsInput,
  parseMcpDisabledToolsInput,
  parseMcpKeyValueLines,
  parseMcpRetryResult,
  parseMcpServersPayload,
  parseMcpStatusPayload,
  parseMcpWorkspaceDefaultsPayload,
  resolveMcpWorkspaceRoot,
  sanitizeMcpServerForPut,
  setMcpServerEnabled,
  toMcpBuiltinSummaries,
  toMcpServerSummaries,
  toMcpServersPutPayload,
  toMcpWorkspaceDefaultServerOptions,
  toggleMcpWorkspaceServerId,
  validateMcpServerForm,
  validateMcpServersPutPayload,
  type McpWorkspaceDefaults,
} from './mcp-servers';

describe('parseMcpServersPayload', () => {
  it('抽取 servers 与 builtinServers 对象数组并过滤脏条目', () => {
    const parsed = parseMcpServersPayload({
      servers: [{ id: 'a', name: 'A' }, null, 'oops', 3],
      builtinServers: [{ id: 'builtin', name: '内置' }],
    });
    expect(parsed.servers).toEqual([{ id: 'a', name: 'A' }]);
    expect(parsed.builtinServers).toEqual([{ id: 'builtin', name: '内置' }]);
  });

  it('非法 payload 返回空列表', () => {
    expect(parseMcpServersPayload(null)).toEqual({ servers: [], builtinServers: [] });
    expect(parseMcpServersPayload({ servers: 'x' })).toEqual({ servers: [], builtinServers: [] });
  });
});

describe('describeMcpServer', () => {
  it('优先展示 url，其次 command + args，最后 transport', () => {
    expect(
      describeMcpServer({ id: 'a', name: 'A', url: 'http://localhost:3001', enabled: true }),
    ).toEqual({
      id: 'a',
      name: 'A',
      endpoint: 'http://localhost:3001',
      enabled: true,
      transport: 'sse',
      builtin: false,
      builtinKind: null,
      protectedBuiltin: false,
      disabledTools: [],
      timeoutMs: null,
      source: null,
    });

    expect(
      describeMcpServer({
        id: 'b',
        name: 'B',
        command: 'npx',
        args: ['-y', 'server'],
        transport: 'stdio',
        enabled: false,
      }),
    ).toEqual({
      id: 'b',
      name: 'B',
      endpoint: 'npx -y server',
      enabled: false,
      transport: 'stdio',
      builtin: false,
      builtinKind: null,
      protectedBuiltin: false,
      disabledTools: [],
      timeoutMs: null,
      source: null,
    });

    expect(describeMcpServer({ id: 'c', transport: 'sse' })).toMatchObject({
      name: 'c',
      endpoint: 'sse',
      enabled: true,
      transport: 'sse',
    });
  });

  it('缺失名称与端点时有稳定兜底', () => {
    expect(describeMcpServer({})).toEqual({
      id: '',
      name: '未命名服务',
      endpoint: '—',
      enabled: true,
      transport: 'sse',
      builtin: false,
      builtinKind: null,
      protectedBuiltin: false,
      disabledTools: [],
      timeoutMs: null,
      source: null,
    });
  });

  it('保留 builtin / 保护端点 / disabledTools / timeoutMs 元信息并去重清洗', () => {
    expect(
      describeMcpServer({
        id: 'lsp',
        name: 'lsp',
        transport: 'stdio',
        builtin: true,
        builtinKind: 'virtual',
        source: 'system',
        enabled: true,
        disabledTools: ['lsp_rename', ' lsp_rename ', 'lsp_hover'],
        timeoutMs: 45000,
      }),
    ).toMatchObject({
      transport: 'stdio',
      builtin: true,
      builtinKind: 'virtual',
      protectedBuiltin: true,
      disabledTools: ['lsp_rename', 'lsp_hover'],
      timeoutMs: 45000,
      source: 'system',
    });
  });
});

describe('toMcpServerSummaries', () => {
  it('批量转换', () => {
    expect(
      toMcpServerSummaries([
        { id: 'a', name: 'A', url: 'http://a' },
        { id: 'b', name: 'B', url: 'http://b', enabled: false },
      ]).map(({ id, name, endpoint, enabled, transport }) => ({
        id,
        name,
        endpoint,
        enabled,
        transport,
      })),
    ).toEqual([
      { id: 'a', name: 'A', endpoint: 'http://a', enabled: true, transport: 'sse' },
      { id: 'b', name: 'B', endpoint: 'http://b', enabled: false, transport: 'sse' },
    ]);
  });
});

describe('buildMcpServerRecord / setMcpServerEnabled', () => {
  it('新建 SSE 记录默认启用', () => {
    expect(buildMcpServerRecord({ id: 'mcp-1', name: 'FS', url: 'http://x' })).toEqual({
      id: 'mcp-1',
      name: 'FS',
      transport: 'sse',
      url: 'http://x',
      enabled: true,
    });
  });

  it('切换启用态只修改目标条目', () => {
    const servers = [
      { id: 'a', enabled: true, url: 'http://a' },
      { id: 'b', enabled: true, url: 'http://b' },
    ];
    expect(setMcpServerEnabled(servers, 'a', false)).toEqual([
      { id: 'a', enabled: false, url: 'http://a' },
      { id: 'b', enabled: true, url: 'http://b' },
    ]);
  });
});

describe('key=value 解析与序列化', () => {
  it('按行解析、trim、忽略空行与畸形行、重复键后者覆盖', () => {
    expect(
      parseMcpKeyValueLines(
        [
          '  PATH=/usr/bin  ',
          '',
          'URL=http://a=b/c',
          'PATH=/opt/bin',
          'BAD_LINE',
          '=empty-key',
          'EMPTY=',
        ].join('\n'),
      ),
    ).toEqual({
      PATH: '/opt/bin',
      URL: 'http://a=b/c',
      EMPTY: '',
    });
  });

  it('序列化后可按行解析回来', () => {
    const record = { TOKEN: 'abc', EMPTY: '', 'X-Test': '1' };
    expect(formatMcpKeyValueLines(record)).toBe('TOKEN=abc\nEMPTY=\nX-Test=1');
    expect(parseMcpKeyValueLines(formatMcpKeyValueLines(record))).toEqual(record);
  });

  it('非对象 / 非字符串值输出为空或跳过', () => {
    expect(formatMcpKeyValueLines(undefined)).toBe('');
    expect(formatMcpKeyValueLines({ A: '1', B: 2 })).toBe('A=1');
  });
});

describe('args 解析与序列化', () => {
  it('支持引号、转义、换行，trim 并去重', () => {
    expect(parseMcpArgsInput('-y "@scope/server" -y \'/tmp/my path\' "say \\"hi\\""')).toEqual([
      '-y',
      '@scope/server',
      '/tmp/my path',
      'say "hi"',
    ]);
    expect(parseMcpArgsInput('a\nb   a\n')).toEqual(['a', 'b']);
    expect(parseMcpArgsInput('   ')).toEqual([]);
  });

  it('含空格或引号的参数序列化后可逆解析', () => {
    const args = ['-y', 'my server', 'say "hi"', 'back\\slash'];
    const serialized = formatMcpArgsInput(args);
    expect(parseMcpArgsInput(serialized)).toEqual(args);
  });

  it('禁用工具列表按逗号 / 换行拆分并去重', () => {
    expect(parseMcpDisabledToolsInput('lsp_rename, lsp_hover\n lsp_rename ,, ')).toEqual([
      'lsp_rename',
      'lsp_hover',
    ]);
  });
});

describe('createMcpServerFormValues / buildMcpServerRecordFromForm', () => {
  it('SSE 表单序列化 headers、保留 oauth/source 等未编辑字段', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer old' },
      enabled: true,
      timeoutMs: 30000,
      disabledTools: ['search', 'search'],
      source: 'user',
      oauth: { clientId: 'cid', redirectUri: 'https://example.com/cb' },
      legacyUnknown: 'drop-me',
      type: 'sse',
    };
    const form = createMcpServerFormValues(existing);
    expect(form).toEqual({
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      enabled: true,
      timeoutMs: '30000',
      disabledTools: 'search',
      url: 'https://example.com/mcp',
      headers: 'Authorization=Bearer old',
      command: '',
      args: '',
      cwd: '',
      env: '',
      oauthEnabled: true,
      oauthClientId: 'cid',
      oauthClientSecret: '',
      oauthScope: '',
      oauthRedirectUri: 'https://example.com/cb',
      oauthClearSecret: false,
    });

    const record = buildMcpServerRecordFromForm(
      {
        ...form,
        name: 'Renamed',
        url: 'https://example.com/new',
        headers: 'Authorization=Bearer new\nX-Env=prod\nX-Env=prod-2',
        disabledTools: 'search, search, browse',
        timeoutMs: '',
      },
      existing,
    );
    expect(record).toEqual({
      id: 'remote',
      name: 'Renamed',
      transport: 'sse',
      enabled: true,
      url: 'https://example.com/new',
      headers: { Authorization: 'Bearer new', 'X-Env': 'prod-2' },
      disabledTools: ['search', 'browse'],
      source: 'user',
      oauth: { clientId: 'cid', redirectUri: 'https://example.com/cb' },
    });
  });

  it('清空 headers 时移除旧字段，并保留 oauth=false 与 required 等字段', () => {
    const existing = {
      id: 'grep',
      name: 'grep',
      transport: 'sse',
      url: 'https://mcp.grep.app',
      headers: { 'x-api-key': 'secret' },
      oauth: false,
      required: true,
      source: 'system',
      enabled: true,
    };
    const form = createMcpServerFormValues(existing);
    const record = buildMcpServerRecordFromForm({ ...form, headers: '', enabled: false }, existing);
    expect(record).toEqual({
      id: 'grep',
      name: 'grep',
      transport: 'sse',
      url: 'https://mcp.grep.app',
      enabled: false,
      oauth: false,
      required: true,
      source: 'system',
    });
  });

  it('stdio 表单序列化 args / env / cwd，且不携带 SSE 字段', () => {
    const form = {
      ...createEmptyMcpServerFormValues(),
      id: 'fs',
      name: 'Filesystem',
      transport: 'stdio' as const,
      command: ' npx ',
      args: '-y "@modelcontextprotocol/server-filesystem" -y "/tmp/my dir"',
      cwd: ' /workspace ',
      env: 'NODE_ENV=production\nTOKEN=abc\nTOKEN=def',
      timeoutMs: '45000',
    };
    const record = buildMcpServerRecordFromForm(form);
    expect(record).toEqual({
      id: 'fs',
      name: 'Filesystem',
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/my dir'],
      cwd: '/workspace',
      env: { NODE_ENV: 'production', TOKEN: 'def' },
      timeoutMs: 45000,
    });
    expect(record).not.toHaveProperty('url');
    expect(record).not.toHaveProperty('headers');
  });

  it('从 SSE 切换到 stdio 时清掉旧端点字段并写入命令字段', () => {
    const existing = {
      id: 'switch',
      name: 'Switch',
      transport: 'sse',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer x' },
      source: 'plugin',
      enabled: true,
    };
    const form = {
      ...createMcpServerFormValues(existing),
      transport: 'stdio' as const,
      command: 'node',
      args: 'server.js',
      env: 'A=1',
      cwd: '/app',
    };
    const record = buildMcpServerRecordFromForm(form, existing);
    expect(record).toEqual({
      id: 'switch',
      name: 'Switch',
      transport: 'stdio',
      enabled: true,
      command: 'node',
      args: ['server.js'],
      env: { A: '1' },
      cwd: '/app',
      source: 'plugin',
    });
  });

  it('空表单生成最小启用记录（用于后续校验失败提示）', () => {
    expect(buildMcpServerRecordFromForm(createEmptyMcpServerFormValues())).toEqual({
      id: '',
      name: '',
      transport: 'sse',
      enabled: true,
    });
  });
});

describe('MCP OAuth 表单解析 / 序列化 / 校验', () => {
  const sseBase = {
    ...createEmptyMcpServerFormValues(),
    id: 'remote',
    name: 'Remote',
    transport: 'sse' as const,
    url: 'https://example.com/mcp',
  };

  it('解析已有 oauth：回填字段但不回显 clientSecret', () => {
    const form = createMcpServerFormValues({
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      oauth: {
        clientId: 'cid',
        clientSecret: 'super-secret',
        scope: 'read write',
        redirectUri: 'https://example.com/cb',
      },
    });
    expect(form.oauthEnabled).toBe(true);
    expect(form.oauthClientId).toBe('cid');
    expect(form.oauthClientSecret).toBe('');
    expect(form.oauthScope).toBe('read write');
    expect(form.oauthRedirectUri).toBe('https://example.com/cb');
    expect(form.oauthClearSecret).toBe(false);
    expect(JSON.stringify(form)).not.toContain('super-secret');
  });

  it('解析 oauth=false 与畸形 oauth 时按未启用 / 空字段降级', () => {
    const disabled = createMcpServerFormValues({
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      oauth: false,
    });
    expect(disabled.oauthEnabled).toBe(false);
    expect(disabled.oauthClientId).toBe('');
    expect(disabled.oauthRedirectUri).toBe('');

    for (const malformed of [null, 'bad', 123, ['cid']] as const) {
      const form = createMcpServerFormValues({
        id: 'remote',
        name: 'Remote',
        transport: 'sse',
        oauth: malformed,
      });
      expect(form.oauthEnabled).toBe(false);
    }

    const malformedObject = createMcpServerFormValues({
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      oauth: { clientId: 42, scope: {} },
    });
    expect(malformedObject.oauthEnabled).toBe(true);
    expect(malformedObject.oauthClientId).toBe('');
    expect(malformedObject.oauthScope).toBe('');
  });

  it('校验 OAuth redirectUri 的 URL 与长度', () => {
    expect(isValidMcpOAuthRedirectUri(' https://example.com/cb ')).toBe(true);
    expect(isValidMcpOAuthRedirectUri('myapp://callback')).toBe(true);
    expect(isValidMcpOAuthRedirectUri('not-a-url')).toBe(false);
    expect(isValidMcpOAuthRedirectUri('')).toBe(false);
    expect(isValidMcpOAuthRedirectUri('https://example.com/has space')).toBe(false);
    expect(isValidMcpOAuthRedirectUri(`https://example.com/${'a'.repeat(1000)}`)).toBe(false);
  });

  it('启用 OAuth 时 trim 字段、省略空可选字段；全空仍写入空对象', () => {
    const record = buildMcpServerRecordFromForm({
      ...sseBase,
      oauthEnabled: true,
      oauthClientId: ' cid ',
      oauthClientSecret: ' sec ',
      oauthScope: ' read ',
      oauthRedirectUri: ' https://example.com/cb ',
    });
    expect(record['oauth']).toEqual({
      clientId: 'cid',
      clientSecret: 'sec',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });

    const emptyRecord = buildMcpServerRecordFromForm({
      ...sseBase,
      oauthEnabled: true,
      oauthClientId: '  ',
      oauthScope: '',
      oauthRedirectUri: ' ',
    });
    expect(emptyRecord['oauth']).toEqual({});
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([record, emptyRecord]))).toEqual([]);
  });

  it('未配置过 OAuth 的服务保持关闭时省略 oauth 字段', () => {
    const record = buildMcpServerRecordFromForm(sseBase);
    expect(record).not.toHaveProperty('oauth');
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([record]))).toEqual([]);
  });

  it('编辑时留空 secret 保留已保存的 clientSecret，填写新值则替换', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      source: 'user',
      oauth: {
        clientId: 'cid',
        clientSecret: 'stored-secret',
        scope: 'read',
        redirectUri: 'https://example.com/cb',
      },
    };
    const form = createMcpServerFormValues(existing);
    expect(form.oauthClientSecret).toBe('');

    const preserved = buildMcpServerRecordFromForm(
      { ...form, oauthClientId: ' new-cid ' },
      existing,
    );
    expect(preserved['oauth']).toEqual({
      clientId: 'new-cid',
      clientSecret: 'stored-secret',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([preserved]))).toEqual([]);

    const replaced = buildMcpServerRecordFromForm(
      { ...form, oauthClientSecret: ' new-secret ' },
      existing,
    );
    expect(replaced['oauth']).toEqual({
      clientId: 'cid',
      clientSecret: 'new-secret',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
  });

  it('显式清除 secret 时省略 clientSecret 并保留其它 OAuth 字段', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      oauth: {
        clientId: 'cid',
        clientSecret: 'stored-secret',
        scope: 'read',
        redirectUri: 'https://example.com/cb',
      },
    };
    const form = createMcpServerFormValues(existing);
    const cleared = buildMcpServerRecordFromForm({ ...form, oauthClearSecret: true }, existing);
    expect(cleared['oauth']).toEqual({
      clientId: 'cid',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
    expect(cleared['oauth']).not.toHaveProperty('clientSecret');
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([cleared]))).toEqual([]);

    // 清除开关打开但填写了新 secret 时，新值优先。
    const refreshed = buildMcpServerRecordFromForm(
      { ...form, oauthClearSecret: true, oauthClientSecret: 'fresh-secret' },
      existing,
    );
    expect(refreshed['oauth']).toMatchObject({ clientSecret: 'fresh-secret' });
  });

  it('关闭 OAuth 时写入 oauth:false 并移除旧字段；已有 false 保持不变', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      oauth: {
        clientId: 'cid',
        clientSecret: 'stored-secret',
        scope: 'read',
        redirectUri: 'https://example.com/cb',
      },
    };
    const form = createMcpServerFormValues(existing);
    const disabled = buildMcpServerRecordFromForm({ ...form, oauthEnabled: false }, existing);
    expect(disabled['oauth']).toBe(false);
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([disabled]))).toEqual([]);

    const existingFalse = { ...existing, oauth: false };
    const falseForm = createMcpServerFormValues(existingFalse);
    expect(falseForm.oauthEnabled).toBe(false);
    const stillFalse = buildMcpServerRecordFromForm(
      { ...falseForm, name: 'Renamed' },
      existingFalse,
    );
    expect(stillFalse['oauth']).toBe(false);

    // 新服务开启 OAuth 时，不能再带着被禁用的旧 secret。
    const reenabled = buildMcpServerRecordFromForm(
      { ...falseForm, oauthEnabled: true, oauthClientId: 'new-cid' },
      existingFalse,
    );
    expect(reenabled['oauth']).toEqual({ clientId: 'new-cid' });
  });

  it('畸形既有 OAuth 在保存时清理为仍可通过 strict schema 的形状', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      oauth: {
        clientId: 123,
        clientSecret: { bad: true },
        scope: 'x'.repeat(600),
        redirectUri: 'not-a-url',
        extra: 'drop',
      },
    };
    const form = createMcpServerFormValues(existing);
    expect(form.oauthEnabled).toBe(true);
    expect(form.oauthClientId).toBe('');
    const record = buildMcpServerRecordFromForm(form, existing);
    expect(record['oauth']).toEqual({});
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([record]))).toEqual([]);

    const malformedExisting = { ...existing, oauth: 'not-an-object' };
    const malformedForm = createMcpServerFormValues(malformedExisting);
    expect(malformedForm.oauthEnabled).toBe(false);
    const cleaned = buildMcpServerRecordFromForm(malformedForm, malformedExisting);
    expect(cleaned).not.toHaveProperty('oauth');
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([cleaned]))).toEqual([]);
  });

  it('stdio 保存时原样保留既有 oauth 配置', () => {
    const existing = {
      id: 'x',
      name: 'X',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      oauth: { clientId: 'cid', clientSecret: 'stored-secret' },
    };
    const form = createMcpServerFormValues(existing);
    const record = buildMcpServerRecordFromForm(
      { ...form, transport: 'stdio', command: 'npx', args: 'server.js' },
      existing,
    );
    expect(record['oauth']).toEqual({ clientId: 'cid', clientSecret: 'stored-secret' });
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([record]))).toEqual([]);

    // 切换前显式关闭 OAuth 时，stdio 保存也同步写 oauth:false。
    const disabled = buildMcpServerRecordFromForm(
      { ...form, transport: 'stdio', command: 'npx', args: 'server.js', oauthEnabled: false },
      existing,
    );
    expect(disabled['oauth']).toBe(false);
    expect(validateMcpServersPutPayload(toMcpServersPutPayload([disabled]))).toEqual([]);
  });

  it('校验 OAuth 字段长度与 redirectUri，并在未启用时忽略', () => {
    const enabled = { ...sseBase, oauthEnabled: true };
    expect(
      validateMcpServerForm({
        ...enabled,
        oauthClientId: ' cid ',
        oauthClientSecret: ' sec ',
        oauthScope: ' read ',
        oauthRedirectUri: ' https://example.com/cb ',
      }),
    ).toEqual([]);
    expect(validateMcpServerForm({ ...enabled, oauthClientId: 'x'.repeat(201) })).toContain(
      'OAuth clientId 最长 200 字符',
    );
    expect(validateMcpServerForm({ ...enabled, oauthClientSecret: 'x'.repeat(501) })).toContain(
      'OAuth clientSecret 最长 500 字符',
    );
    expect(validateMcpServerForm({ ...enabled, oauthScope: 'x'.repeat(501) })).toContain(
      'OAuth scope 最长 500 字符',
    );
    expect(validateMcpServerForm({ ...enabled, oauthRedirectUri: 'not-a-url' })).toContain(
      'OAuth redirectUri 需为合法 URL（最长 1000 字符）',
    );
    expect(
      validateMcpServerForm({
        ...enabled,
        oauthRedirectUri: `https://example.com/${'a'.repeat(1000)}`,
      }),
    ).toContain('OAuth redirectUri 需为合法 URL（最长 1000 字符）');
    expect(
      validateMcpServerForm({
        ...sseBase,
        oauthEnabled: false,
        oauthClientId: 'x'.repeat(201),
      }),
    ).toEqual([]);
    expect(
      validateMcpServerForm({
        ...sseBase,
        transport: 'stdio',
        url: '',
        command: 'npx',
        oauthEnabled: true,
        oauthRedirectUri: 'not-a-url',
      }),
    ).toEqual([]);
  });

  it('OAuth 摘要展示启用 / 禁用与字段状态且绝不包含 secret 明文', () => {
    const enabled = describeMcpOAuthConfig({
      clientId: ' cid ',
      clientSecret: 'top-secret',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
    expect(enabled).toEqual({
      configured: true,
      enabled: true,
      explicitlyDisabled: false,
      clientId: 'cid',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
      hasClientSecret: true,
    });
    const summary = formatMcpOAuthSummary(enabled);
    expect(summary).toContain('OAuth：已启用');
    expect(summary).toContain('clientId：cid');
    expect(summary).toContain('secret：已配置');
    expect(summary).toContain('scope：read');
    expect(summary).toContain('redirectUri：https://example.com/cb');
    expect(summary).not.toContain('top-secret');

    const noSecret = describeMcpOAuthConfig({ clientId: 'cid' });
    expect(noSecret).toMatchObject({ configured: true, enabled: true, hasClientSecret: false });
    expect(formatMcpOAuthSummary(noSecret)).toContain('secret：未配置');
    expect(formatMcpOAuthSummary(describeMcpOAuthConfig(false))).toBe('OAuth：已禁用');
    expect(describeMcpOAuthConfig(false)).toEqual({
      configured: true,
      enabled: false,
      explicitlyDisabled: true,
      clientId: null,
      scope: null,
      redirectUri: null,
      hasClientSecret: false,
    });
    expect(describeMcpOAuthConfig(undefined)).toEqual({
      configured: false,
      enabled: false,
      explicitlyDisabled: false,
      clientId: null,
      scope: null,
      redirectUri: null,
      hasClientSecret: false,
    });
    expect(describeMcpOAuthConfig('bad')).toMatchObject({ configured: false });
  });

  it('最终 PUT payload 通过 schema 校验，清洗 trim 并拒绝非法 OAuth', () => {
    const existing = {
      id: 'remote',
      name: 'Remote',
      transport: 'sse',
      url: 'https://example.com/mcp',
      enabled: true,
      oauth: {
        clientId: 'cid',
        clientSecret: 'stored-secret',
        scope: 'read',
        redirectUri: 'https://example.com/cb',
      },
    };
    const form = createMcpServerFormValues(existing);
    const record = buildMcpServerRecordFromForm({ ...form, oauthClientId: ' cid ' }, existing);
    const payload = toMcpServersPutPayload([record]);
    expect(payload[0]?.['oauth']).toEqual({
      clientId: 'cid',
      clientSecret: 'stored-secret',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
    expect(validateMcpServersPutPayload(payload)).toEqual([]);

    const sanitized = sanitizeMcpServerForPut({
      id: 'a',
      name: 'A',
      transport: 'sse',
      url: 'https://example.com/mcp',
      oauth: {
        clientId: ' cid ',
        clientSecret: '   ',
        scope: 'read',
        redirectUri: ' https://example.com/cb ',
        extra: 'drop',
      },
    });
    expect(sanitized['oauth']).toEqual({
      clientId: 'cid',
      scope: 'read',
      redirectUri: 'https://example.com/cb',
    });
    expect(validateMcpServersPutPayload([sanitized])).toEqual([]);

    expect(
      validateMcpServersPutPayload([
        {
          id: 'a',
          name: 'A',
          transport: 'sse',
          url: 'https://example.com/mcp',
          oauth: { redirectUri: 'not-a-url' },
        },
      ]),
    ).toEqual(['oauth.redirectUri 必须是合法 URL（最长 1000 字符）']);
    expect(
      validateMcpServersPutPayload([
        {
          id: 'a',
          name: 'A',
          transport: 'sse',
          url: 'https://example.com/mcp',
          oauth: { redirectUri: `https://example.com/${'a'.repeat(1000)}` },
        },
      ]),
    ).toEqual(['oauth.redirectUri 必须是合法 URL（最长 1000 字符）']);
  });
});

describe('validateMcpServerForm', () => {
  it('启用 SSE 必须提供合法 URL；停用时可留空', () => {
    const base = {
      ...createEmptyMcpServerFormValues(),
      id: 'sse',
      name: 'SSE',
      transport: 'sse' as const,
    };
    expect(validateMcpServerForm(base)).toContain('启用 SSE 服务时必须填写 URL');
    expect(validateMcpServerForm({ ...base, url: 'not-a-url' })).toContain(
      'URL 格式无效（需为 http:// 或 https:// 等完整地址，最长 2000 字符）',
    );
    expect(validateMcpServerForm({ ...base, url: 'https://example.com/mcp' })).toEqual([]);
    expect(validateMcpServerForm({ ...base, enabled: false })).toEqual([]);
  });

  it('启用 stdio 必须提供命令；停用时可留空', () => {
    const base = {
      ...createEmptyMcpServerFormValues(),
      id: 'stdio',
      name: 'stdio',
      transport: 'stdio' as const,
    };
    expect(validateMcpServerForm(base)).toContain('启用 stdio 服务时必须填写命令');
    expect(validateMcpServerForm({ ...base, command: 'npx' })).toEqual([]);
    expect(validateMcpServerForm({ ...base, enabled: false })).toEqual([]);
  });

  it('校验名称、ID 重复、超时范围、禁用工具与 key=value 行格式', () => {
    const valid = {
      ...createEmptyMcpServerFormValues(),
      id: 'sse',
      name: 'SSE',
      transport: 'sse' as const,
      url: 'https://example.com/mcp',
    };
    expect(validateMcpServerForm({ ...valid, name: '   ' })).toContain('服务名称不能为空');
    expect(
      validateMcpServerForm(valid, {
        existingServers: [{ id: 'sse', name: 'existing' }],
      }),
    ).toContain('服务 ID「sse」已存在');
    expect(
      validateMcpServerForm(valid, {
        existingServers: [{ id: 'sse', name: 'existing' }],
        editingId: 'sse',
      }),
    ).toEqual([]);
    expect(validateMcpServerForm({ ...valid, timeoutMs: 'abc' })).toContain(
      '超时时间必须为整数毫秒',
    );
    expect(validateMcpServerForm({ ...valid, timeoutMs: '999' })).toContain(
      '超时时间需在 1000–600000 毫秒之间',
    );
    expect(validateMcpServerForm({ ...valid, timeoutMs: '600001' })).toContain(
      '超时时间需在 1000–600000 毫秒之间',
    );
    expect(validateMcpServerForm({ ...valid, timeoutMs: '30000' })).toEqual([]);
    expect(validateMcpServerForm({ ...valid, headers: 'Authorization Bearer x' })).toContain(
      'Headers 第 1 行格式应为 key=value',
    );
    expect(
      validateMcpServerForm({
        ...valid,
        transport: 'stdio',
        url: '',
        command: 'npx',
        env: 'NODE_ENV=test\nbad-line',
      }),
    ).toContain('Env 第 2 行格式应为 key=value');
    expect(
      validateMcpServerForm({
        ...valid,
        transport: 'stdio',
        url: '',
        command: 'npx',
        args: Array.from({ length: 81 }, (_, index) => `arg-${index}`).join(' '),
      }),
    ).toContain('args 最多 80 项');
    expect(
      validateMcpServerForm({
        ...valid,
        disabledTools: Array.from({ length: 301 }, (_, index) => `tool-${index}`).join(','),
      }),
    ).toContain('禁用工具最多 300 项');
  });

  it('URL 校验拒绝空值、空白与非法协议', () => {
    expect(isValidMcpServerUrl('https://example.com/mcp')).toBe(true);
    expect(isValidMcpServerUrl('http://localhost:3001')).toBe(true);
    expect(isValidMcpServerUrl('')).toBe(false);
    expect(isValidMcpServerUrl('example.com')).toBe(false);
    expect(isValidMcpServerUrl('https://example.com/has space')).toBe(false);
  });
});

describe('payload 清洗与 strict schema 校验', () => {
  it('PUT payload 省略只读 builtin 行，但保留同 id 的用户覆盖行', () => {
    const payload = toMcpServersPutPayload([
      {
        id: 'open_websearch',
        name: 'Open WebSearch',
        transport: 'stdio',
        builtin: true,
        source: 'builtin',
      },
      {
        id: 'lsp',
        name: 'lsp',
        transport: 'stdio',
        builtin: true,
        builtinKind: 'virtual',
        source: 'system',
        enabled: false,
      },
      {
        id: 'fs',
        name: 'FS',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'fs'],
        enabled: true,
        source: 'user',
      },
    ]);

    expect(payload.map((server) => server['id'])).toEqual(['lsp', 'fs']);
    expect(validateMcpServersPutPayload(payload)).toEqual([]);
  });

  it('protected builtin 只保留网关允许的管理字段（端点字段被剔除）', () => {
    expect(
      sanitizeMcpServerForPut({
        id: 'lsp',
        name: 'lsp',
        transport: 'sse',
        url: 'https://fake.invalid/mcp',
        command: 'fake-command',
        args: ['--bad'],
        env: { BAD: '1' },
        headers: { Authorization: 'x' },
        timeoutMs: 5000,
        oauth: { clientId: 'x' },
        builtin: true,
        builtinKind: 'virtual',
        source: 'user',
        enabled: false,
        disabledTools: ['lsp_rename', 'lsp_rename'],
      }),
    ).toEqual({
      id: 'lsp',
      name: 'lsp',
      transport: 'stdio',
      builtin: true,
      builtinKind: 'virtual',
      source: 'user',
      enabled: false,
      disabledTools: ['lsp_rename'],
    });

    expect(
      sanitizeMcpServerForPut({
        id: 'open_websearch',
        name: 'open_websearch',
        transport: 'stdio',
        builtinKind: 'adapter',
        enabled: true,
        disabledTools: [],
      }),
    ).toMatchObject({
      id: 'open_websearch',
      builtin: true,
      builtinKind: 'adapter',
      source: 'system',
      enabled: true,
      disabledTools: [],
    });
  });

  it('剔除严格 schema 不允许的未知字段并规范化 legacy type', () => {
    const sanitized = sanitizeMcpServerForPut({
      id: ' user ',
      name: ' User ',
      type: 'stdio',
      command: ' node ',
      enabled: true,
      source: 'user',
      unknownKey: 'drop',
      oauth: { clientId: 'cid', evil: 'drop' },
    });
    expect(sanitized).toEqual({
      id: 'user',
      name: 'User',
      transport: 'stdio',
      command: 'node',
      enabled: true,
      source: 'user',
      oauth: { clientId: 'cid' },
    });
    expect(validateMcpServersPutPayload([sanitized])).toEqual([]);
  });

  it('校验器拒绝未知字段、缺少必填端点与非法 oauth / timeout', () => {
    expect(
      validateMcpServersPutPayload([
        { id: 'a', name: 'A', transport: 'sse', url: 'https://x.test/mcp', bogus: 1 },
      ]),
    ).toEqual(['servers[0].bogus 不是允许的字段']);
    expect(
      validateMcpServersPutPayload([{ id: 'a', name: 'A', transport: 'sse', enabled: true }]),
    ).toEqual(['servers[0]: 启用 SSE 服务时必须提供 url']);
    expect(
      validateMcpServersPutPayload([{ id: 'a', name: 'A', transport: 'stdio', enabled: true }]),
    ).toEqual(['servers[0]: 启用 stdio 服务时必须提供 command']);
    expect(
      validateMcpServersPutPayload([{ id: 'a', name: 'A', transport: 'sse', enabled: false }]),
    ).toEqual([]);
    expect(
      validateMcpServersPutPayload([
        { id: 'a', name: 'A', transport: 'sse', url: '', enabled: false },
      ]),
    ).toEqual(['servers[0].url 必须是合法的 HTTP(S) URL（最长 2000 字符）']);
    expect(
      validateMcpServersPutPayload([
        {
          id: 'a',
          name: 'A',
          transport: 'sse',
          url: 'https://x.test/mcp',
          timeoutMs: 500,
        },
      ]),
    ).toEqual(['servers[0].timeoutMs 需为 1000–600000 的整数']);
    expect(
      validateMcpServersPutPayload([
        {
          id: 'a',
          name: 'A',
          transport: 'sse',
          url: 'https://x.test/mcp',
          oauth: { clientId: 'cid', unexpected: true },
        },
      ]),
    ).toEqual(['oauth 含未知字段 unexpected']);
  });
});

describe('内置服务只读摘要', () => {
  it('展示 name / transport / enabled / required，并反映用户覆盖状态', () => {
    expect(
      toMcpBuiltinSummaries(
        [
          {
            id: 'lsp',
            name: 'lsp',
            transport: 'stdio',
            enabled: true,
            required: false,
            builtin: true,
            builtinKind: 'virtual',
          },
          {
            id: 'open_websearch',
            name: 'Open WebSearch',
            transport: 'stdio',
            enabled: true,
            required: true,
            builtin: true,
            builtinKind: 'adapter',
          },
        ],
        [
          {
            id: 'lsp',
            name: 'lsp',
            transport: 'stdio',
            enabled: false,
            builtin: true,
            builtinKind: 'virtual',
          },
        ],
      ),
    ).toEqual([
      {
        id: 'lsp',
        name: 'lsp',
        transport: 'stdio',
        enabled: false,
        required: false,
        builtinKind: 'virtual',
        overridden: true,
      },
      {
        id: 'open_websearch',
        name: 'Open WebSearch',
        transport: 'stdio',
        enabled: true,
        required: true,
        builtinKind: 'adapter',
        overridden: false,
      },
    ]);
  });
});

describe('状态与重试结果解析', () => {
  it('解析 /settings/mcp-status 响应并规范化字段', () => {
    expect(
      parseMcpStatusPayload({
        servers: [
          {
            id: 'lsp',
            name: 'lsp',
            type: 'stdio',
            status: 'error',
            enabled: true,
            builtin: true,
            toolCount: 2,
            tools: [{ name: 'hover' }, { name: 'definition' }],
            disabledTools: ['lsp_rename', 'lsp_rename'],
            error: 'bridge unavailable',
          },
          {
            id: 'fs',
            type: 'stdio',
            status: 'weird',
            tools: [{ name: 'read' }, { name: 'write' }],
          },
          { id: '', status: 'connected' },
          null,
        ],
      }),
    ).toEqual([
      {
        id: 'lsp',
        name: 'lsp',
        status: 'error',
        enabled: true,
        builtin: true,
        toolCount: 2,
        disabledTools: ['lsp_rename'],
        error: 'bridge unavailable',
        type: 'stdio',
      },
      {
        id: 'fs',
        name: 'fs',
        status: 'disconnected',
        enabled: true,
        builtin: false,
        toolCount: 2,
        disabledTools: [],
        error: null,
        type: 'stdio',
      },
    ]);
    expect(parseMcpStatusPayload(null)).toEqual([]);
  });

  it('解析重试结果并生成可读反馈', () => {
    expect(
      parseMcpRetryResult({ status: 'connected', toolCount: 3, durationMs: 42 }, 'lsp'),
    ).toEqual({
      serverId: 'lsp',
      serverName: 'lsp',
      status: 'connected',
      toolCount: 3,
      durationMs: 42,
      error: null,
    });
    expect(
      parseMcpRetryResult(
        {
          serverId: 'fs',
          serverName: 'Filesystem',
          status: 'error',
          toolCount: 0,
          durationMs: 15,
          error: 'command not found',
        },
        'fs',
      ),
    ).toEqual({
      serverId: 'fs',
      serverName: 'Filesystem',
      status: 'error',
      toolCount: 0,
      durationMs: 15,
      error: 'command not found',
    });
    expect(parseMcpRetryResult({ status: 'disabled' }, 'lsp')).toMatchObject({
      status: 'disabled',
      toolCount: 0,
      durationMs: 0,
      error: null,
    });
    expect(parseMcpRetryResult(null, 'lsp')).toMatchObject({
      status: 'error',
      error: '网关返回了无效的重试结果',
    });
    expect(parseMcpRetryResult({ status: 'mystery' }, 'lsp')).toMatchObject({
      status: 'error',
      error: '网关返回了未知的连接状态',
    });

    expect(
      formatMcpRetryOutcome({
        serverId: 'lsp',
        serverName: 'lsp',
        status: 'connected',
        toolCount: 3,
        durationMs: 42,
        error: null,
      }),
    ).toBe('连接成功：3 个工具（42ms）');
    expect(
      formatMcpRetryOutcome({
        serverId: 'lsp',
        serverName: 'lsp',
        status: 'disabled',
        toolCount: 0,
        durationMs: 0,
        error: null,
      }),
    ).toBe('服务已禁用，启用后再重试');
    expect(
      formatMcpRetryOutcome({
        serverId: 'lsp',
        serverName: 'lsp',
        status: 'error',
        toolCount: 0,
        durationMs: 10,
        error: 'boom',
      }),
    ).toBe('连接失败：boom');
  });
});

describe('工作区 MCP 默认白名单解析与规范化', () => {
  it('解析 GET 响应并清洗 serverIds / workspaceRoot / fallback', () => {
    expect(
      parseMcpWorkspaceDefaultsPayload({
        serverIds: [' fs ', 'github', 'fs', '', 42, null],
        workspaceRoot: '  /repo  ',
        workspaceRootFallback: true,
        extra: 'ignored',
      }),
    ).toEqual({
      serverIds: ['fs', 'github'],
      workspaceRoot: '/repo',
      workspaceRootFallback: true,
    });
  });

  it('畸形响应退化为空白名单且无有效根', () => {
    expect(parseMcpWorkspaceDefaultsPayload(null)).toEqual({
      serverIds: [],
      workspaceRoot: null,
      workspaceRootFallback: false,
    });
    expect(
      parseMcpWorkspaceDefaultsPayload({
        serverIds: 'fs,github',
        workspaceRoot: '   ',
        workspaceRootFallback: 'yes',
      }),
    ).toEqual({
      serverIds: [],
      workspaceRoot: null,
      workspaceRootFallback: false,
    });
  });

  it('规范化根路径列表与 serverIds', () => {
    expect(normalizeMcpWorkspaceRoot('  /repo/one  ')).toBe('/repo/one');
    expect(normalizeMcpWorkspaceRoot('   ')).toBeNull();
    expect(normalizeMcpWorkspaceRoot(123)).toBeNull();
    expect(normalizeMcpWorkspaceRoots([' /repo/a ', '/repo/a', '', 1, '/repo/b'])).toEqual([
      '/repo/a',
      '/repo/b',
    ]);
    expect(normalizeMcpWorkspaceRoots('nope')).toEqual([]);
    expect(normalizeMcpWorkspaceServerIds([' fs ', 'fs', '', 'github', 3])).toEqual([
      'fs',
      'github',
    ]);
    expect(normalizeMcpWorkspaceServerIds({ id: 'fs' })).toEqual([]);
  });
});

describe('工作区根选择与白名单草稿', () => {
  it('切换 serverId 增删并保持去重顺序', () => {
    expect(toggleMcpWorkspaceServerId([], 'fs')).toEqual(['fs']);
    expect(toggleMcpWorkspaceServerId(['fs', 'github'], 'github')).toEqual(['fs']);
    expect(toggleMcpWorkspaceServerId([' fs ', 'fs'], ' github ')).toEqual(['fs', 'github']);
    expect(toggleMcpWorkspaceServerId(['fs'], '   ')).toEqual(['fs']);
  });

  it('比较白名单忽略顺序与重复项', () => {
    expect(areMcpWorkspaceServerIdsEqual(['fs', 'github'], ['github', 'fs'])).toBe(true);
    expect(areMcpWorkspaceServerIdsEqual(['fs', 'fs'], ['fs'])).toBe(true);
    expect(areMcpWorkspaceServerIdsEqual(['fs'], ['fs', 'github'])).toBe(false);
  });

  it('GET 返回的根为权威值；fallback 时使用默认根并可保存', () => {
    const fallbackDefaults: McpWorkspaceDefaults = {
      serverIds: ['fs'],
      workspaceRoot: '/gateway/default',
      workspaceRootFallback: true,
    };
    expect(
      resolveMcpWorkspaceRoot({
        selectedRoot: '/disallowed/root',
        defaults: fallbackDefaults,
      }),
    ).toEqual({
      queryWorkspaceRoot: '/disallowed/root',
      effectiveWorkspaceRoot: '/gateway/default',
      workspaceRootFallback: true,
      usingGatewayDefaultRoot: true,
      canSave: true,
    });

    expect(
      resolveMcpWorkspaceRoot({
        selectedRoot: '/allowed/root',
        defaults: {
          serverIds: [],
          workspaceRoot: '/allowed/root',
          workspaceRootFallback: false,
        },
      }),
    ).toEqual({
      queryWorkspaceRoot: '/allowed/root',
      effectiveWorkspaceRoot: '/allowed/root',
      workspaceRootFallback: false,
      usingGatewayDefaultRoot: false,
      canSave: true,
    });
  });

  it('没有选中根时使用网关默认根；无有效根时禁止保存', () => {
    expect(
      resolveMcpWorkspaceRoot({
        selectedRoot: null,
        defaults: {
          serverIds: [],
          workspaceRoot: '/gateway/default',
          workspaceRootFallback: false,
        },
      }),
    ).toMatchObject({
      queryWorkspaceRoot: null,
      effectiveWorkspaceRoot: '/gateway/default',
      usingGatewayDefaultRoot: true,
      canSave: true,
    });

    expect(
      resolveMcpWorkspaceRoot({
        selectedRoot: '/disallowed/root',
        defaults: {
          serverIds: [],
          workspaceRoot: null,
          workspaceRootFallback: true,
        },
      }),
    ).toEqual({
      queryWorkspaceRoot: '/disallowed/root',
      effectiveWorkspaceRoot: null,
      workspaceRootFallback: true,
      usingGatewayDefaultRoot: false,
      canSave: false,
    });

    expect(resolveMcpWorkspaceRoot({ selectedRoot: '/repo', defaults: null })).toMatchObject({
      queryWorkspaceRoot: '/repo',
      effectiveWorkspaceRoot: null,
      canSave: false,
    });
  });

  it('构建 PUT payload：缺少根返回 null，超出上限抛错', () => {
    expect(
      buildMcpWorkspaceDefaultsPutPayload({
        workspaceRoot: '  /repo  ',
        serverIds: [' fs ', 'fs', 'github'],
      }),
    ).toEqual({
      workspaceRoot: '/repo',
      serverIds: ['fs', 'github'],
    });
    expect(
      buildMcpWorkspaceDefaultsPutPayload({ workspaceRoot: '  ', serverIds: ['fs'] }),
    ).toBeNull();
    expect(
      buildMcpWorkspaceDefaultsPutPayload({ workspaceRoot: null, serverIds: ['fs'] }),
    ).toBeNull();
    expect(() =>
      buildMcpWorkspaceDefaultsPutPayload({
        workspaceRoot: '/repo',
        serverIds: Array.from({ length: 101 }, (_, index) => `server-${index}`),
      }),
    ).toThrow('工作区 MCP 白名单最多 100 项');
  });

  it('合并用户与内置服务选项并去重', () => {
    expect(
      toMcpWorkspaceDefaultServerOptions(
        [
          { id: 'fs', name: 'Filesystem', enabled: true },
          { id: 'lsp', name: 'LSP', enabled: false },
        ],
        [
          { id: 'lsp', name: 'LSP Builtin', enabled: true, builtin: true },
          { id: 'open_websearch', name: 'Open WebSearch', enabled: true, builtin: true },
        ],
      ),
    ).toEqual([
      { id: 'fs', name: 'Filesystem', enabled: true, builtin: false },
      { id: 'lsp', name: 'LSP', enabled: false, builtin: true },
      { id: 'open_websearch', name: 'Open WebSearch', enabled: true, builtin: true },
    ]);
  });
});

describe('工作区默认配置错误文案', () => {
  it('区分工作区根无效、认证 / 权限、404 与普通错误', () => {
    expect(
      formatMcpWorkspaceDefaultsError(
        new HttpError('INVALID_WORKSPACE_ROOT', 400, {
          error: 'INVALID_WORKSPACE_ROOT',
          message: '工作区根 /bad 不在允许列表内',
        }),
      ),
    ).toBe('工作区根目录无效：工作区根 /bad 不在允许列表内');

    expect(formatMcpWorkspaceDefaultsError(new HttpError('forbidden', 403))).toBe(
      '当前账号无权管理工作区 MCP 默认配置，请确认已登录管理员账号后重试。',
    );
    expect(formatMcpWorkspaceDefaultsError(new HttpError('unauthorized', 401))).toBe(
      '当前账号无权管理工作区 MCP 默认配置，请确认已登录管理员账号后重试。',
    );
    expect(formatMcpWorkspaceDefaultsError(new HttpError('missing', 404))).toBe(
      '工作区或默认配置不存在：missing',
    );
    expect(formatMcpWorkspaceDefaultsError(new Error('boom'))).toBe('boom');
    expect(formatMcpWorkspaceDefaultsError(undefined)).toBe(
      '操作工作区 MCP 默认配置失败，请稍后重试',
    );
  });
});
