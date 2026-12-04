/**
 * 设备配对（快捷登录）的纯逻辑：解析配对码、从令牌里取账号。
 *
 * 抽成独立文件而不是留在 `OnboardingModal.tsx` 里，有两个理由：
 * 1. **可测**——组件文件会连带 import `@openAwork/shared-ui` 的 `PairingPanel`
 *    （在 `apps/web` 的单测里被 alias 成手写 mock），为两个纯函数把整个弹窗拖进
 *    测试环境得不偿失；
 * 2. **同一口径**——移动端 `app/onboarding/client.tsx` 早就按「JSON 优先、回落纯
 *    token」解析配对码，Web 端若另写一份，迟早出现「手机能用的码，Web 端说格式
 *    错误」。这里把它固化成唯一实现。
 */

/** 配对码解析结果。`hostUrl` 为空表示用调用方当前的网关地址。 */
export interface ParsedPairingCode {
  hostUrl: string | null;
  token: string;
}

/**
 * 解析配对码。
 *
 * 网关的 `qrData` 是 JSON（`{ hostUrl, token }`，见 `pairingManager.generatePairingCode`），
 * 而用户也可能直接粘贴纯 token 串——两种都要接受：
 * - JSON 里 `token` 不是字符串、或为空 → 退回「整段文本当 token」，
 *   这样 `{not-json` 这类半截输入会得到一条「配对码无效」的接口错误，
 *   而不是一句与用户操作无关的「格式错误」。
 * - 空白输入返回空 token，调用方据此直接提示，不发请求。
 */
export function parsePairingCode(raw: string): ParsedPairingCode {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { hostUrl: null, token: '' };
  try {
    const parsed = JSON.parse(trimmed) as { hostUrl?: unknown; token?: unknown };
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (token.length > 0) {
      const hostUrl = typeof parsed.hostUrl === 'string' ? parsed.hostUrl.trim() : '';
      return { hostUrl: hostUrl.length > 0 ? hostUrl : null, token };
    }
  } catch {
    // 不是 JSON：按纯 token 处理（用户直接粘贴令牌串）。
  }
  return { hostUrl: null, token: trimmed };
}

/**
 * 从 access token 的 payload 里读账号。
 *
 * 配对登录只返回令牌对、没有 email，而本地登录态需要 email 才能显示当前账号。
 * JWT payload 里本来就带 `email`（网关 `issueTokenPair` 签的 `JwtPayload`），
 * 解一次 base64url 比再发一个「取当前用户」的请求便宜得多。
 *
 * 任何解析失败都返回空串——这是展示用信息，不值得让一次成功登录因此失败。
 */
export function readEmailFromAccessToken(accessToken: string): string {
  const payload = accessToken.split('.')[1];
  if (!payload) return '';
  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    // base64url 去掉了 padding，而 `atob` 对不合法长度会抛——先补回去。
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { email?: unknown };
    return typeof parsed.email === 'string' ? parsed.email : '';
  } catch {
    return '';
  }
}
