#!/usr/bin/env node
/**
 * 会话列表基线采集器。
 *
 * 目的：把「同时跑 5 个以上会话就卡」从体感变成可比较的数字。它只压一个端点 ——
 * `GET /sessions`（侧栏常态轮询的那条），因为在多会话并发场景下它是被放大得最厉害
 * 的共性接口：前端固定 `limit=100`，网关对每一行都做一次运行时对账。
 *
 * 每个并发档位做三件事：
 *   1. `/sessions/diagnostics/endpoint-profile?reset=1` 清零并丢弃旧样本；
 *   2. 并发打 N 路 `GET /sessions`，客户端侧记录墙钟耗时与响应字节；
 *   3. 再读一次画像端点，拿到服务端视角的分段耗时分布。
 *
 * 用法：
 *   GATEWAY_URL=http://127.0.0.1:3000 \
 *   ADMIN_EMAIL=admin@openAwork.local ADMIN_PASSWORD=admin123456 \
 *   node scripts/perf/session-list-baseline.mjs
 *
 * 可选参数：
 *   --levels=1,3,5,10   并发档位（默认 1,3,5,10）
 *   --rounds=5          每档重复轮数（默认 5）
 *   --limit=100         列表 limit（默认沿用前端口径 100）
 *   --exclude-team=1    是否带 excludeTeam=true（默认 1，与前端一致）
 *   --token=xxx         跳过登录，直接用给定 JWT
 *
 * 退出码：出现任何一次非 2xx 即为 1（基线必须在健康状态下采集）。
 */

const DEFAULT_LEVELS = [1, 3, 5, 10];
const DEFAULT_ROUNDS = 5;
const DEFAULT_LIST_LIMIT = 100;

function parseArgs(argv) {
  const options = {
    levels: DEFAULT_LEVELS,
    rounds: DEFAULT_ROUNDS,
    limit: DEFAULT_LIST_LIMIT,
    excludeTeam: true,
    token: null,
  };
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [rawKey, rawValue] = arg.slice(2).split('=');
    const value = rawValue ?? '';
    if (rawKey === 'levels') {
      const parsed = value
        .split(',')
        .map((item) => Number.parseInt(item.trim(), 10))
        .filter((item) => Number.isFinite(item) && item > 0);
      if (parsed.length > 0) options.levels = parsed;
    } else if (rawKey === 'rounds') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed > 0) options.rounds = parsed;
    } else if (rawKey === 'limit') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed > 0) options.limit = parsed;
    } else if (rawKey === 'exclude-team') {
      options.excludeTeam = value !== '0' && value !== 'false';
    } else if (rawKey === 'token') {
      options.token = value.trim() || null;
    }
  }
  return options;
}

function resolveConfig() {
  const env = globalThis.process?.env ?? {};
  const baseUrl = (env.GATEWAY_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    baseUrl,
    email: env.ADMIN_EMAIL ?? 'admin@openAwork.local',
    password: env.ADMIN_PASSWORD ?? 'admin123456',
  };
}

