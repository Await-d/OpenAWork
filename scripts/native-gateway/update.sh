#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/native-gateway/common.sh
source "${SCRIPT_DIR}/common.sh"

usage() {
  cat <<'EOF'
用法：scripts/native-gateway/update.sh [--build-only | --deploy-only[=清单路径]]
       [--skip-build] [--skip-browser-install]

默认行为（不带模式参数）等价于「构建 → 部署」一次跑完，保持既有调用方兼容。

--build-only
  只构建：在仓库内的 .native-build-* 暂存目录产出后端与前端产物，写一份构建清单
  （~/.local/state/OpenAWork/native-builds/<stamp>.env，并更新 latest.env）后退出。
  **不停服、不动线上产物**，因此可以在网关内部安全执行；被中途打断只会留下一个
  可清理的暂存目录，不影响正在运行的服务。

--deploy-only[=清单路径]
  只部署：读构建清单（缺省取 latest.env），备份配置、停服、rename 原子
  切换产物、重启、健康检查；失败自动回滚到上一版并恢复服务。
  **不能在网关内部前台执行**——本模式会自动用 `systemd-run --user --unit=...` 把自己
  转投成一个 transient service（与 openawork-gateway.service 平级）后立即返回，
  因此「调用方（网关进程 / Agent 会话）在部署途中被终结」不会中断部署，也不会留下
  「服务已停、没人拉起」的状态。进度写 native-deploy-status.env，配合 deploy.sh
  --status / --wait 查询。

--skip-build      不构建、不发布前端，直接使用当前已部署产物（与 deploy-only 互斥）。
--skip-browser-install  跳过 Chromium 安装，但仍做启动验证。
-h | --help       显示本帮助。

健康检查失败会自动回滚到上一版产物并恢复服务。
不自动拉取 Git，不覆盖配置；原先停止的服务保持停止。
备份默认在 ~/.local/state/OpenAWork/native-backups，可通过 NATIVE_GATEWAY_BACKUP_DIR 覆盖。
每类备份保留最新 NATIVE_GATEWAY_BACKUP_KEEP 份（默认 1），更早的自动清理；
空间不足时继续按最旧优先清理。旧前端只保留最新一份 .previous，
旧构建产物保留最新一份 .previous-<stamp>（失败产物另存 .failed-<stamp>）。
默认只备份 gateway.env；设 NATIVE_GATEWAY_BACKUP_DB=1 才额外备份 SQLite
（含 -wal / -shm，代价是要按文件峰值预留空间，常见情况高达十几 GB）。
开启整库备份时会在**停服之前**预检空间，空间不足则放弃、服务不会中断一次；
失败提示会给出差额、库文件里可回收的空洞量（freelist）与三条出路。
设 NATIVE_GATEWAY_KEEP_STAGE=1 可保留构建暂存目录以便排查。
EOF
}

skip_build=false
skip_browser=false
build_only=false
deploy_only=false
deploy_manifest=''
for argument in "$@"; do
  case "$argument" in
    --skip-build) skip_build=true ;;
    --skip-browser-install) skip_browser=true ;;
    --build-only) build_only=true ;;
    --deploy-only) deploy_only=true ;;
    --deploy-only=*) deploy_only=true; deploy_manifest="${argument#*=}" ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; native_die "未知参数：${argument}" ;;
  esac
done
if [ "$build_only" = true ] && [ "$deploy_only" = true ]; then
  native_die '--build-only 与 --deploy-only 不能同时使用。'
fi
if [ "$deploy_only" = true ] && [ "$skip_build" = true ]; then
  native_die '--deploy-only 已表示「不构建」，不要再叠加 --skip-build。'
fi

# 备份保留策略在 trap 里也要用，故提前声明，避免 set -u 下引用未定义变量。
backup_root=''
backup_keep=''
backup_partial=''
# 构建清单与部署进度：只在两阶段模式下生效。
build_manifest_dir="${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-builds"
deploy_status_file=''
deploy_log_hint=''
keep_stage_on_success=false
if [ "$deploy_only" = true ]; then
  deploy_status_file="${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-deploy-status.env"
  deploy_log_hint="${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-update.log"
fi

# 目录名内嵌 YYYYMMDD-HHMMSS，按名称倒序即最新在前，不依赖 mtime。
# 名称不符合约定的一律跳过，避免误删手工放入的目录。
native_backup_dirs() {
  local root="$1" prefix="$2"
  find "$root" -mindepth 1 -maxdepth 1 -type d -name "${prefix}-*" -printf '%f\n' 2>/dev/null |
    grep -E "^${prefix}-[0-9]{8}-[0-9]{6}-[A-Za-z0-9]+$" |
    sort -r || true
}

# 用 command -p 调系统 rm：跳过 shell 函数并使用默认 PATH，
# 避免 rm 被包装成「移入回收站」时备份看似清理、实则未释放空间。
native_remove_backup() {
  command -p rm -rf --one-file-system -- "$1"
}

# 只保留每类（update / docker-migration）最新的若干份备份。
# 单片全量数据库快照可达数 GB，无上限时 native-backups 会随每次更新持续堆积。
native_prune_backups() {
  local root="$1" keep="$2" prefix name index
  local -a names=()
  for prefix in update docker-migration; do
    mapfile -t names < <(native_backup_dirs "$root" "$prefix")
    index=0
    for name in "${names[@]}"; do
      index=$((index + 1))
      if ((index > keep)); then
        native_remove_backup "${root:?}/${name}"
        native_log "清理旧备份：${root}/${name}"
      fi
    done
  done
  # 被 SIGKILL 打断的备份会留下 .partial-* 半成品：它不匹配正式命名，
  # 上面的规则永远清不到，必须单独回收，否则每次失败都白占一份整库空间。
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    native_remove_backup "${root:?}/${name}"
    native_log "清理未完成的备份：${root}/${name}"
  done < <(find "$root" -mindepth 1 -maxdepth 1 -type d -name '.partial-*' -printf '%f\n' 2>/dev/null || true)
}

