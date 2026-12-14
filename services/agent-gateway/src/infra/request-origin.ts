/**
 * 「本次请求是否来自本机」的判定，以及可信来源白名单的**纯函数**解析与匹配。
 *
 * 用途只有两个：决定是否对这次登录强制两步验证（见 `two-factor.ts` 的
 * `resolveTwoFactorPolicy`），以及「关闭两步验证」是否需要第二个因子。
 * 因此这里的**误判方向决定安全后果**：
 * - 把远程误判成本机 → 远程攻击者绕过强制 2FA 策略，防线形同不存在；
 * - 把本机误判成远程 → 用户在自己机器上被要求绑定 2FA，属于体验损失但可自助完成。
 *
 * 所以整条链路一律 **fail-closed**：拿不到可信地址时判成远程；白名单条目解析
 * 失败时绝不放行。
 *
 * ## 本模块只做「算术」，不做「存储」
 *
 * 白名单的**持久化**在 `trusted-sources.ts`（落 `app_meta`，由设置页读写），
 * 这里只提供 `parseTrustedSources` / `matchTrustedSourceAddress` 两个纯函数。
 * 这样拆分的原因是可测性：CIDR 匹配的边界（IPv4-mapped、`/0`、非法前缀）
 * 用纯函数就能钉死，不必拉一个 SQLite 进来。
 *
 * 需要「本机或白名单」的调用方请用 `trusted-sources.ts` 的 `isTrustedSource`。
 *
 * ⚠ 白名单一旦配了就等于**部分关闭**远程强制策略，因此 `/0` 前缀被拒绝——
 *   `0.0.0.0/0` 等于「所有来源都可信」，几乎必然是配置失误，让它静默生效比报错
 *   危险得多。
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

/** 一条已解析的白名单条目。 */
export interface TrustedSource {
  /** 用户写的原始文本，排障时原样回显。 */
  raw: string;
  /** 地址族。不同族之间永不匹配。 */
  family: 4 | 6;
  /** 网络地址（主机位已清零）。 */
  value: bigint;
  /** 前缀长度。 */
  prefix: number;
  /** 该族的地址总位数（IPv4 = 32，IPv6 = 128）。 */
  bits: number;
}

/** 一批条目解析后的结果。 */
export interface ParsedTrustedSources {
  /** 可参与匹配的条目。 */
  sources: TrustedSource[];
  /** 无法解析、已被剔除的原始文本。 */
  invalid: string[];
}

/** 解析后的单个地址。 */
interface ParsedAddress {
  family: 4 | 6;
  value: bigint;
  bits: number;
}

/**
 * 解析点分十进制 IPv4 成 32 位无符号整数。
 *
 * 刻意不用 `node:net` 的 `isIPv4`：本模块的匹配逻辑全靠自己算位，把「什么算合法
 * 地址」也握在手里，避免运行时对边界形态（前导零、越界八位组）的判定差异。
 */
