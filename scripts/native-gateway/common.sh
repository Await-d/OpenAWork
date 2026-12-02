#!/usr/bin/env bash
# 本机部署脚本的公共函数；环境文件属于部署用户，按 shell 赋值格式保存。

NATIVE_GATEWAY_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
NATIVE_GATEWAY_REPO="$(cd -- "${NATIVE_GATEWAY_SCRIPT_DIR}/../.." && pwd)"
NATIVE_GATEWAY_CONFIG_DIR="${NATIVE_GATEWAY_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/openawork-gateway}"
NATIVE_GATEWAY_ENV_FILE="${NATIVE_GATEWAY_ENV_FILE:-${NATIVE_GATEWAY_CONFIG_DIR}/gateway.env}"
NATIVE_GATEWAY_SERVICE_NAME="${NATIVE_GATEWAY_SERVICE_NAME:-openawork-gateway.service}"

native_log() { printf '[本机网关] %s\n' "$*"; }
native_die() { printf '[本机网关] 错误：%s\n' "$*" >&2; exit 1; }

native_require() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || native_die "缺少命令：${name}"
  done
}

native_check_platform() {
  [ "$(uname -s)" = Linux ] || native_die '当前脚本仅支持 Linux systemd 用户服务。'
  [ "$(id -u)" != 0 ] || native_die '请使用普通用户执行，不要使用 sudo 或 root。'
  native_require node bun systemctl curl flock
  systemctl --user show-environment >/dev/null 2>&1 ||
    native_die '无法连接 systemd 用户管理器；请先登录该用户的正常会话。'
  node --input-type=module -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 13)) process.exit(1);
  ' || native_die 'Node.js 版本必须至少为 22.13。'
}

native_lock() {
  mkdir -p -- "$NATIVE_GATEWAY_CONFIG_DIR"
  exec 9>"${NATIVE_GATEWAY_CONFIG_DIR}/operation.lock"
  flock -n 9 || native_die '另一个安装或更新操作正在执行。'
}