native_free_kb() {
  df -Pk -- "$1" | awk 'NR == 2 { print $4 }'
}

# 备份是整库快照，单片可达数 GB。保留策略清完仍不够时，按「最旧优先」继续删，
# 避免历史备份占满磁盘后本次更新直接失败；删光仍不足则明确报错，绝不写半截备份。
native_reserve_backup_space() {
  local root="$1" required_kb="$2" margin_kb=$((512 * 1024))
  local needed=$((required_kb + margin_kb)) free prefix oldest
  free="$(native_free_kb "$root")"
  ((free >= needed)) && return 0
  native_log "备份空间不足：需要 $((needed / 1024)) MiB，可用 $((free / 1024)) MiB；按最旧优先清理历史备份。"
  # update-* 是可回滚点，docker-migration-* 是迁移快照，先让位给前者。
  for prefix in update docker-migration; do
    while ((free < needed)); do
      oldest="$(native_backup_dirs "$root" "$prefix" | tail -n 1)"
      [ -n "$oldest" ] || break
      native_remove_backup "${root:?}/${oldest}"
      native_log "空间不足，清理旧备份：${root}/${oldest}"
      free="$(native_free_kb "$root")"
    done
    ((free >= needed)) && return 0
  done
  native_log "可用空间仍不足：需要 $((needed / 1024)) MiB，可用 $((free / 1024)) MiB。"
  return 1
}

# 数据库备份需要预留的空间（KiB）。
#
# 备份是**逐文件真实拷贝**：ext4 不支持 reflink，`cp --reflink=auto` 会静默退化成
# 全量复制，因此必须按「主库 + -wal + -shm 的字节数」预留，不能按「实际数据量」估。
# 注意库文件里可能有一半是 freelist 空洞（已删未回收的页），这部分也会被一起拷走
# ——这正是「备份需求等于文件峰值大小」的来源，也是空间不足时的头号浪费项。
native_database_backup_required_kb() {
  local db_path="$1" suffix size total=0
  for suffix in '' '-wal' '-shm'; do
    [ -f "${db_path}${suffix}" ] || continue
    size="$(stat -c %s -- "${db_path}${suffix}" 2>/dev/null || printf '0')"
    total=$((total + size / 1024 + 1))
  done
  printf '%s\n' "$total"
}

# 库文件里有多少 MiB 属于「已删未回收」的空洞（freelist）。
#
# 只用于空间不足时的提示：告诉用户「重启一次网关能回收多少」比一句「空间不足」
# 有用得多。读不到（库不存在 / bun 不在 PATH / 库被独占）时返回 0，提示里少一行即可，
# 绝不因此让更新失败。
native_database_reclaimable_mb() {
  local db_path="$1"
  [ -f "$db_path" ] || {
    printf '0\n'
    return 0
  }
  command -v bun >/dev/null 2>&1 || {
    printf '0\n'
    return 0
  }
  bun -e '
    const { Database } = require("bun:sqlite");
    const db = new Database(process.argv[1], { readonly: true });
    const pageSize = db.query("PRAGMA page_size").get().page_size;
    const freelist = db.query("PRAGMA freelist_count").get().freelist_count;
    db.close();
    console.log(Math.round((freelist * pageSize) / 1048576));
  ' "$db_path" 2>/dev/null || printf '0\n'
}

# 整库备份需要预留多少空间（KiB）；内存库返回 0。
# 调用点只在 NATIVE_GATEWAY_BACKUP_DB=1 时才会走到这里。
native_backup_required_kb() {
  local db_path="$1"
  if [ "$db_path" = ':memory:' ]; then
    printf '0\n'
    return 0
  fi
  native_database_backup_required_kb "$db_path"
}

# 空间不足时的可执行出路。
#
# 只说「空间不足，已放弃本次更新」等于把问题原样丢回给用户：他既不知道差多少，
# 也不知道这个库有一半是空洞、更不知道重启一次就能回收。这里把三件事说清：
# 差额、可回收的空洞量、以及三条按代价排序的出路。
native_report_backup_shortage() {
  local root="$1" required_kb="$2" db_path="$3"
  local free_kb shortfall_mb db_mb reclaim_mb
  free_kb="$(native_free_kb "$root")"
  # 报「含 512 MiB 余量」的总需求：native_reserve_backup_space 判定用的就是它，
  # 只说库文件体积会让用户按自己的算式复核，然后发现「明明够」却还是失败。
  db_mb=$(((required_kb + 512 * 1024) / 1024))
  shortfall_mb=$(((required_kb + 512 * 1024 - free_kb) / 1024))
  # 负差额说明调用点在 reserve 通过之后误用（正常路径不会走到这里）；clamp 到 0
  # 而不是打印「差 -415 MiB」这种自相矛盾的文案。
  [ "$shortfall_mb" -gt 0 ] || shortfall_mb=0
  native_log "备份需要 ${db_mb} MiB（含 512 MiB 余量），可用 $((free_kb / 1024)) MiB，差 ${shortfall_mb} MiB。"
  reclaim_mb="$(native_database_reclaimable_mb "$db_path")"
  if [ "$reclaim_mb" -gt 0 ]; then
    native_log "库文件里约 ${reclaim_mb} MiB 是已删未回收的空洞（freelist），备份会把空洞一起拷走；"
    native_log "重启一次网关即可在启动维护里回收它（需要可用空间 ≥ 回收后体积 × 1.2）。"
  fi
  native_log '可选出路：'
  native_log "  ① 重启网关回收空洞：systemctl --user restart ${NATIVE_GATEWAY_SERVICE_NAME}"
  native_log "  ② 清理历史备份与构建暂存：${root}、${NATIVE_GATEWAY_REPO}/.native-build-*"
  native_log '  ③ 不设 NATIVE_GATEWAY_BACKUP_DB（默认只备份配置，新版本若写坏数据库将没有回滚点）'
}

