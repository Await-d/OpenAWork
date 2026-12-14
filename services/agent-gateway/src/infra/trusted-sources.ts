/**
 * 可信来源白名单的**持久化**与运行时判定。
 *
 * ## 为什么落库而不是环境变量
 *
 * 白名单是「内网里我自己的其它设备免两步验证」这类日常调整，改一次就要重启网关
 * 显然不合理；Docker 部署下用户也够不到容器的 env。落 `app_meta` 后设置页改完
 * 立刻生效，无需重启。
 *
 * 用 `app_meta`（key/value）而不是新建表：这条配置永远是「一整个列表」而不是
 * 「一批行」，拆表只会带来没必要的迁移与 JOIN。值存 JSON 数组，空数组 = 未配置。
 *
 * ## 全局而非 per-user
 *
 * 判定发生在**登录时**，那时还不知道是哪个账号（甚至可能没有任何账号），因此
 * 这份配置天然是网关级的。写入入口限制为主管理员（见 `auth.ts` 的路由）。
 *
 * ## 缓存与实时性
 *
 * 每次判定都会读一次 `app_meta`（一条 prepared statement，微秒级）。因此**任何进程
 * 改库都能被立刻看到**——多实例部署、手工 `sqlite3 UPDATE` 都不需要重启或额外的
 * 失效信号，这正是「设置页保存后马上生效」的实现基础。
 *
 * 缓存只省掉「JSON 解析 + CIDR 解析」这一段（配置未变时按原始字符串命中），
 * **不省那次查询**：省掉查询就得引入跨进程失效通知，而这条配置的读取频率只有
 * 「每次登录 / 每次关闭 2FA」，远没到需要为它做一致性的程度。
 *
 * ## fail-closed 的三层
 *
 * - 库读不出来（未连接 / 表缺失 / 坏 JSON）→ 按「没有白名单」处理，只信回环；
 * - 条目解析失败 → 不参与匹配；
 * - 拿不到客户端地址 → 非可信。
 *
 * 任何一层出问题都只会让判定**更严格**，不会放宽。
 */

import { getAppMetaValue, setAppMetaValue } from './db.js';
import {
  isLoopbackAddress,
  matchTrustedSourceAddress,
  parseTrustedSources,
  resolveClientAddress,
  type RequestOriginLike,
  type TrustedSource,
} from './request-origin.js';

/** `app_meta` 里存这份配置的 key。 */
export const TRUSTED_SOURCES_META_KEY = 'two_factor.trusted_sources';

/** 单次最多允许的条目数。够用，且能挡住「粘一整份 IP 表进来」。 */
export const TRUSTED_SOURCES_MAX_ENTRIES = 64;

/** 对外的可读配置形态（设置页直接消费）。 */
export interface TrustedSourceConfig {
  /** 库里已存的条目（原始文本，含解析失败的）。 */
  entries: string[];
  /** 其中无法解析、不参与匹配的条目。 */
  invalid: string[];
}

/**
 * 保存结果。
 *
 * 失败刻意分成两种而不是合并成一个 `invalid`：「格式不对」与「条数太多」是两种
 * 不同的用户错误，用同一条文案会让人对着一行完全合法的 IP 怀疑自己写错了。
 */
export type ReplaceTrustedSourcesResult =
  | { ok: true; config: TrustedSourceConfig }
  | { ok: false; reason: 'invalid'; invalid: string[] }
  | { ok: false; reason: 'too-many'; limit: number; count: number };

interface LoadedConfig {
  raw: string;
  sources: TrustedSource[];
  config: TrustedSourceConfig;
}

let cache: LoadedConfig | null = null;

/** 读取库里的原始 JSON 字符串；任何失败都返回空串（= 没有白名单）。 */
function readRaw(): string {
  try {
    return getAppMetaValue(TRUSTED_SOURCES_META_KEY) ?? '';
  } catch {
    // DB 尚未连接 / 表缺失（早期启动阶段）。绝不因为一次读取失败就放宽判定。
    return '';
  }
}

