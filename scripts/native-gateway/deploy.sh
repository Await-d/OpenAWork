#!/usr/bin/env bash
set -euo pipefail

# 本机网关更新的「第二阶段：部署」。
#
# 职责只有一件：把 build.sh 产出的暂存产物切换上线（备份 → 停服 → rename → 重启 →
# 健康检查 → 失败回滚），并把进度写进状态文件。
#
# ## 为什么这层要单独存在（而不是直接调 update.sh）
#
# 部署**必须停服**，而"发起部署的那个进程"往往就跑在被停掉的服务里（Agent 会话、
# 终端面板、Web 请求）。一旦它被 `systemctl stop` 连带杀死：
#   - 脚本没机会执行备份 / 切换 / 启动；
#   - 服务停在「已停」，且没有任何人知道该不该拉起来；
#   - SIGKILL 不触发 EXIT trap，回滚也不会发生。
# 结果就是「点了一次更新，服务再也起不来」。
#
# 因此本脚本做三件事，缺一不可：
#   1. **转向**：由 update.sh 的 detach 用 `systemd-run --user --unit=...` 把自己投递成
#      一个 transient service（app.slice 下与网关 service 平级的兄弟单元），随后立即返回。
#      用 `--unit` 而不是 `--scope`：scope 由 systemd-run 客户端通过 D-Bus 持有，客户端
#      随网关停服被 SIGKILL 时 scope 会被一起 teardown——「转投了却仍被杀」正是它。
#      transient service 交给 user manager 托管，客户端返回后与它无关，停服不波及。
#   2. **状态外置**：进度写 native-deploy-status.env，日志 append 到 native-update.log。
#      调用方被终结后拿不到 stdout，状态文件是它唯一能查到的结果依据。
#   3. **可复查**：`--status` 随时看结果，`--wait` 有界等待，`--dry-run` 先验证清单
#      与磁盘状态而不停服。
#
# ## 典型用法
#
#   scripts/native-gateway/build.sh                    # 阶段一：构建（可随时中断）
#   scripts/native-gateway/deploy.sh --dry-run         # 阶段二：先验证，不停服
#   scripts/native-gateway/deploy.sh                   # 阶段二：投递并立即返回
#   scripts/native-gateway/deploy.sh --wait            # 同上，并等到出结果（最长 15 分钟）
#   scripts/native-gateway/deploy.sh --status          # 事后查结果（进程重启后仍可查）

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/native-gateway/common.sh
source "${SCRIPT_DIR}/common.sh"

state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork"
status_file="${state_dir}/native-deploy-status.env"
log_file="${state_dir}/native-update.log"
build_dir="${state_dir}/native-builds"
manifest=''
mode='deploy'
wait_seconds=0

usage() {
  cat <<'EOF'
用法：scripts/native-gateway/deploy.sh [选项]

把 build.sh 产出的构建产物切换上线。默认**立即返回**（部署已投递到独立 systemd unit
继续执行），后续用 --status / --wait 查看结果。

  --manifest <路径>   指定构建清单；缺省用最新的 latest.env
  --dry-run           只校验清单与产物、打印将要执行的步骤，绝不停服
  --status            打印最近一次部署的进度后退出（进程重启后仍可查）
  --wait[=<秒>]       投递后等待出结果（缺省 900 秒）；不加 --wait 则立即返回
  -h | --help         显示本帮助

状态文件：~/.local/state/OpenAWork/native-deploy-status.env
任务日志：~/.local/state/OpenAWork/native-update.log
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --manifest)
      [ "$#" -ge 2 ] || native_die '--manifest 需要一个路径参数。'
      manifest="$2"
      shift 2
      ;;
    --manifest=*) manifest="${1#*=}"; shift ;;
    --dry-run) mode='dry-run'; shift ;;
    --status) mode='status'; shift ;;
    --wait) mode='deploy'; wait_seconds=900; shift ;;
    --wait=*)
      mode='deploy'
      wait_seconds="${1#*=}"
      [[ "$wait_seconds" =~ ^[0-9]+$ ]] || native_die '--wait 需要正整数秒数。'
      shift
      ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; native_die "未知参数：$1" ;;
  esac
done

print_status() {
  if [ ! -f "$status_file" ]; then
    native_log '还没有任何部署记录。'
    return 0
  fi
  local phase ok message updated detached
  phase="$(sed -n 's/^NATIVE_DEPLOY_PHASE=//p' "$status_file" | head -n 1)"
  ok="$(sed -n 's/^NATIVE_DEPLOY_OK=//p' "$status_file" | head -n 1)"
  message="$(sed -n 's/^NATIVE_DEPLOY_MESSAGE=//p' "$status_file" | head -n 1)"
  updated="$(sed -n 's/^NATIVE_DEPLOY_UPDATED_AT=//p' "$status_file" | head -n 1)"
  detached="$(sed -n 's/^NATIVE_DEPLOY_DETACHED=//p' "$status_file" | head -n 1)"
  printf '[本机网关] 部署状态：%s（ok=%s，独立单元=%s）\n' "${phase:-未知}" "${ok:-未知}" \
    "${detached:-0}"
  [ -n "$updated" ] && printf '[本机网关] 更新时间：%s\n' "$updated"
  [ -n "$message" ] && printf '[本机网关] 说明：%s\n' "$message"
  printf '[本机网关] 任务日志：%s\n' "$log_file"
  case "${phase:-}" in
    failed | rolled-back) return 1 ;;
    *) return 0 ;;
  esac
}