# —— 构建产物的暂存构建与原子切换 ——
#
# 网关运行时会直接加载 services/agent-gateway/dist 与 packages/*/dist。旧流程在这两个
# 目录里原地构建，代价是：tsc 逐文件覆写期间，运行中的进程一旦动态 import 就可能读到
# 半截模块而崩溃；bun install 还会重排 node_modules；失败时也没有任何回滚点。
# 现在改为三段式：
#   1. 在仓库同分区的 .native-build-* 暂存目录里构建（线上产物完全不被触碰）；
#   2. 停服窗口内用 rename 切换（同一文件系统上瞬时完成），旧产物留作 .previous-<stamp>；
#   3. 健康检查失败时按发布清单反向 rename 回滚，再用旧产物启动。
build_stage=''
artifact_stamp=''
artifact_manifest=''

native_stage_create() {
  build_stage="$(mktemp -d "${NATIVE_GATEWAY_REPO}/.native-build-$(date +%Y%m%d-%H%M%S)-XXXXXX")"
  native_log "构建暂存目录：${build_stage}"
}

# —— 两阶段模式（build.sh / deploy.sh）共用的清单与进度 ——
#
# --build-only 把产物留在暂存目录并写下清单；--deploy-only 读清单完成切换。
# 清单用 KEY=VALUE 而不是 JSON：deploy 阶段 source 它即可，不引入 jq 依赖。
native_write_build_manifest() {
  local manifest base
  mkdir -p -- "$build_manifest_dir"
  # 暂存目录名以 `.native-build-` 开头，直接用 basename 会让清单文件也以点开头——
  # `ls` 默认看不见它，排查「清单在哪」时反而得多跑一次 find。去掉前导点。
  base="$(basename -- "$build_stage")"
  base="${base#.}"
  manifest="${build_manifest_dir}/${base}.env"
  {
    printf 'NATIVE_BUILD_STAGE=%s\n' "$build_stage"
    printf 'NATIVE_BUILD_WEB_DIST=%s\n' "${build_stage}/apps/web/dist"
    printf 'NATIVE_BUILD_REPO=%s\n' "$NATIVE_GATEWAY_REPO"
    printf 'NATIVE_BUILD_CREATED_AT=%s\n' "$(date -Iseconds)"
  } >"$manifest"
  ln -sfn -- "$manifest" "${build_manifest_dir}/latest.env"
  printf '%s\n' "$manifest"
}

native_read_build_manifest() {
  local manifest="$1"
  [ -f "$manifest" ] || native_die "构建清单不存在：${manifest}。请先运行 scripts/native-gateway/build.sh。"
  # shellcheck disable=SC1090
  . "$manifest"
  [ -n "${NATIVE_BUILD_STAGE:-}" ] && [ -d "${NATIVE_BUILD_STAGE:-}" ] ||
    native_die "构建清单指向的暂存目录已不存在：${NATIVE_BUILD_STAGE:-<空>}。请重新运行 build.sh。"
  build_stage="$NATIVE_BUILD_STAGE"
}

# 部署进度写独立状态文件而不是只打 stdout：调用方（网关 / Agent 会话）在部署途中
# 完全可能被停服或断流而收不到输出，状态文件是它日后唯一能查到的结果依据。
native_report_phase() {
  local phase="$1" ok="$2" message="${3:-}" tmp
  [ -n "$deploy_status_file" ] || return 0
  mkdir -p -- "$(dirname -- "$deploy_status_file")"
  tmp="${deploy_status_file}.tmp"
  {
    printf 'NATIVE_DEPLOY_PHASE=%s\n' "$phase"
    printf 'NATIVE_DEPLOY_OK=%s\n' "$ok"
    printf 'NATIVE_DEPLOY_MESSAGE=%s\n' "$message"
    printf 'NATIVE_DEPLOY_UPDATED_AT=%s\n' "$(date -Iseconds)"
    printf 'NATIVE_DEPLOY_DETACHED=%s\n' "${OPENAWORK_NATIVE_UPDATE_DETACHED:-0}"
  } >"$tmp"
  mv -f -- "$tmp" "$deploy_status_file"
}

native_stage_cleanup() {
  [ -n "$build_stage" ] || return 0
  # --build-only 成功退出时必须保住暂存目录：它就是产物本体，删掉等于白构建。
  if [ "$keep_stage_on_success" = true ]; then
    native_log "构建暂存目录保留给后续部署：${build_stage}"
    build_stage=''
    return 0
  fi
  if [ "${NATIVE_GATEWAY_KEEP_STAGE:-0}" = 1 ]; then
    native_log "按要求保留构建暂存目录：${build_stage}"
    build_stage=''
    return 0
  fi
  native_remove_backup "$build_stage"
  build_stage=''
}

# 暂存同步的排除清单——**唯一来源**。
#
# 预检（`--dry-run --stats`）与真实同步必须用同一份清单：两处各写一份时，预检
# 估出的字节数会与实际拷贝脱节，出现「预检说够、同步照样把盘写满」，比不预检更糟。
#
# `cli/` 整体排除：它是上游 Rust crate（cargo 工程，不在 bun workspaces 里），
# 网关的构建、发布、回滚都不依赖它。而一次 `cargo build` 的 target 目录实测 68 GB，
# 留在同步范围里会让暂存拷贝直接超出剩余磁盘——现场就是 73.5 GB 要拷进 31 GB，
# rsync 接收端写满磁盘后退出，发送端只报一句 `write error: Broken pipe (32)`。
NATIVE_STAGE_RSYNC_EXCLUDES=(
  --exclude '/.git/'
  --exclude '/.builds/'
  --exclude '/temp/'
  --exclude '/deploy/'
  --exclude '/.native-build-*'
  --exclude 'node_modules/'
  --exclude 'dist/'
  --exclude '.expo/'
  --exclude '/apps/desktop/src-tauri/target/'
  --exclude '/cli/'
  --exclude '*.tsbuildinfo'
)