function parseRaw(raw: string): Omit<LoadedConfig, 'raw'> {
  let stored: string[] = [];
  if (raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        stored = parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      // 坏 JSON（手工改库 / 版本回退）按空处理：宁可多要一次验证码，
      // 也不能让登录路径抛 500 把所有人挡在门外。
      stored = [];
    }
  }

  const { sources, invalid } = parseTrustedSources(stored);
  // `entries` 保留**库里的原文**（含解析失败的），这样设置页能把写坏的条目
  // 显示出来让用户删掉；只回传合法条目会让它变成一条看不见的幽灵配置。
  return { sources, config: { entries: stored, invalid } };
}

function load(): LoadedConfig {
  // 每次都读库（而不是只读一次）：这是「保存后立即可见」与「多实例一致」的
  // 来源。缓存命中时只省下解析开销。
  const raw = readRaw();
  if (cache !== null && cache.raw === raw) return cache;
  const { sources, config } = parseRaw(raw);
  cache = { raw, sources, config };
  return cache;
}

/** 当前白名单配置。 */
export function getTrustedSourceConfig(): TrustedSourceConfig {
  return load().config;
}

/**
 * 覆盖整份白名单。
 *
 * **有非法条目时整体拒绝**（不落库）：设置页是「一次编辑一整个列表」的语义，
 * 静默丢掉用户写错的几行，会让他以为配置已生效、然后在远程设备上被拦住时
 * 完全找不到原因。
 */
export function replaceTrustedSources(entries: readonly string[]): ReplaceTrustedSourcesResult {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }

  const { invalid } = parseTrustedSources(normalized);
  if (invalid.length > 0) {
    return { ok: false, reason: 'invalid', invalid };
  }

  // 上限下沉到数据层，不只依赖路由的 zod：将来多一个写入入口（脚本 / 迁移 /
  // 桌面端命令）时这里仍拦得住。**不静默截断** —— 截断会让用户以为全部存上了。
  if (normalized.length > TRUSTED_SOURCES_MAX_ENTRIES) {
    return {
      ok: false,
      reason: 'too-many',
      limit: TRUSTED_SOURCES_MAX_ENTRIES,
      count: normalized.length,
    };
  }

  setAppMetaValue(TRUSTED_SOURCES_META_KEY, JSON.stringify(normalized));
  // 主动失效：虽然 raw 比对也能发现变化，但显式清空让「保存后立刻登录」这条
  // 路径不依赖任何隐式条件。
  cache = null;
  return { ok: true, config: getTrustedSourceConfig() };
}

/** 清空白名单（等价于只信任回环）。 */
export function clearTrustedSources(): TrustedSourceConfig {
  replaceTrustedSources([]);
  return getTrustedSourceConfig();
}

/**
 * 地址是否命中白名单（不含回环判定）。
 *
 * `null`、空串、非法地址一律 `false`。未配置白名单时恒为 `false`。
 */
export function matchesTrustedSource(address: string | null | undefined): boolean {
  return matchTrustedSourceAddress(address, load().sources);
}

/**
 * 本次请求是否来自本机**或**已声明的可信来源。
 *
 * 这是 2FA 相关判定应当使用的唯一入口：登录策略、设置页状态、「关闭两步验证」的
 * 二次因子要求三处必须用同一个函数，否则会出现「前端不要求验证码、后端却拒绝」
 * 这类自相矛盾的死锁。
 *
 * 只解析一次地址：先判回环再判白名单，避免重复走 `resolveClientAddress`。
 */
export function isTrustedSource(request: RequestOriginLike): boolean {
  const address = resolveClientAddress(request);
  if (address === null) return false;
  if (isLoopbackAddress(address)) return true;
  return matchTrustedSourceAddress(address, load().sources);
}
