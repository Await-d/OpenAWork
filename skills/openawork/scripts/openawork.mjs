#!/usr/bin/env node
/**
 * OpenAWork skill 的薄客户端（不重做 CLI）。
 *
 * 复用 oaw 的凭证链：
 * - 网关地址：OPENAWORK_GATEWAY_URL / OAW_GATEWAY_BASE_URL，或 `oaw gateway status --json`
 * - 凭证：OPENAWORK_CLI_API_KEY（只从环境读取，绝不打印、不作为参数传递）
 *
 * 只读命令：status / sessions / tasks / read
 * 写命令：send / attach —— 必须显式传 --yes（代表用户已经确认）
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const MAX_ATTACH_BYTES = 24 * 1024 * 1024;

function fail(code, message, status = 1, extra = {}) {
  process.stderr.write(
    `${JSON.stringify({ ok: false, error: { code, message, status, ...extra } })}\n`,
  );
  process.exit(status);
}

function usage() {
  return `用法:
  openawork.mjs status
  openawork.mjs sessions [--limit N] [--cursor C]
  openawork.mjs read <sessionId> [--limit N] [--no-messages]
  openawork.mjs tasks [--limit N] [--cursor C] [--kind K] [--status S]
  openawork.mjs send <sessionId> <text...> --yes [--item-id ID]
  openawork.mjs attach <sessionId> <file> --yes [--mime MIME]

地址来自 OPENAWORK_GATEWAY_URL 或 \`oaw gateway status --json\`；
凭据只从 OPENAWORK_CLI_API_KEY 读取。`;
}

function normalizeGatewayUrl(raw) {
  if (typeof raw !== 'string') return '';
  let url = raw.trim().replace(/\/+$/, '');
  if (url.endsWith('/v1')) url = url.slice(0, -3);
  return url.replace(/\/+$/, '');
}

function resolveGatewayUrl() {
  const envUrl = normalizeGatewayUrl(
    process.env.OPENAWORK_GATEWAY_URL ?? process.env.OAW_GATEWAY_BASE_URL ?? '',
  );
  if (envUrl) return envUrl;

  const oawBin = process.env.OAW_BIN ?? 'oaw';
  const result = spawnSync(oawBin, ['gateway', 'status', '--json'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.status === 0 && typeof result.stdout === 'string') {
    try {
      const parsed = JSON.parse(result.stdout);
      const candidate =
        parsed?.endpoints?.configured?.models_base_url ??
        parsed?.endpoints?.configured?.cli_chat_proxy_base_url ??
        parsed?.endpoints?.inference_base_url ??
        parsed?.mode?.base_url;
      const normalized = normalizeGatewayUrl(candidate);
      if (normalized) return normalized;
    } catch {
      // fall through to structured error
    }
  }
  fail(
    'gateway_url_unresolved',
    '无法解析网关地址：请设置 OPENAWORK_GATEWAY_URL，或配置 oaw gateway（[cli] mode = "gateway" + [gateway] base_url）。',
  );
}

function resolveToken() {
  const token = (process.env.OPENAWORK_CLI_API_KEY ?? '').trim();
  if (!token) {
    fail(
      'cli_key_missing',
      '缺少 OPENAWORK_CLI_API_KEY。请复用网关环境中的 CLI 凭据（不要使用或索要管理员 JWT）。',
    );
  }
  return token;
}

function parseOptions(argv) {
  const positionals = [];
  const options = { yes: false, noMessages: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--yes' || arg === '-y') {
      options.yes = true;
    } else if (arg === '--no-messages') {
      options.noMessages = true;
    } else if (
      arg === '--limit' ||
      arg === '--cursor' ||
      arg === '--kind' ||
      arg === '--status' ||
      arg === '--item-id' ||
      arg === '--mime'
    ) {
      const value = argv[index + 1];
      if (value === undefined) fail('invalid_argument', `${arg} 缺少参数值`, 2);
      options[arg.slice(2)] = value;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    } else if (arg.startsWith('--')) {
      fail('unknown_option', `未知选项：${arg}`, 2);
    } else {
      positionals.push(arg);
    }
  }
  return { options, positionals };
}

async function requestJson(method, path, body) {
  const baseUrl = resolveGatewayUrl();
  const token = resolveToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      fail(
        'network_error',
        `无法连接网关 ${baseUrl}：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const code = parsed?.data?.code ?? parsed?.code ?? 'http_error';
      const message =
        parsed?.data?.message ?? parsed?.error ?? parsed?.message ?? `HTTP ${response.status}`;
      fail(code, message, 1, { httpStatus: response.status });
    }
    if (parsed === null) {
      fail('invalid_response', '网关返回了非 JSON 响应。');
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function encodeQuery(entries) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && value !== null && `${value}`.length > 0) {
      params.set(key, String(value));
    }
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const { options, positionals } = parseOptions(rest);
  let result;
  switch (command) {
    case 'status':
      result = await requestJson('GET', '/skill/status');
      break;
    case 'sessions':
      result = await requestJson(
        'GET',
        `/skill/sessions${encodeQuery({ limit: options.limit, cursor: options.cursor })}`,
      );
      break;
    case 'read': {
      const sessionId = positionals[0];
      if (!sessionId) fail('invalid_argument', 'read 需要 <sessionId>', 2);
      result = await requestJson(
        'GET',
        `/skill/sessions/${encodeURIComponent(sessionId)}${encodeQuery({
          limit: options.limit,
          ...(options.noMessages ? { messages: '0' } : {}),
        })}`,
      );
      break;
    }
    case 'tasks':
      result = await requestJson(
        'GET',
        `/skill/tasks${encodeQuery({
          limit: options.limit,
          cursor: options.cursor,
          kind: options.kind,
          status: options.status,
        })}`,
      );
      break;
    case 'send': {
      const sessionId = positionals[0];
      const text = positionals.slice(1).join(' ').trim();
      if (!sessionId || !text) fail('invalid_argument', 'send 需要 <sessionId> <text...>', 2);
      if (!options.yes) {
        fail(
          'confirmation_required',
          `send 是写操作：请先向用户确认目标会话（${sessionId}）与内容，再追加 --yes 重试。`,
          2,
        );
      }
      result = await requestJson(
        'POST',
        `/skill/sessions/${encodeURIComponent(sessionId)}/messages`,
        {
          confirm: true,
          text,
          ...(options['item-id'] ? { itemId: options['item-id'] } : {}),
        },
      );
      break;
    }
    case 'attach': {
      const sessionId = positionals[0];
      const filePath = positionals[1];
      if (!sessionId || !filePath) fail('invalid_argument', 'attach 需要 <sessionId> <file>', 2);
      if (!options.yes) {
        fail(
          'confirmation_required',
          `attach 是写操作：请先向用户确认目标会话（${sessionId}）与文件（${filePath}），再追加 --yes 重试。`,
          2,
        );
      }
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        fail('attachment_not_found', `无法读取文件：${filePath}`, 2);
      }
      if (!stat.isFile()) fail('attachment_not_file', `不是普通文件：${filePath}`, 2);
      if (stat.size > MAX_ATTACH_BYTES) {
        fail(
          'attachment_too_large',
          `附件超过 ${Math.floor(MAX_ATTACH_BYTES / 1024 / 1024)}MiB 上限。`,
          2,
        );
      }
      const contentBase64 = readFileSync(filePath).toString('base64');
      result = await requestJson(
        'POST',
        `/skill/sessions/${encodeURIComponent(sessionId)}/attach`,
        {
          confirm: true,
          contentBase64,
          name: basename(filePath),
          ...(options.mime ? { mimeType: options.mime } : {}),
        },
      );
      break;
    }
    default:
      fail('unknown_command', `未知命令：${command}\n${usage()}`, 2);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

await main().catch((error) => {
  fail('unexpected_error', error instanceof Error ? error.message : String(error));
});