# 同步前算清「要拷多少、能装多少」。
#
# 写满磁盘的代价不止本次构建失败：网关日志与 SQLite 的 WAL 也在同一分区，盘满时
# 它们会一起写失败。而 rsync 在这种情形下给出的是一句 `Broken pipe (32)`——接收端
# 写满即退出，发送端只看得到管道断开，根因和差额都不可见。这里用同一份排除清单做
# 一次 `--dry-run --stats`，把「Total file size」当需求下限，另加 512 MiB 余量
# 覆盖目录项、rsync 临时文件与同步期间的其他写入者。
native_stage_reserve_space() {
  local stage="$1" required_kb free_kb
  # `|| true` 不可省：pipefail 下 rsync 非零退出会让整条赋值返回非零，
  # `set -e` 随即终止脚本，下面的兜底分支就永远走不到。
  required_kb="$(LC_ALL=C rsync -a --dry-run --stats \
    "${NATIVE_STAGE_RSYNC_EXCLUDES[@]}" \
    "${NATIVE_GATEWAY_REPO}/" "${stage}/" 2>/dev/null |
    sed -n 's/^ *Total file size: *\([0-9][0-9,]*\) bytes$/\1/p' | tr -d ',')" || true
  if [ -z "$required_kb" ]; then
    # 估不出来不该拦住构建：让真实同步去暴露 rsync 的原始报错更有信息量。
    native_log '无法估算同步体积，跳过磁盘空间预检。'
    return 0
  fi
  required_kb=$((required_kb / 1024 + 1 + 512 * 1024))
  free_kb="$(native_free_kb "$stage")"
  if ((free_kb < required_kb)); then
    native_log "同步需要 $((required_kb / 1024)) MiB（含 512 MiB 余量），可用 $((free_kb / 1024)) MiB，差 $(((required_kb - free_kb) / 1024)) MiB。"
    native_log '可选出路：'
    native_log "  ① 清理 Rust 构建缓存：cargo clean --manifest-path \"${NATIVE_GATEWAY_REPO}/cli/Cargo.toml\""
    native_log "  ② 清理历史备份与构建暂存：${NATIVE_GATEWAY_BACKUP_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-backups}、${NATIVE_GATEWAY_REPO}/.native-build-*"
    native_die '磁盘空间不足，已放弃本次构建（线上产物未改动）。'
  fi
  native_log "同步体积预检：需要 $((required_kb / 1024)) MiB，可用 $((free_kb / 1024)) MiB。"
}

# 复制源码到暂存目录，排除必须从零生成或体积过大的内容。
# 暂存目录放在仓库内部，因此与线上产物同一文件系统，后续 rename 才是瞬时完成的。
native_stage_sync() {
  native_require rsync
  native_stage_reserve_space "$build_stage"
  rsync -a "${NATIVE_STAGE_RSYNC_EXCLUDES[@]}" \
    "${NATIVE_GATEWAY_REPO}/" "${build_stage}/"
}

