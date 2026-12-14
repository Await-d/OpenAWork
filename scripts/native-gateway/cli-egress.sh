#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/native-gateway/common.sh
source "${SCRIPT_DIR}/common.sh"

# 非登录 shell（systemd-run / cron）的 PATH 不含 fnm / bun 安装目录，
# 直接调 node 会 "缺少命令"。这里补上常见位置，避免 detached 运行时假失败。
case ":${PATH}:" in
  *":${HOME}/.bun/bin:"*) ;;
  *) export PATH="${HOME}/.bun/bin:${HOME}/.local/bin:${PATH}" ;;
esac

# cli-egress.mjs 是纯 ESM，node 与 bun 都能跑；优先 node。
if command -v node >/dev/null 2>&1; then
  js_runtime=node
elif command -v bun >/dev/null 2>&1; then
  js_runtime=bun
else
  native_die '需要 node 或 bun 之一'
fi

usage() {
  cat <<'EOF'
用法：scripts/native-gateway/cli-egress.sh [选项]

把本机网关的 `/v1` 出口接给 OpenAWork CLI（`oaw`）：确保 gateway.env 里有
`OPENAWORK_CLI_API_KEY`，重启网关，再按 `/v1/models` 重写 `~/.oaw/config.toml`。

  （无参数）              写密钥（缺失时）→ 重启网关 → 重写 oaw 配置
  --rewrite-oaw-config   只重写 ~/.oaw/config.toml，不重启（网关必须已在跑）
  --write-token-only     只写密钥到 gateway.env，不重启、不改 oaw 配置
  --print-token          只打印当前密钥后退出（排查用；会输出到终端）
  -h | --help            显示本帮助

环境：
  OAW_CONFIG_PATH        覆盖 oaw 配置文件路径（默认 ~/.oaw/config.toml）

注意：重启会中断当前正在跑的 Agent 会话（含发起本命令的会话）。在会话里执行时，
请把本脚本交给 detached 进程运行，例如：
  systemd-run --user --collect --unit=oaw-egress-setup \
    bash scripts/native-gateway/cli-egress.sh
EOF
}

mode='apply'
for argument in "$@"; do
  case "$argument" in
    --rewrite-oaw-config) mode='config-only' ;;
    --write-token-only) mode='write-token' ;;
    --print-token) mode='print-token' ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; native_die "未知参数：${argument}" ;;
  esac
done

[ -f "$NATIVE_GATEWAY_ENV_FILE" ] || native_die "配置不存在：${NATIVE_GATEWAY_ENV_FILE}"

read_token() {
  sed -n 's/^OPENAWORK_CLI_API_KEY=//p' "$NATIVE_GATEWAY_ENV_FILE" | tail -n 1
}

token="$(read_token)"
if [ "$mode" = 'print-token' ]; then
  [ -n "$token" ] || native_die 'gateway.env 里还没有 OPENAWORK_CLI_API_KEY'
  printf '%s\n' "$token"
  exit 0
fi

if [ -z "$token" ]; then
  # 不依赖 node 生成随机数：/dev/urandom 在任何 shell 里都可用。
  token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  # 追加而不是重写：gateway.env 里还有 JWT_SECRET 等由 install.sh 生成的值。
  printf '\n# OpenAWork CLI 的 /v1 出口凭据（scripts/native-gateway/cli-egress.sh 生成）\nOPENAWORK_CLI_API_KEY=%s\n' "$token" >>"$NATIVE_GATEWAY_ENV_FILE"
  chmod 600 -- "$NATIVE_GATEWAY_ENV_FILE"
  native_log "已写入 OPENAWORK_CLI_API_KEY"
fi

if [ "$mode" = 'write-token' ]; then
  native_log '已写入密钥；重启网关后再跑 --rewrite-oaw-config（或直接跑本脚本不带参数）'
  exit 0
fi

if [ "$mode" = 'apply' ]; then
  native_log "重启 ${NATIVE_GATEWAY_SERVICE_NAME}"
  systemctl --user restart "$NATIVE_GATEWAY_SERVICE_NAME"
  native_load_env
  native_health
fi

egress_base_url="http://127.0.0.1:${GATEWAY_PORT:-8000}"
EGRESS_BASE_URL="$egress_base_url" EGRESS_TOKEN="$token" "$js_runtime" "${SCRIPT_DIR}/cli-egress.mjs"

native_log "完成：oaw 现在默认走本机网关（${egress_base_url}/v1）"