function parseIPv4(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/**
 * 解析 IPv6 成 128 位 BigInt。
 *
 * 覆盖 `::` 压缩、8 组完整形态、末尾 IPv4-mapped 的十进制写法（`::ffff:1.2.3.4`）
 * 与 zone id（`fe80::1%eth0`）。任何歧义形态一律返回 `null` 而不是猜测——
 * 猜错的方向是把不可信地址当成可信。
 */
function parseIPv6(address: string): bigint | null {
  // zone id 只影响链路本地地址的接口选择，不影响地址本身，先剥掉。
  const percent = address.indexOf('%');
  const bare = percent >= 0 ? address.slice(0, percent) : address;

  const halves = bare.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      // 末尾可写十进制 IPv4（::ffff:192.168.1.5），占两个 16 位组。
      if (group.includes('.')) {
        const mapped = parseIPv4(group);
        if (mapped === null) return null;
        groups.push((mapped >>> 16) & 0xffff, mapped & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };

  const head = parseGroups(halves[0] ?? '');
  if (head === null) return null;
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (tail === null) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    // 没有 `::` 就必须写满 8 组。
    if (head.length !== 8) return null;
    groups = head;
  }
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

/**
 * 剥掉 IPv4-mapped IPv6 前缀（`::ffff:192.168.1.5` → `192.168.1.5`）。
 *
 * 这一步是白名单能否生效的**关键**：Node 在双栈 socket 上会把 IPv4 对端报成
 * `::ffff:x.x.x.x`。若不归一化，用户配的 `192.168.1.0/24` 永远匹配不上，
 * 现场表现就是「白名单配了没用」，而排查方向会完全跑偏到「配置没生效」。
 */
function stripIPv4MappedPrefix(address: string): string {
  const lower = address.trim().toLowerCase();
  if (!lower.startsWith('::ffff:')) return lower;
  const tail = lower.slice('::ffff:'.length);
  return parseIPv4(tail) === null ? lower : tail;
}

/** 把任意字面量地址解析成可比较的形态；非法或空值返回 `null`。 */
function parseAddress(input: string): ParsedAddress | null {
  const normalized = stripIPv4MappedPrefix(input);
  if (normalized.length === 0) return null;

  const v4 = parseIPv4(normalized);
  if (v4 !== null) return { family: 4, value: BigInt(v4), bits: 32 };

  const v6 = parseIPv6(normalized);
  if (v6 !== null) return { family: 6, value: v6, bits: 128 };

  return null;
}

/**
 * 解析一条白名单配置（`192.168.1.0/24` 或 `10.0.0.5`）。
 *
 * 省略前缀时按「精确匹配单个地址」处理（IPv4 隐含 /32、IPv6 隐含 /128）。
 * 主机位不为零的写法（`192.168.1.5/24`）按网段语义接受并清零主机位——它与
 * `192.168.1.0/24` 等价，用户不必为「该写网络地址还是主机地址」纠结。
 */
function parseTrustedSource(entry: string): TrustedSource | null {
  const trimmed = entry.trim();
  if (trimmed.length === 0) return null;

  const slash = trimmed.lastIndexOf('/');
  const addressPart = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const prefixPart = slash >= 0 ? trimmed.slice(slash + 1) : null;

  const parsed = parseAddress(addressPart);
  if (parsed === null) return null;

  let prefix = parsed.bits;
  if (prefixPart !== null) {
    if (!/^\d{1,3}$/u.test(prefixPart)) return null;
    prefix = Number(prefixPart);
    if (prefix > parsed.bits) return null;
    // `/0` 等于「所有来源都可信」，会把远程强制策略静默关掉。按配置错误拒绝，
    // 让它出现在 invalid 列表里，而不是悄悄生效。
    if (prefix === 0) return null;
  }

  const hostBits = parsed.bits - prefix;
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(hostBits);
  return {
    raw: trimmed,
    family: parsed.family,
    value: parsed.value & mask,
    prefix,
    bits: parsed.bits,
  };
}

/**
 * 解析一批白名单条目。
 *
 * 空条目（空串 / 纯空白）直接跳过、不计入 `invalid`——用户多敲一个空行不该被
 * 报错。其余无法解析的条目归入 `invalid`，由调用方决定是拒绝保存还是仅告警
 * （设置页选择**拒绝保存**，避免用户以为存上了）。
 */
export function parseTrustedSources(entries: readonly string[]): ParsedTrustedSources {
  const sources: TrustedSource[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const parsed = parseTrustedSource(trimmed);
    if (parsed === null) {
      invalid.push(trimmed);
    } else {
      sources.push(parsed);
    }
  }
  return { sources, invalid };
}

/**
 * 地址是否命中给定的白名单条目。
 *
 * `null`、空串、非法地址一律 `false`（fail-closed）。`sources` 为空时恒为 `false`。
 */
export function matchTrustedSourceAddress(
  address: string | null | undefined,
  sources: readonly TrustedSource[],
): boolean {
  if (typeof address !== 'string' || address.trim().length === 0) return false;
  if (sources.length === 0) return false;

  const parsed = parseAddress(address);
  if (parsed === null) return false;

  for (const source of sources) {
    // 不同地址族之间不做任何隐式换算：IPv4 白名单不会命中纯 IPv6 地址。
    if (source.family !== parsed.family) continue;
    const shift = BigInt(source.bits - source.prefix);
    if (parsed.value >> shift === source.value >> shift) return true;
  }
  return false;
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
 * 本次请求是否来自本机（**纯回环**，不含白名单）。
 *
 * 拿不到地址时返回 `false`（fail-closed）：宁可让本机用户多绑一次 2FA，
 * 也不能因为一次地址解析失败就把强制策略静默关掉。
 *
 * 需要「本机或白名单」时用 `trusted-sources.ts` 的 `isTrustedSource`。
 */
export function isLocalRequest(request: RequestOriginLike): boolean {
  const address = resolveClientAddress(request);
  if (address === null) return false;
  return isLoopbackAddress(address);
}