native_load_env() {
  [ -f "$NATIVE_GATEWAY_ENV_FILE" ] || native_die "配置不存在：${NATIVE_GATEWAY_ENV_FILE}"
  set -a
  # shellcheck disable=SC1090
  source "$NATIVE_GATEWAY_ENV_FILE"
  set +a
  local jwt_secret="${JWT_SECRET:-}"
  [ "${#jwt_secret}" -ge 32 ] || native_die 'JWT_SECRET 必须至少为 32 字符。'
  [ -n "${OPENAWORK_DATA_DIR:-}" ] || native_die '请显式设置 OPENAWORK_DATA_DIR。'
  [[ "$OPENAWORK_DATA_DIR" = /* ]] || native_die 'OPENAWORK_DATA_DIR 必须是绝对路径。'
  chmod 600 -- "$NATIVE_GATEWAY_ENV_FILE"
  mkdir -p -- "$OPENAWORK_DATA_DIR"
}

native_build() {
  node "${NATIVE_GATEWAY_SCRIPT_DIR}/frontend.mjs" validate \
    "${NATIVE_GATEWAY_REPO}/apps/web/dist" "${OPENAWORK_WEB_DIST:-${NATIVE_GATEWAY_REPO}/apps/web/dist}"
  native_log '安装锁定依赖并构建当前工作区（不执行 git pull）。'
  (
    cd -- "$NATIVE_GATEWAY_REPO" || exit 1
    bun install --frozen-lockfile &&
      bun run --filter './packages/*' build &&
      bun run --filter @openAwork/agent-gateway build &&
      cp -- services/agent-gateway/src/tools/bash.txt services/agent-gateway/dist/tools/bash.txt &&
      bun run --filter @openAwork/web build
  )
}

# 前端构建源可以是仓库内的 apps/web/dist，也可以是暂存构建目录里的同名产物。
#
# **发布目标是「仓库里的 apps/web/dist」（或 OPENAWORK_WEB_DIST），绝不能把 target
# 兜底成 source**：update.sh 传进来的是暂存目录的产物，一旦 target 跟着变成暂存路径，
# `frontend.mjs prepare` 会命中「同源」分支返回空串 → 发布被跳过 → 网关换成新版而前端
# 还是旧版，新前端随后随暂存目录一起被删掉。默认配置（未设 OPENAWORK_WEB_DIST）正是
# 这条路径，所以兜底必须固定指向仓库内的 dist。
native_prepare_frontend() {
  local web_source="${1:-${NATIVE_GATEWAY_REPO}/apps/web/dist}"
  local web_target="${OPENAWORK_WEB_DIST:-${NATIVE_GATEWAY_REPO}/apps/web/dist}"
  NATIVE_GATEWAY_FRONTEND_STAGE="$(node "${NATIVE_GATEWAY_SCRIPT_DIR}/frontend.mjs" prepare \
    "${web_source}" "${web_target}")"
}

native_cleanup_frontend() {
  if [ -n "${NATIVE_GATEWAY_FRONTEND_STAGE:-}" ]; then
    rm -rf -- "$NATIVE_GATEWAY_FRONTEND_STAGE"
  fi
}

native_publish_frontend() {
  [ -n "${NATIVE_GATEWAY_FRONTEND_STAGE:-}" ] || return 0
  # OPENAWORK_WEB_DIST 未设置时与构建源同源，此时 prepare 返回空串、上面已提前返回；
  # 这里再兜一层默认值，避免 set -u 下引用未定义变量直接崩掉发布流程。
  node "${NATIVE_GATEWAY_SCRIPT_DIR}/frontend.mjs" publish \
    "${NATIVE_GATEWAY_REPO}/apps/web/dist" \
    "${OPENAWORK_WEB_DIST:-${NATIVE_GATEWAY_REPO}/apps/web/dist}" \
    "$NATIVE_GATEWAY_FRONTEND_STAGE"
  NATIVE_GATEWAY_FRONTEND_STAGE=''
}

native_check_build() {
  local web_dist="${1:-${OPENAWORK_WEB_DIST:-${NATIVE_GATEWAY_REPO}/apps/web/dist}}"
  [ -f "${NATIVE_GATEWAY_REPO}/services/agent-gateway/dist/index.js" ] ||
    native_die '网关构建产物不存在，请先构建或移除 --skip-build。'
  [ -f "${web_dist}/index.html" ] ||
    native_die "前端产物不存在：${web_dist}/index.html"
}

native_check_port() {
  if systemctl --user is-active --quiet "$NATIVE_GATEWAY_SERVICE_NAME"; then
    return 0
  fi
  node --input-type=module <<'JS'
import { createServer } from 'node:net';
const port = Number(process.env.GATEWAY_PORT || 8000);
const server = createServer();
server.once('error', (error) => {
  console.error(`端口 ${port} 不可用：${error.code}；请先停止占用端口的 Docker 或其他实例。`);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => server.close());
JS
}

native_browser() {
  local skip_install="${1:-false}" cli
  [ "${OPENAWORK_BROWSER_LIVE:-0}" = 1 ] || return 0
  cli="${NATIVE_GATEWAY_REPO}/packages/browser-automation/node_modules/playwright/cli.js"
  [ -f "$cli" ] || native_die 'Playwright 尚未安装，请执行 bun install。'
  if [ "$skip_install" != true ]; then
    node "$cli" install chromium
  fi
  native_log '实际启动 Chromium 验证浏览器依赖。'
  node --input-type=module - "${cli%/cli.js}/index.mjs" <<'JS'
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const browser = await chromium.launch({
  headless: true,
  ...(process.env.OPENAWORK_BROWSER_PATH ? { executablePath: process.env.OPENAWORK_BROWSER_PATH } : {}),
});
try {
  const page = await browser.newPage();
  await page.goto('data:text/html,<title>OpenAWork</title>');
  if ((await page.title()) !== 'OpenAWork') throw new Error('浏览器页面验证失败');
  console.log(`Chromium ${browser.version()} 启动验证通过。`);
} finally {
  await browser.close();
}
JS
}

# 健康检查预算按库体积放大，**不要把它「简化」回固定 300 次**。
#
# 网关在 listen 之前会先跑启动期库维护（单 scope 行数截断 + 阈值化 VACUUM，见
# services/agent-gateway/src/infra/db-maintenance.ts），VACUUM 要逐页重写整库，
# 期间端口根本不绑定。2026-12-01 本机实测：18 GB 的库 VACUUM 用了 203.7 秒 ——
# 固定 300s 只剩约 96s 余量，25–30 GB 的库必然超时。而超时的代价很坏：update.sh
# 判定「启动失败」并回滚构建产物（服务其实还在正常工作），运维只看到一次没有任何
# 解释的回滚。因此每 GiB 给 30s（≈实测 11s/GiB 的 6 倍，宽松但有界），下限 300s
# （小库行为与过去完全一致），上限 3600s（库体积异常时不能让健康检查挂到天荒地老）。
NATIVE_GIB_BYTES=1073741824
NATIVE_HEALTH_MIN_ATTEMPTS=300
NATIVE_HEALTH_MAX_ATTEMPTS=3600
NATIVE_HEALTH_SECONDS_PER_GIB=30

# 库路径的解析顺序与网关逐条对应（services/agent-gateway/src/infra/storage-paths.ts）：
# OPENAWORK_DATABASE_PATH > 遗留 DATABASE_URL（历史名，语义是 SQLite 路径，不是
# Postgres 连接串）> 数据目录下的 openAwork.db。调用方（update/install/gateway.sh）
# 都先跑 native_load_env，因此这三个变量在这里已就绪；仍按 set -u 安全写法取值。
native_database_path() {
  local data_dir="${OPENAWORK_DATA_DIR:-}"
  if [ -n "${OPENAWORK_DATABASE_PATH:-}" ]; then
    printf '%s' "$OPENAWORK_DATABASE_PATH"
  elif [ -n "${DATABASE_URL:-}" ]; then
    printf '%s' "$DATABASE_URL"
  elif [ -n "$data_dir" ]; then
    printf '%s/openAwork.db' "${data_dir%/}"
  fi
}

# 打印库体积（GiB，**向上取整**）。主库不存在或大小读不出来时打印 0，调用方据此
# 回落到最小预算 —— 库缺失绝不能让健康检查提前失败或无限等待。
# 主库 + -wal + -shm 一起算：WAL 很大说明还有大量页待回写，VACUUM 只会更慢。
native_database_size_gib() {
  local db_path suffix path size total=0 gib
  db_path="$(native_database_path)"
  if [ -z "$db_path" ] || [ ! -f "$db_path" ]; then
    printf '0'
    return 0
  fi
  for suffix in '' '-wal' '-shm'; do
    path="${db_path}${suffix}"
    [ -f "$path" ] || continue
    size="$(stat -c %s -- "$path" 2>/dev/null || true)"
    case "$size" in
      '' | *[!0-9]*) continue ;;
    esac
    total=$((total + size))
  done
  # 向上取整：18.03 GiB → 19 → 570s，不让「差一点点」又落回下限附近。
  gib=$(((total + NATIVE_GIB_BYTES - 1) / NATIVE_GIB_BYTES))
  printf '%s' "$gib"
}

# 纯策略：GiB（$1，向上取整后的整数）→ 健康检查次数（1s 一次）。
# max(300, GiB × 30)，封顶 3600。
native_health_attempts() {
  local gib="${1:-0}" attempts
  case "$gib" in
    '' | *[!0-9]*) gib=0 ;;
  esac
  attempts=$((gib * NATIVE_HEALTH_SECONDS_PER_GIB))
  if [ "$attempts" -lt "$NATIVE_HEALTH_MIN_ATTEMPTS" ]; then
    attempts="$NATIVE_HEALTH_MIN_ATTEMPTS"
  fi
  if [ "$attempts" -gt "$NATIVE_HEALTH_MAX_ATTEMPTS" ]; then
    attempts="$NATIVE_HEALTH_MAX_ATTEMPTS"
  fi
  printf '%s' "$attempts"
}

native_health() {
  local attempt url="http://127.0.0.1:${GATEWAY_PORT:-8000}/health"
  local db_gib attempts hint_at
  db_gib="$(native_database_size_gib)"
  attempts="$(native_health_attempts "$db_gib")"
  # 提示点按预算等比缩放（1/5）：预算 300s 时仍是原来的 60s，570s 时是 114s。
  hint_at=$((attempts / 5))
  if [ "$db_gib" -gt 0 ]; then
    native_log "健康检查预算 ${attempts}s（库 ${db_gib} GiB，启动期可能跑 VACUUM）"
  else
    native_log "健康检查预算 ${attempts}s（未读到库大小，按最小预算）"
  fi
  for ((attempt = 0; attempt < attempts; attempt++)); do
    if systemctl --user is-active --quiet "$NATIVE_GATEWAY_SERVICE_NAME" &&
      curl --fail --silent --max-time 2 "$url" >/dev/null; then
      native_log "健康检查通过：${url}"
      return 0
    fi
    # 预算的 1/5 处还没起来，明确告诉用户「可能正在瘦身」而不是让人干等。
    if [ "$attempt" -eq "$hint_at" ]; then
      native_log '启动较慢：可能正在执行启动期库维护（VACUUM），继续等待…'
    fi
    sleep 1
  done
  printf '[本机网关] 健康检查失败：%s；查看 gateway.sh logs\n' "$url" >&2
  return 1
}

native_linger() {
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]; then
    loginctl enable-linger "$(id -un)" --no-ask-password 2>/dev/null || true
  fi
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]; then
    native_log "提示：用户 linger 尚未启用，退出登录或重启后可能无法自动运行；管理员可执行 loginctl enable-linger $(id -un)。"
  fi
}

# WorkingDirectory/EnvironmentFile 的值在 systemd 249 中整体作为路径读取，不能加引号。
# ExecStart/Environment 则使用词法解析，需要引号保护路径空格。
native_write_unit() {
  local unit_file="$1" node_path bun_path
  node_path="$(readlink -f -- "$(command -v node)")"
  bun_path="$(readlink -f -- "$(command -v bun)")"
  native_unit_quote() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//%/%%}"
    printf '"%s"' "$value"
  }
  {
    printf '[Unit]\nDescription=OpenAWork 本机网关\nAfter=network.target\n\n'
    printf '[Service]\nType=simple\nWorkingDirectory=%s\n' "${NATIVE_GATEWAY_REPO//%/%%}"
    printf 'EnvironmentFile=%s\n' "${NATIVE_GATEWAY_ENV_FILE//%/%%}"
    printf 'Environment=%s\n' "$(native_unit_quote "PATH=${node_path%/*}:${bun_path%/*}:${PATH}")"
    printf 'ExecStart=%s %s\n' "$(native_unit_quote "$node_path")" "$(native_unit_quote "${NATIVE_GATEWAY_REPO}/services/agent-gateway/dist/index.js")"
    printf 'Restart=on-failure\nRestartSec=3\nTimeoutStopSec=60\nKillMode=mixed\nUMask=0077\n\n'
    printf '[Install]\nWantedBy=default.target\n'
  } >"$unit_file"
}
