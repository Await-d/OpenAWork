#!/usr/bin/env bash
set -euo pipefail

# 本机网关更新的「第一阶段：构建」。
#
# 只做一件事：把后端与前端产物构建到仓库内的 `.native-build-*` 暂存目录，写一份
# 构建清单，然后退出。
#
# **不停服、不动线上产物、不碰运行中的进程**，因此可以在网关内部（Agent 会话）安全
# 执行：被中途打断最多留下一个可清理的暂存目录，正在服务的那一版毫发无损。
# 这是与第二阶段（deploy.sh）分开的核心理由——构建耗时数分钟且要完整磁盘 IO，
# 把它塞进停服窗口里等于「服务离线等编译」。

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/native-gateway/common.sh
source "${SCRIPT_DIR}/common.sh"

exec "${SCRIPT_DIR}/update.sh" --build-only "$@"
