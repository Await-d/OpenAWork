/**
 * 「本次请求是否来自本机」的判定。
 *
 * 用途只有一个：决定是否对这次登录强制两步验证（见 `two-factor.ts` 的
 * `resolveTwoFactorPolicy`）。因此这里的**误判方向决定安全后果**：
 * - 把远程误判成本机 → 远程攻击者绕过强制 2FA 策略，防线形同不存在；
 * - 把本机误判成远程 → 用户在自己机器上被要求绑定 2FA，属于体验损失但可自助完成。
 *
 * 所以整条链路一律 **fail-closed**：拿不到可信地址时判成远程。
 *
 * ## 为什么需要「可信代理」这一层
 *
 * 本仓的 Docker 部署是 `浏览器 → nginx → gateway` 两跳。Fastify 未开启
 * `trustProxy` 时 `request.ip` 是**直连对端**，也就是 nginx 容器的网桥地址
 * （`172.x.x.x`）——它永远不是回环地址。若只看 `request.ip`，Docker 部署下
 * 「本机用 localhost 访问」会被稳定判成远程，策略变成对所有 Docker 用户
 * 无条件生效。
 *
 * 反过来，无条件采信 `X-Forwarded-For` 又是明确的安全缺陷：网关若直接暴露，
 * 任何人都能自己加一行 `X-Forwarded-For: 127.0.0.1` 冒充本机。因此转发头
 * **只有在显式开启 `OPENAWORK_TRUST_PROXY=1` 时才被采信**（部署方必须同时确认
 * 「网关只经由自己控制的代理对外」这一前提）。
 *
 * ## 取转发头的哪一段
 *
 * `X-Forwarded-For` 是追加式的 `客户端声明, 代理1看到的来源, 代理2看到的来源`。
 * 取**最后一段**：那是离网关最近的上游实际看到的地址。取第一段等于采信客户端
 * 自己写的内容——即使开了可信代理，那也是最容易被伪造的一段。
 */

/** 判定所需的请求最小形状（Fastify 的 request 满足，测试可直接构造对象）。 */
export interface RequestOriginLike {
  ip?: string | null;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | null } | null;
}

/**
 * 是否为回环地址。
 *
 * 覆盖 `127.0.0.0/8`（含 `127.0.0.1`）、`::1` 与 IPv4-mapped 形态
 * `::ffff:127.x.x.x`（Node 在双栈 socket 上会把 IPv4 对端报成这种形式）。
 */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (typeof address !== 'string') return false;
  const normalized = address.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  return ipv4.startsWith('127.');
}

/** 是否采信转发头。每次读取 env，便于测试注入而不必重启模块。 */
export function shouldTrustProxy(): boolean {
  return globalThis.process?.env['OPENAWORK_TRUST_PROXY'] === '1';
}

function readHeaderValue(request: RequestOriginLike, name: string): string | null {
  const raw = request.headers?.[name];
  const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 解析出用于判定的客户端地址；拿不到任何可信地址时返回 `null`。
 *
 * 导出以便排障（「为什么我被判成远程」时可以直接看这个函数的输出）。
 */
export function resolveClientAddress(request: RequestOriginLike): string | null {
  if (shouldTrustProxy()) {
    // `x-real-ip` 是单值头（nginx 常见配置），优先于可能多段的 forwarded-for。
    const realIp = readHeaderValue(request, 'x-real-ip');
    if (realIp) return realIp;
    const forwarded = readHeaderValue(request, 'x-forwarded-for');
    if (forwarded) {
      const segments = forwarded
        .split(',')
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
      const nearest = segments[segments.length - 1];
      if (nearest) return nearest;
    }
  }

  const direct = request.ip ?? request.socket?.remoteAddress ?? null;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  return null;
}

/**
 * 本次请求是否来自本机。
 *
 * 拿不到地址时返回 `false`（fail-closed）：宁可让本机用户多绑一次 2FA，
 * 也不能因为一次地址解析失败就把强制策略静默关掉。
 */
export function isLocalRequest(request: RequestOriginLike): boolean {
  const address = resolveClientAddress(request);
  if (address === null) return false;
  return isLoopbackAddress(address);
}