# 复用仓库已安装的依赖（暂存目录内不跑 bun install：依赖有数 GB，磁盘紧张时不现实）。
#
# 注意 bun 的安装布局：依赖并不集中到根 node_modules，而是**每个 workspace 包各自一份**
# （实测 23 个 node_modules：根、packages/*、apps/*、services/*）。因此必须逐个目录建
# 符号链接，只在根目录建会得到「找不到 zod / @types/node 」的编译失败。
# 目录本身建成真实目录、条目逐个 symlink 到仓库里的实体：这样构建期间新增的缓存文件
# 落在暂存目录里，不会反向污染正在运行的线上依赖。
# `@openAwork/*` 是唯一例外——必须指回暂存目录里的包，否则 tsc 解析裸模块名会读到线上
# 旧 dist 的声明文件，出现「构建通过但类型还是上一版」。
native_stage_link_workspace() {
  local stage="$1" repo="$NATIVE_GATEWAY_REPO"
  local dir rel target entry name pkg pkg_name

  # 根 node_modules 里的 scope 目录要覆盖全部 workspace 包（仓库根那份可能只有一部分）。
  mkdir -p -- "${stage}/node_modules/@openAwork"
  for pkg in "$stage"/packages/*/; do
    [ -f "${pkg}package.json" ] || continue
    pkg_name="$(basename -- "$pkg")"
    [ -d "$repo/packages/$pkg_name" ] || continue
    ln -sfn -- "$stage/packages/$pkg_name" "${stage}/node_modules/@openAwork/$pkg_name"
  done

  while IFS= read -r dir; do
    rel="${dir#"$repo"/}"
    [ "$rel" = "$dir" ] && continue
    target="$stage/$rel"
    mkdir -p -- "$target"
    for entry in "$dir"/* "$dir"/.[!.]*; do
      [ -e "$entry" ] || continue
      name="$(basename -- "$entry")"
      [ "$name" = '@openAwork' ] && continue
      ln -sfn -- "$entry" "$target/$name"
    done
    if [ -d "$dir/@openAwork" ]; then
      mkdir -p -- "$target/@openAwork"
      for pkg in "$dir"/@openAwork/*; do
        [ -e "$pkg" ] || continue
        pkg_name="$(basename -- "$pkg")"
        [ -d "$stage/packages/$pkg_name" ] || continue
        ln -sfn -- "$stage/packages/$pkg_name" "$target/@openAwork/$pkg_name"
      done
    fi
  # 排除模式用**相对 glob**（`*/...`）而不是把仓库绝对路径拼进去：路径里一旦带
  # `[` / `*` / `?`，嵌入绝对路径的 -path 模式就匹配不上，暂存目录自己的 node_modules
  # 会被收进列表，然后在暂存目录里给自己建一套指回自身的符号链接。
  # 注意：注释**不能**插在 find 的续行之间——`\` 后跟注释行会终止该命令，后面的
  # `-not` 会变成独立命令（实测：排除规则静默失效，且每轮多一条 command not found）。
  done < <(find "$repo" -maxdepth 3 -type d -name node_modules \
    -not -path '*/.git/*' \
    -not -path '*/.native-build-*/*' \
    -not -path '*/node_modules/*' | sort)
}

native_stage_build() {
  native_log '在暂存目录构建（线上产物保持可运行）。'
  (
    cd -- "$build_stage" || exit 1
    bun run --filter './packages/*' build &&
      bun run --filter @openAwork/agent-gateway build &&
      cp -- services/agent-gateway/src/tools/bash.txt services/agent-gateway/dist/tools/bash.txt &&
      bun run --filter @openAwork/web build
  ) || native_die '暂存目录构建失败；线上产物未被改动。'
}

native_check_stage_build() {
  [ -f "${build_stage}/services/agent-gateway/dist/index.js" ] ||
    native_die "暂存目录缺少网关产物：${build_stage}/services/agent-gateway/dist/index.js"
  [ -f "${build_stage}/apps/web/dist/index.html" ] ||
    native_die "暂存目录缺少前端产物：${build_stage}/apps/web/dist/index.html"
}

# 发布清单 = 网关产物 + 所有产出了 dist 的 workspace 包。
native_collect_artifacts() {
  local stage="$1" dir
  printf '%s\n' 'services/agent-gateway/dist'
  for dir in "${stage}"/packages/*/dist; do
    [ -d "$dir" ] || continue
    printf 'packages/%s/dist\n' "$(basename -- "$(dirname -- "$dir")")"
  done
}

native_publish_artifacts() {
  local stage="$1" stamp="$2" rel target backup
  artifact_stamp="$stamp"
  artifact_manifest="${stage}/publish-manifest.txt"
  : >"$artifact_manifest"
  while IFS= read -r rel; do
    [ -d "${stage}/${rel}" ] || continue
    target="${NATIVE_GATEWAY_REPO}/${rel}"
    backup=''
    if [ -e "$target" ]; then
      backup="${target}.previous-${stamp}"
      native_remove_backup "$backup"
    fi
    # 清单必须落在**两次 mv 之前**：先备份再落清单的话，两条命令之间被杀会让 target
    # 已经不在、旧产物躺在 .previous、而清单里没有这一条——回滚看不见它，服务随后
    # 拿着缺失的 dist 起不来。先落清单则「清单有、备份尚未生成」是安全的中途态：
    # 回滚时 backup 不存在就跳过，target 原样保留。
    printf '%s\t%s\n' "$rel" "$backup" >>"$artifact_manifest"
    if [ -n "$backup" ]; then
      mv -- "$target" "$backup"
    fi
    mv -- "${stage}/${rel}" "$target"
    native_log "切换产物：${rel}"
  done < <(native_collect_artifacts "$stage")
}

native_rollback_artifacts() {
  local rel backup target failed_path restored restore_failed=0 seen=0
  [ -n "$artifact_manifest" ] && [ -f "$artifact_manifest" ] || return 0
  [ -n "$artifact_stamp" ] || artifact_stamp="$(date +%Y%m%d-%H%M%S)"
  while IFS=$'\t' read -r rel backup; do
    [ -n "$rel" ] || continue
    seen=$((seen + 1))
    target="${NATIVE_GATEWAY_REPO}/${rel}"
    failed_path=''
    restored=0

    # 旧产物既不在备份位、也不在目标位：这条已经无法恢复（例如 .previous 被清理掉）。
    # **不能**当成「已回滚过」跳过——那会让回滚报成功而产物实际缺失，服务随后起不来
    # 且再没人知道该恢复什么。
    if [ -n "$backup" ] && [ ! -e "$backup" ] && [ ! -e "$target" ]; then
      native_log "回滚失败：${rel} 的旧产物已不在 ${backup}，且目标位为空"
      restore_failed=1
      continue
    fi

    # 只有「旧产物仍在备份位」时，当前 target 才是这一次的新产物。反过来（backup 不存在
    # 但 target 存在）说明这条已经回滚过——此时再把 target 挪走会把它删空，回滚就不可重入
    # （`native_die` 之后 trap 还会再跑一遍回滚，这条路径是常态而非边缘）。
    if [ -n "$backup" ] && [ -e "$backup" ] && [ -e "$target" ]; then
      failed_path="${target}.failed-${artifact_stamp}"
      native_remove_backup "$failed_path"
      # 这里的 mv 失败必须被记录：本函数常在 `||` 列表里被调用，bash 会关闭函数体内的
      # `set -e`，不显式检查就会静默继续并把清单丢掉，等于「回滚报成功、产物半新半旧」。
      if mv -- "$target" "$failed_path"; then
        restored=0
      else
        restore_failed=1
        continue
      fi
    fi

    if [ -n "$backup" ] && [ -e "$backup" ]; then
      if mv -- "$backup" "$target"; then
        restored=1
      else
        restore_failed=1
        continue
      fi
    fi

    if [ "$restored" -eq 1 ]; then
      native_log "回滚产物：${rel}（新产物保留在 ${failed_path:-未生成}）"
    fi
  done < <(tac -- "$artifact_manifest")

  # 清单是唯一的恢复依据：只有全部还原成功才丢弃它，否则留着让 trap / 人工再试一次。
  if [ "$restore_failed" -eq 0 ]; then
    artifact_manifest=''
  else
    native_log "回滚未完成（${artifact_stamp}），清单保留在 ${artifact_manifest}"
  fi
  if [ "$seen" -eq 0 ] && [ -s "${artifact_manifest:-/dev/null}" ]; then
    native_log "警告：发布清单非空但没有任何可回滚条目，请检查 ${artifact_manifest}"
    return 1
  fi
  return "$restore_failed"
}

# 每类产物只保留最新 keep 份 .previous-* / .failed-*：单份网关产物约 190MB，
# 不封顶会让每次更新都留下一整套完整副本。
#
# 两类必须**分别计数**：`sort -r` 让 `dist.previous-*` 恒排在 `dist.failed-*` 之前，
# 共用一个计数器时「上次成功的 .previous + 本次失败的 .failed」会先删掉刚生成的失败
# 现场、留下更没用的旧 .previous——与「失败产物保留以便排查」正好相反。
native_prune_artifacts() {
  local keep="${1:-1}" entry parent base kind key count
  local -A seen=()
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    parent="$(dirname -- "$entry")"
    base="$(basename -- "$entry")"
    case "$base" in
      *.previous-*) kind='previous' ;;
      *) kind='failed' ;;
    esac
    key="${parent}|${kind}"
    count="${seen[$key]:-0}"
    count=$((count + 1))
    seen[$key]="$count"
    if ((count > keep)); then
      native_remove_backup "$entry"
      native_log "清理旧产物备份：${entry}"
    fi
  done < <(find "${NATIVE_GATEWAY_REPO}/services" "${NATIVE_GATEWAY_REPO}/packages" \
    -mindepth 2 -maxdepth 3 -type d \
    \( -name 'dist.previous-*' -o -name 'dist.failed-*' \) -printf '%p\n' 2>/dev/null | sort -r || true)
}

# 停服会杀死同一 cgroup 内的所有进程：systemd 先给主进程 SIGTERM，超过 TimeoutStopSec
# 后对整个 cgroup 发 SIGKILL。从网关内部（Agent 会话）发起的更新正落在这个 cgroup 里，
# 于是脚本会在 `systemctl --user stop` 的停服窗口里被一起杀掉，备份、切换产物、启动
# 全都不会执行——这是「更新永远失败」的根因。这里把脚本重新投递到独立 scope
# （与 service 平级，不受停服波及）后再继续。
native_detach_from_gateway_cgroup() {
  [ "${OPENAWORK_NATIVE_UPDATE_DETACHED:-0}" = 1 ] && return 0
  local current unit_name log_file script_path
  [ -r /proc/self/cgroup ] || return 0
  current="$(tr '\n' ' ' </proc/self/cgroup 2>/dev/null || true)"
  unit_name="${NATIVE_GATEWAY_SERVICE_NAME%.service}"
  case "$current" in
    *"/${unit_name}.service"*) ;;
    *) return 0 ;;
  esac
  script_path="$(readlink -f -- "$0" 2>/dev/null || true)"
  if [ -z "$script_path" ] || [ ! -f "$script_path" ]; then
    return 0
  fi
  if ! command -v systemd-run >/dev/null 2>&1 ||
    ! systemd-run --user --scope --quiet -- true >/dev/null 2>&1; then
    # 这里不能「警告后继续」：继续下去必然在 stop 那一步被 SIGKILL，而 SIGKILL 不执行
    # EXIT trap —— 备份、产物切换、启动全部不发生，服务被留在停止状态。明确拒绝
    # （服务仍在运行、产物未改动）比静默中断好得多。
    native_die "本脚本运行在 ${unit_name}.service 的 cgroup 内，但无法创建独立 systemd scope；停服会连带杀死本脚本。请改用外部终端执行本次更新。"
  fi
  log_file="${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-update.log"
  mkdir -p -- "$(dirname -- "$log_file")"
  native_log "本脚本运行在 ${unit_name}.service 的 cgroup 内，停服会连带终止它。"
  # 必须用 `--unit`（transient service），**不能**用 `--scope`。
  #
  # 实测两者落点相同（都是 app.slice 下的兄弟，不是网关 unit 的子级）：
  #   --scope → app.slice/run-<id>.scope
  #   --unit  → app.slice/<name>.service
  # 所以「被停服递归 kill」并不是差异所在；真正的差异是**生命周期归属**：
  # scope 由 systemd-run 客户端进程通过 D-Bus 持有，客户端随网关停服被 SIGKILL 时
  # scope 会被一起 teardown，里面跑的命令同样收到信号——现场就是「已转投独立 scope」
  # 却仍在停服那一刻消失、服务再没被拉起来。
  # transient service 交给 user manager 托管，客户端返回后与它再无关系，停服不波及。
  # `--collect` 让它在结束后自动回收，避免残留同名 unit 拒绝下一次更新。
  local detach_unit="openawork-native-update-$(date +%Y%m%d-%H%M%S)"
  native_log "已转交独立 systemd unit（${detach_unit}）继续执行；任务日志：${log_file}"
  # `--setenv=PATH` 不是可选优化：transient unit 只继承 user manager 的环境，
  # 不含网关进程自己的 PATH（fnm / bun 都在那里面）。而 `native_check_platform`
  # 在 `native_load_env` **之前**就要检查命令，缺 PATH 时新进程一启动就
  # 「缺少命令：node」退出——停服、备份、切换全都不发生，而外层只看到 unit 失败。
  exec systemd-run --user --unit="$detach_unit" --collect --quiet \
    --property=Type=oneshot \
    --property=WorkingDirectory="$NATIVE_GATEWAY_REPO" \
    --setenv=PATH="$PATH" \
    -- bash -c 'export OPENAWORK_NATIVE_UPDATE_DETACHED=1; log="$1"; shift; exec >>"$log" 2>&1; exec "$@"' \
    native-gateway-update "$log_file" "$script_path" "$@"
}

native_check_platform
# 必须在抢锁之前：转交后是新进程，父子同时持锁会互相拒绝。
# --build-only 不停服、不碰线上产物，无需脱离：留在前台才能把构建日志与清单路径
# 直接回给调用方；被中途打断只留下一个可清理的暂存目录。
if [ "$build_only" = false ]; then
  native_detach_from_gateway_cgroup "$@"
fi
native_lock
native_load_env
systemctl --user cat "$NATIVE_GATEWAY_SERVICE_NAME" >/dev/null 2>&1 ||
  native_die '服务尚未安装，请先执行 install.sh。'
was_running=false
if systemctl --user is-active --quiet "$NATIVE_GATEWAY_SERVICE_NAME"; then
  was_running=true
fi
service_stopped=false
recover_service() {
  local exit_status=$?
  trap - EXIT
  if [ "$exit_status" -ne 0 ]; then
    native_report_phase failed 0 "部署失败（退出码 ${exit_status}）；详情见 ${deploy_log_hint:-日志}"
  fi
  if [ -n "$backup_partial" ] && [ -d "$backup_partial" ]; then
    native_remove_backup "$backup_partial" || true
    backup_partial=''
  fi
  # 失败时先把产物还原成上一版再启动：否则 Restart=on-failure 会拿着新产物反复
  # 重启，把「更新失败」放大成「服务起不来」。
  if [ "$exit_status" -ne 0 ]; then
    native_rollback_artifacts ||
      printf '[本机网关] 产物回滚失败，请从 .previous-* 手工恢复。\n' >&2
  fi
  native_cleanup_frontend || printf '[本机网关] 暂存清理失败，请检查暂存目录。\n' >&2
  # 回滚读完发布清单后才能删暂存目录，顺序不可颠倒。
  native_stage_cleanup || printf '[本机网关] 构建暂存目录清理失败：%s\n' "${build_stage:-}" >&2
  native_prune_artifacts "${backup_keep:-1}" || true
  # 失败路径同样要收敛备份数量：否则反复失败的更新会把磁盘堆满。
  if [ -n "$backup_root" ] && [ -n "$backup_keep" ]; then
    native_prune_backups "$backup_root" "$backup_keep" ||
      printf '[本机网关] 旧备份清理失败，可稍后手工处理：%s\n' "$backup_root" >&2
  fi
  if [ "$exit_status" -ne 0 ] && [ "$service_stopped" = true ] && [ "$was_running" = true ]; then
    printf '[本机网关] 更新失败，尝试恢复服务。\n' >&2
    # 上一次失败可能把 unit 留在 failed：systemd 会拒绝 start 已 failed 的 unit。
    systemctl --user reset-failed "$NATIVE_GATEWAY_SERVICE_NAME" >/dev/null 2>&1 || true
    systemctl --user start "$NATIVE_GATEWAY_SERVICE_NAME" ||
      printf '[本机网关] 恢复启动失败，请查看 gateway.sh logs。\n' >&2
  fi
  exit "$exit_status"
}
trap recover_service EXIT

if [ "$deploy_only" = true ]; then
  # 产物来自 --build-only 写下的清单；只校验存在性，不重建（重建会拖长停服前的准备期，
  # 也违背「构建与部署分离」的本意）。
  native_read_build_manifest "${deploy_manifest:-${build_manifest_dir}/latest.env}"
  native_log "使用构建清单产物：${build_stage}"
  # 前端必须先 prepare 才能被 publish：`NATIVE_GATEWAY_FRONTEND_STAGE` 是**进程内**
  # 变量，构建阶段算出来的结果带不到这里；漏掉这一步时 `native_publish_frontend`
  # 第一行就 `return 0`，于是后端换新、前端仍是旧版且没有任何报错（现场：网关已
  # 重启但网页 chunk 还是上一版 hash）。
  native_prepare_frontend "${build_stage}/apps/web/dist"
elif [ "$skip_build" = true ]; then
  native_check_build
else
  native_stage_create
  native_stage_sync
  native_stage_link_workspace "$build_stage"
  native_stage_build
  native_check_stage_build
  native_prepare_frontend "${build_stage}/apps/web/dist"
fi
if [ "$build_only" = true ]; then
  native_browser "$skip_browser"
  build_manifest_path="$(native_write_build_manifest)"
  keep_stage_on_success=true
  native_log '构建完成（**未部署**）：线上产物与运行中的服务均未改动。'
  native_log "构建清单：${build_manifest_path}"
  native_log "部署请执行：scripts/native-gateway/deploy.sh"
  exit 0
fi
# deploy-only 跳过浏览器安装/启动验证：产物已由构建阶段验证过，重复跑只会拉长停服前的空转。
if [ "$deploy_only" = false ]; then
  native_browser "$skip_browser"
fi

backup_root="${NATIVE_GATEWAY_BACKUP_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/OpenAWork/native-backups}"
backup_keep="${NATIVE_GATEWAY_BACKUP_KEEP:-1}"
if [[ ! "$backup_keep" =~ ^[1-9][0-9]*$ ]]; then
  native_log "NATIVE_GATEWAY_BACKUP_KEEP 必须是正整数，已按 1 处理：${backup_keep}"
  backup_keep=1
fi
mkdir -p -- "$backup_root"

# 先按保留策略清理历史（含旧前端），再创建本次备份：
# 否则「新建 + 旧备份」会在停服窗口里叠出双倍占用，磁盘紧张时直接写失败。
native_prune_backups "$backup_root" "$backup_keep" ||
  native_log "旧备份清理失败，可稍后手工处理：${backup_root}"
node "${SCRIPT_DIR}/frontend.mjs" prune \
  "${NATIVE_GATEWAY_REPO}/apps/web/dist" "${OPENAWORK_WEB_DIST:-${NATIVE_GATEWAY_REPO}/apps/web/dist}" ||
  native_log '前端旧版本清理失败，可稍后手工处理。'

# 开启整库备份时，备份需求在停服**之前**就算清：空间不足时最没有意义的失败方式，
# 是让服务白白中断一次（trap 会立刻把它重启，用户只看到一次无谓的中断）。
database_path="${OPENAWORK_DATABASE_PATH:-${DATABASE_URL:-${OPENAWORK_DATA_DIR}/openAwork.db}}"
if [ "$database_path" != ':memory:' ]; then
  case "$database_path" in /*) ;; *) database_path="${NATIVE_GATEWAY_REPO}/${database_path}" ;; esac
fi

# 整库备份默认关闭：默认只备份 gateway.env（几百字节）。
# 整库快照要按文件峰值预留空间（库里的 freelist 空洞也会被一起拷走），常见情况
# 高达十几 GB；需要数据库回滚点时显式设 NATIVE_GATEWAY_BACKUP_DB=1。
backup_db=false
if [ "${NATIVE_GATEWAY_BACKUP_DB:-0}" = 1 ]; then
  backup_db=true
  native_log 'NATIVE_GATEWAY_BACKUP_DB=1：本次会额外备份 SQLite（含 -wal / -shm）。'
else
  native_log '数据库未备份（默认只备份 gateway.env）：新版本若写坏数据库将没有回滚点。'
  native_log '  需要整库回滚点时设 NATIVE_GATEWAY_BACKUP_DB=1 重新执行。'
fi

if [ "$backup_db" = true ]; then
  required_kb="$(native_backup_required_kb "$database_path")"
  if ! native_reserve_backup_space "$backup_root" "$required_kb"; then
    native_report_backup_shortage "$backup_root" "$required_kb" "$database_path"
    native_die "备份空间不足，已放弃本次更新（服务未停）：${backup_root}"
  fi
fi

# 标志位必须先置：stop 若返回非零，`set -e` 会在下一行之前退出，而 trap 只在
# `service_stopped=true` 时才重启服务；晚置位就会留下「服务已停、trap 不重启」。
native_report_phase stopping 0 '备份完成，正在停服并切换产物'
service_stopped=true
systemctl --user stop "$NATIVE_GATEWAY_SERVICE_NAME"
# 上一次失败可能把 unit 留在 failed：systemd 会拒绝 start 已 failed 的 unit，
# 表现为「停服成功、启动没反应」，先清掉失败状态再往下走。
systemctl --user reset-failed "$NATIVE_GATEWAY_SERVICE_NAME" >/dev/null 2>&1 || true

# 停服后 -wal 会 checkpoint 进主库：总量基本不变，但分布变了（wal 变小、主库变大），
# 所以按停服后的真实大小再复核一次。这一步失败极少见（预检之后只有本进程在写库），
# 但漏掉它就会在 cp 中途写满磁盘，留下半截备份且整盘不可写。
if [ "$backup_db" = true ]; then
  required_kb="$(native_backup_required_kb "$database_path")"
  if ! native_reserve_backup_space "$backup_root" "$required_kb"; then
    native_report_backup_shortage "$backup_root" "$required_kb" "$database_path"
    native_die "备份空间不足，已放弃本次更新：${backup_root}"
  fi
fi

# 半成品写在 .partial-* 前缀下：既不会被「保留最新 N 份」误认成有效备份，
# 也能在 trap 与下次运行时被回收。全部复制成功后才 rename 成正式名称。
backup_stamp="$(date +%Y%m%d-%H%M%S)"
backup_partial="$(mktemp -d "${backup_root}/.partial-${backup_stamp}-XXXXXX")"
chmod 700 -- "$backup_partial"
cp -- "$NATIVE_GATEWAY_ENV_FILE" "${backup_partial}/gateway.env"
if [ "$backup_db" = true ] && [ "$database_path" != ':memory:' ]; then
  for suffix in '' '-wal' '-shm'; do
    if [ -f "${database_path}${suffix}" ]; then
      cp --reflink=auto -- "${database_path}${suffix}" "${backup_partial}/openAwork.db${suffix}"
    fi
  done
fi
backup_dir="${backup_root}/update-${backup_stamp}-${backup_partial##*-}"
mv -- "$backup_partial" "$backup_dir"
backup_partial=''
if [ "$backup_db" = true ]; then
  native_log "更新前备份：${backup_dir}（数据库及配置；附件仍保留在数据目录）"
else
  native_log "更新前备份：${backup_dir}（仅配置；数据库未备份，没有回滚点）"
fi
# 停服窗口内只做 rename 切换：单次数毫秒，且失败可整体反向还原。
if [ -n "$build_stage" ]; then
  native_publish_artifacts "$build_stage" "$(date +%Y%m%d-%H%M%S)"
fi
native_publish_frontend
if [ "$was_running" = true ]; then
  systemctl --user start "$NATIVE_GATEWAY_SERVICE_NAME"
  if ! native_health; then
    native_log '健康检查失败：回滚到上一版构建产物后重试启动。'
    native_rollback_artifacts || native_die '产物回滚失败，请从 .previous-* 手工恢复。'
    systemctl --user reset-failed "$NATIVE_GATEWAY_SERVICE_NAME" >/dev/null 2>&1 || true
    # 必须 restart 而不是 start：上面的 start 已经执行过，健康检查失败时进程可能还活着
    # （只是 /health 不通或正处于 auto-restart），`start` 对已激活 unit 是 no-op——
    # 于是磁盘上已回滚成旧产物、内存里仍跑着那次失败的新构建，下一次动态 import 就崩。
    systemctl --user restart "$NATIVE_GATEWAY_SERVICE_NAME" || true
    native_health || native_die '回滚后仍无法启动，请查看 gateway.sh logs。'
    service_stopped=false
    native_die '本次更新已回滚，服务运行在上一版本产物上。'
  fi
else
  native_log '原服务未运行，更新后保持停止；使用 gateway.sh start 启动。'
fi
service_stopped=false
native_log '更新完成。'
native_report_phase done 1 '更新完成'
native_stage_cleanup
# 清理失败只影响历史副本，不能把已经成功的更新标记成失败退出。
native_prune_artifacts "$backup_keep" || true
# 放在服务恢复之后且失败不阻断：只影响历史备份，与本次发布结果无关。
native_prune_backups "$backup_root" "$backup_keep" ||
  native_log "旧备份清理失败，可稍后手工处理：${backup_root}"