async function login(config) {
  const response = await fetch(`${config.baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: config.email, password: config.password }),
  });
  if (!response.ok) {
    throw new Error(`登录失败：HTTP ${response.status} ${await response.text()}`);
  }
  const payload = await response.json();
  if (typeof payload.accessToken !== 'string' || payload.accessToken.length === 0) {
    throw new Error('登录响应缺少 accessToken');
  }
  return payload.accessToken;
}

function quantile(sortedAsc, ratio) {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil(ratio * sortedAsc.length);
  const index = Math.min(Math.max(rank - 1, 0), sortedAsc.length - 1);
  return sortedAsc[index];
}

function sumUp(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    count: sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? 0,
    avg: sorted.length === 0 ? 0 : Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

/** 一次列表请求：返回客户端墙钟耗时与响应体字节数。 */
async function probeSessionList(input) {
  const params = new URLSearchParams({ limit: String(input.limit) });
  if (input.excludeTeam) params.set('excludeTeam', 'true');
  const startedAt = performance.now();
  const response = await fetch(`${input.baseUrl}/sessions?${params.toString()}`, {
    headers: { authorization: `Bearer ${input.token}` },
  });
  const body = await response.text();
  const durationMs = performance.now() - startedAt;
  if (!response.ok) {
    throw new Error(`GET /sessions 失败：HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  return { durationMs, bytes: Buffer.byteLength(body) };
}

async function readEndpointProfile(input) {
  const suffix = input.reset ? '?reset=1' : '';
  const response = await fetch(`${input.baseUrl}/sessions/diagnostics/endpoint-profile${suffix}`, {
    headers: { authorization: `Bearer ${input.token}` },
  });
  if (!response.ok) {
    throw new Error(`读取画像失败：HTTP ${response.status} ${await response.text()}`);
  }
  return response.json();
}

function findRoute(profile, route) {
  const routes = Array.isArray(profile?.routes) ? profile.routes : [];
  return routes.find((item) => item?.route === route) ?? null;
}

function formatMs(value) {
  return `${Math.round(value)}ms`;
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return '0B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let remaining = value;
  let unitIndex = 0;
  while (remaining >= 1024 && unitIndex < units.length - 1) {
    remaining /= 1024;
    unitIndex += 1;
  }
  return `${remaining >= 10 ? Math.round(remaining) : remaining.toFixed(1)}${units[unitIndex]}`;
}

async function runLevel(input) {
  await readEndpointProfile({ baseUrl: input.baseUrl, token: input.token, reset: true });

  const clientDurations = [];
  const clientBytes = [];
  for (let round = 0; round < input.rounds; round += 1) {
    const batch = await Promise.all(
      Array.from({ length: input.level }, () =>
        probeSessionList({
          baseUrl: input.baseUrl,
          token: input.token,
          limit: input.limit,
          excludeTeam: input.excludeTeam,
        }),
      ),
    );
    for (const sample of batch) {
      clientDurations.push(sample.durationMs);
      clientBytes.push(sample.bytes);
    }
  }

  const profile = await readEndpointProfile({
    baseUrl: input.baseUrl,
    token: input.token,
    reset: false,
  });
  const route = findRoute(profile, 'session.list');

  return {
    level: input.level,
    client: sumUp(clientDurations),
    bytes: sumUp(clientBytes),
    server: route
      ? {
          total: route.totalMs,
          segments: route.segments ?? {},
          counts: route.counts ?? {},
          sampleCount: route.sampleCount,
          failureCount: route.failureCount,
        }
      : null,
  };
}

function renderReport(results, config) {
  const lines = [];
  lines.push('');
  lines.push(`# 会话列表基线 — ${config.baseUrl}`);
  lines.push('');
  lines.push(
    `采集时间：${new Date().toISOString()}  |  列表 limit=${
      config.limit
    }  excludeTeam=${config.excludeTeam ? 'true' : 'false'}`,
  );
  lines.push('');

  lines.push('## 客户端视角（每次 GET /sessions）');
  lines.push('');
  lines.push('| 并发 | 样本 | p50 | p95 | max | 平均响应体 | 响应体总量 |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const result of results) {
    lines.push(
      `| ${result.level} | ${result.client.count} | ${formatMs(result.client.p50)} | ${formatMs(
        result.client.p95,
      )} | ${formatMs(result.client.max)} | ${formatBytes(result.bytes.avg)} | ${formatBytes(
        result.bytes.count === 0 ? 0 : result.bytes.avg * result.bytes.count,
      )} |`,
    );
  }
  lines.push('');

  lines.push('## 服务端视角（分段耗时 p50 / p95 / max）');
  lines.push('');
  const segmentNames = new Set();
  for (const result of results) {
    for (const name of Object.keys(result.server?.segments ?? {})) segmentNames.add(name);
  }
  const orderedSegments = [...segmentNames].sort();
  lines.push(`| 并发 | 总计 p50 | 总计 p95 | ${orderedSegments.join(' | ')} |`);
  lines.push(`| ---: | ---: | ---: | ${orderedSegments.map(() => '---:').join(' | ')} |`);
  for (const result of results) {
    const server = result.server;
    const cells = orderedSegments.map((name) => {
      const segment = server?.segments?.[name];
      if (!segment) return '-';
      return `${formatMs(segment.p50)} / ${formatMs(segment.p95)} / ${formatMs(segment.max)}`;
    });
    lines.push(
      `| ${result.level} | ${formatMs(server?.total?.p50 ?? 0)} | ${formatMs(
        server?.total?.p95 ?? 0,
      )} | ${cells.join(' | ')} |`,
    );
  }
  lines.push('');

  lines.push('## 体量与行数');
  lines.push('');
  lines.push('| 并发 | 行数 p50 | 响应字节 p50 | 响应字节 max | 服务端样本 | 失败 |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const result of results) {
    const rows = result.server?.counts?.['rows'];
    const bytes = result.server?.counts?.['responseBytes'];
    lines.push(
      `| ${result.level} | ${rows ? Math.round(rows.p50) : '-'} | ${
        bytes ? formatBytes(bytes.p50) : '-'
      } | ${bytes ? formatBytes(bytes.max) : '-'} | ${
        result.server?.sampleCount ?? 0
      } | ${result.server?.failureCount ?? 0} |`,
    );
  }
  lines.push('');

  lines.push('## 解读');
  lines.push('');
  lines.push('- **客户端 p95 随并发上升** = 网关排队，通常来自同步 SQLite 阻塞事件循环。');
  lines.push(
    '- **`reconcile` 段随并发线性上升** = 逐会话运行时对账是 O(N) 次同步往返，是首要优化点。',
  );
  lines.push(
    '- **`list-query` 段随并发上升** = 列表 SQL 本身偏重（检查是否仍投影 messages_json）。',
  );
  lines.push('- **响应字节数很大** = 列表下了不该下的字段，先砍体量再谈缓存。');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(globalThis.process?.argv?.slice(2) ?? []);
  const baseConfig = resolveConfig();
  const config = {
    ...baseConfig,
    ...options,
    excludeTeam: options.excludeTeam,
  };

  let token = options.token;
  if (!token) {
    if (baseConfig.password.length === 0) {
      throw new Error('需要 ADMIN_PASSWORD 或 --token');
    }
    token = await login(baseConfig);
  }

  const results = [];
  for (const level of options.levels) {
    globalThis.process?.stdout?.write(`采集并发=${level}（${options.rounds} 轮）...\n`);
    results.push(await runLevel({ ...config, token, level }));
  }

  globalThis.process?.stdout?.write(`${renderReport(results, config)}\n`);
}

main().catch((error) => {
  globalThis.process?.stderr?.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  globalThis.process.exitCode = 1;
});