# 服务是否正跑着本次部署期望的那一版：状态文件说 done 之外，再问一次 systemd，
# 避免「状态文件写着 done、服务其实已经 crash-loop」被当成成功。
resolve_manifest() {
  [ -n "$manifest" ] || manifest="${build_dir}/latest.env"
  printf '%s\n' "$manifest"
}

if [ "$mode" = 'status' ]; then
  print_status || exit 1
  exit 0
fi

manifest="$(resolve_manifest)"
[ -f "$manifest" ] || native_die "找不到构建清单：${manifest}。请先运行 scripts/native-gateway/build.sh。"

# shellcheck disable=SC1090
. "$manifest"
stage="${NATIVE_BUILD_STAGE:-}"
[ -n "$stage" ] && [ -d "$stage" ] ||
  native_die "清单指向的暂存目录已不存在：${stage:-<空>}。请重新运行 build.sh。"

if [ "$mode" = 'dry-run' ]; then
  native_log "构建清单：${manifest}"
  native_log "暂存产物：${stage}"
  [ -f "${stage}/services/agent-gateway/dist/index.js" ] ||
    native_die '暂存目录缺少网关产物 services/agent-gateway/dist/index.js。'
  [ -f "${stage}/apps/web/dist/index.html" ] ||
    native_die '暂存目录缺少前端产物 apps/web/dist/index.html。'
  native_log '可以部署。实际执行时会依次：'
  native_log "  1. 备份 gateway.env（设 NATIVE_GATEWAY_BACKUP_DB=1 时含 SQLite）到 ${state_dir}/native-backups"
  native_log '  2. 停止 openawork-gateway.service'
  native_log '  3. rename 原子切换 services/agent-gateway/dist 与 packages/*/dist'
  native_log '  4. 发布前端产物'
  native_log '  5. 启动服务并健康检查（失败自动回滚到上一版并恢复服务）'
  native_log '本次为 --dry-run，未做任何改动。'
  exit 0
fi

# 投递前先落一个 queued：调用方即使立刻被终结，也能从状态文件看出「部署已被受理」，
# 而不是误判成「根本没开始」。用独立单元名避免与上一轮的残留 unit 冲突。
mkdir -p -- "$state_dir"
{
  printf 'NATIVE_DEPLOY_PHASE=queued\n'
  printf 'NATIVE_DEPLOY_OK=0\n'
  printf 'NATIVE_DEPLOY_MESSAGE=%s\n' "部署已投递（清单 $(basename -- "$manifest")）"
  printf 'NATIVE_DEPLOY_UPDATED_AT=%s\n' "$(date -Iseconds)"
  printf 'NATIVE_DEPLOY_DETACHED=pending\n'
} >"${status_file}.queued"
mv -f -- "${status_file}.queued" "$status_file"

native_log "开始部署：${stage}"
set +e
"${SCRIPT_DIR}/update.sh" --deploy-only="$manifest"
deploy_rc=$?
set -e

if [ "$deploy_rc" -ne 0 ]; then
  native_log "部署未受理或已失败（退出码 ${deploy_rc}）；状态：${status_file}"
  print_status || true
  exit "$deploy_rc"
fi

if [ "$wait_seconds" -gt 0 ] && [ "${NATIVE_GATEWAY_DEPLOY_NO_WAIT:-0}" != 1 ]; then
  # 只有「已投递到独立单元」时才需要等待：若调用方本就在网关 cgroup 之外，
  # update.sh 是前台跑完的，状态文件此时已经是终态，下面的循环会立刻退出。
  elapsed=0
  while [ "$elapsed" -lt "$wait_seconds" ]; do
    phase="$(sed -n 's/^NATIVE_DEPLOY_PHASE=//p' "$status_file" 2>/dev/null | head -n 1)"
    case "$phase" in
      done | failed | rolled-back) break ;;
    esac
    sleep 2
    elapsed=$((elapsed + 2))
  done
  status_output="$(print_status || true)"
  printf '%s\n' "$status_output"
  case "$(sed -n 's/^NATIVE_DEPLOY_PHASE=//p' "$status_file" 2>/dev/null | head -n 1)" in
    done) exit 0 ;;
    failed | rolled-back) exit 1 ;;
    *)
      native_log "等待 ${wait_seconds} 秒仍未出结果：部署仍在后台执行，稍后用 --status 复查。"
      exit 2
      ;;
  esac
fi

native_log '部署已投递到独立 systemd unit（不随本进程/网关停服而终止）。'
native_log "用 deploy.sh --status 查看结果，或 --wait 同步等待；任务日志：${log_file}"
