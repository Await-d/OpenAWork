#!/usr/bin/env node
/**
 * 把 `~/.oaw/config.toml` 指向本机网关的 `/v1` 出口。
 *
 * 由 `cli-egress.sh` 调用；单独运行也可以，只要给全下面三个环境变量：
 *   EGRESS_BASE_URL  网关根地址，默认 http://127.0.0.1:8000
 *   EGRESS_TOKEN     与 gateway.env 里的 OPENAWORK_CLI_API_KEY 一致
 *   OAW_CONFIG_PATH  默认 ~/.oaw/config.toml
 *
 * 模型清单来自网关的 `GET /v1/models`：出口已经把它投影成
 * `{id, model, api_backend, context_window}`，这里逐条落成 `[model.<key>]`。
 * 模型键会做一次字符白名单化（`[A-Za-z0-9._-]`），因为 TOML 表名不接受 `::`。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const baseUrl = (process.env['EGRESS_BASE_URL'] ?? 'http://127.0.0.1:8000').replace(/\/+$/, '');
const token = process.env['EGRESS_TOKEN'] ?? '';
const configPath = process.env['OAW_CONFIG_PATH'] ?? join(homedir(), '.oaw', 'config.toml');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForHealth = async (deadlineMs) => {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return true;
    } catch {
      // 网关还没起来，继续等。
    }
    await sleep(1000);
  }
  return false;
};

const fetchModels = async () => {
  const response = await fetch(`${baseUrl}/v1/models`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`GET /v1/models -> ${response.status}: ${await response.text()}`);
  }
  return response.json();
};

const tomlString = (value) => JSON.stringify(String(value));

/**
 * 模型键只能是 TOML **裸键**（`[A-Za-z0-9_-]`），且不能重复。
 *
 * 点号尤其致命：`[model.custom-x.1-flash]` 在 TOML 里是「`model.custom-x` 表下的
 * `1-flash` 键」，整条模型配置会被拆散、`api_key` 直接丢失，CLI 于是回落到
 * session token 认证并 401。冒号同理（不是合法裸键字符）。所以一律替换成 `-`。
 */
const toModelKey = (id, used) => {
  const base = id.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
  let key = base;
  let index = 2;
  while (used.has(key)) {
    key = `${base}-${index}`;
    index += 1;
  }
  used.add(key);
  return key;
};

/** 只保留不由本脚本管理的段落（目前只有 `[marketplace]`）。 */
const preserveNonEgressSections = (existing) => {
  const kept = [];
  let keep = true;
  for (const line of existing.split('\n')) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      const name = header[1].trim();
      keep = name !== 'endpoints' && !name.startsWith('model');
    }
    if (keep) kept.push(line);
  }
  return kept.join('\n').trim();
};

const main = async () => {
  if (token.length === 0) throw new Error('EGRESS_TOKEN is empty');
  if (!(await waitForHealth(180_000))) throw new Error('gateway /health never returned 200');

  const payload = await fetchModels();
  const models = Array.isArray(payload?.data) ? payload.data : [];
  if (models.length === 0) {
    throw new Error(
      'gateway /v1/models returned no models; configure a model provider in OpenAWork first',
    );
  }

  const used = new Set();
  const blocks = models.map((entry) => {
    const key = toModelKey(String(entry.id), used);
    const lines = [
      `[model.${key}]`,
      `model = ${tomlString(entry.model ?? entry.id)}`,
      `api_backend = ${tomlString(entry.api_backend ?? 'chat_completions')}`,
      'auth_scheme = "bearer"',
      `api_key = ${tomlString(token)}`,
    ];
    if (typeof entry.context_window === 'number' && entry.context_window > 0) {
      lines.push(`context_window = ${entry.context_window}`);
    }
    return lines.join('\n');
  });

  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const preserved = preserveNonEgressSections(existing);

  const content = [
    '# 由 scripts/native-gateway/cli-egress.sh 生成：默认指向本机网关的 /v1 出口。',
    '# 重新生成：scripts/native-gateway/cli-egress.sh --rewrite-oaw-config',
    ...(preserved.length > 0 ? ['', preserved] : []),
    '',
    '[endpoints]',
    `models_base_url = ${tomlString(`${baseUrl}/v1`)}`,
    `cli_chat_proxy_base_url = ${tomlString(`${baseUrl}/v1`)}`,
    `models_list_url = ${tomlString(`${baseUrl}/v1/models`)}`,
    '',
    blocks.join('\n\n'),
    '',
  ].join('\n');

  if (existing.length > 0) {
    renameSync(configPath, `${configPath}.bak`);
  }
  writeFileSync(configPath, content, { mode: 0o600 });
  console.log(`wrote ${configPath} with ${models.length} model(s)`);
  for (const entry of models) {
    console.log(`  - ${entry.id}  [${entry.api_backend ?? 'chat_completions'}]`);
  }
};

main().catch((error) => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
