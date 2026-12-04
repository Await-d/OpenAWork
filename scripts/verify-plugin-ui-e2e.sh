#!/usr/bin/env bash
# 插件界面挂件的端到端验证（T-16/T-17 的可自动化部分）。
#
# 只读 + 一次安装 / 一次卸载，跑在真实网关上；token 不落盘、不打印。
set -uo pipefail

BASE="http://127.0.0.1:8000"
EMAIL="${E2E_EMAIL:-admin@openAwork.local}"
PASSWORD="${E2E_PASSWORD:-admin123456}"
PLUGIN_DIR="/home/await/project/OpenAWork/demo/plugin-pet"

step() { printf '\n=== %s ===\n' "$1"; }

step "1. 登录"
LOGIN_BODY=$(printf '{"email":"%s","password":"%s"}' "$EMAIL" "$PASSWORD")
TOKEN=$(curl -s --max-time 10 -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d "$LOGIN_BODY" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("accessToken",""))' 2>/dev/null)
if [ -z "$TOKEN" ]; then
  echo "登录失败（账号或密码不是默认值）。请用 E2E_EMAIL / E2E_PASSWORD 重跑。"
  exit 1
fi
echo "登录成功（token 长度 ${#TOKEN}，不打印）"

AUTH="Authorization: Bearer $TOKEN"

step "2. 安装前的 /plugins/ui"
curl -s --max-time 10 "$BASE/plugins/ui" -H "$AUTH" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print("overlays =",len(d.get("overlays",[])))'

step "3. 安装示例插件 demo/plugin-pet"
curl -s --max-time 20 -X POST "$BASE/plugins/install" -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"path\":\"$PLUGIN_DIR\",\"force\":true}" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print("installId =",d.get("install",{}).get("installId"),"| plugin =",(d.get("plugin") or {}).get("id"),"| state =",((d.get("plugin") or {}).get("state") or {}).get("status"))'

step "4. 安装后的 /plugins/ui（契约）"
UI_JSON=$(curl -s --max-time 10 "$BASE/plugins/ui" -H "$AUTH")
echo "$UI_JSON" | python3 -c '
import sys, json
data = json.load(sys.stdin)
overlays = data.get("overlays", [])
print("overlays =", len(overlays))
for o in overlays:
    print("  id=%s kind=%s anchor=%s size=%sx%s draggable=%s" % (
        o["id"], o["kind"], o["anchor"], o["size"]["width"], o["size"]["height"],
        o["interaction"]["draggable"]))
    for name, st in sorted(o["states"].items()):
        print("    state %-9s -> %s" % (name, st["url"]))
'

# 关键诊断：插件 active 但 overlays 为空 ⇒ 网关仍跑着「V1 不注册 UI」的旧构建。
OVERLAY_COUNT=$(echo "$UI_JSON" | python3 -c 'import sys,json;print(len(json.load(sys.stdin).get("overlays",[])))')
if [ "$OVERLAY_COUNT" = "0" ]; then
  echo
  echo "  ⚠ overlays 为 0。若第 3 步显示插件已 active，说明**运行中的网关仍是旧构建**"
  echo "    （修复前的 V1 路径不注册 UI 扩展）。重启网关后再跑一次本脚本："
  echo "      systemd-run --user --unit=gw-restart --collect systemctl --user restart openawork-gateway"
  echo "    重启后插件目录会被重新扫描，无需重装。"
fi

ASSET_URL=$(echo "$UI_JSON" | python3 -c 'import sys,json;o=json.load(sys.stdin)["overlays"];print(o[0]["states"]["idle"]["url"] if o else "")')

step "5. 素材可达性（idle）"
if [ -n "$ASSET_URL" ]; then
  curl -s --max-time 10 -o /tmp/e2e-asset.bin -D /tmp/e2e-asset.hdr "$BASE$ASSET_URL" -H "$AUTH"
  python3 - <<'PY'
import os, re
hdr = open('/tmp/e2e-asset.hdr', encoding='utf-8', errors='replace').read()
status = hdr.splitlines()[0] if hdr else '(no header)'
ctype = next((l.split(':',1)[1].strip() for l in hdr.splitlines() if l.lower().startswith('content-type:')), '(none)')
nosniff = 'yes' if 'x-content-type-options: nosniff' in hdr.lower() else 'no'
print("status     =", status)
print("content-type =", ctype)
print("nosniff    =", nosniff)
print("bytes      =", os.path.getsize('/tmp/e2e-asset.bin'))
PY
else
  echo "未拿到素材 URL"
fi

step "6. 404 降级（不存在的素材 + 未注册 installId）"
curl -s -o /dev/null -w "  不存在的文件        -> %{http_code}\n" --max-time 10 \
  "$BASE${ASSET_URL%.png}-nope.png" -H "$AUTH"
curl -s -o /dev/null -w "  未注册 installId    -> %{http_code}\n" --max-time 10 \
  "$BASE/plugins/does-not-exist/assets/idle.png" -H "$AUTH"
curl -s -o /dev/null -w "  路径穿越 ../../     -> %{http_code}\n" --max-time 10 \
  "$BASE/plugins/does-not-exist/assets/../../../../etc/passwd" -H "$AUTH"
curl -s -o /dev/null -w "  非白名单扩展名 .js  -> %{http_code}\n" --max-time 10 \
  "$BASE${ASSET_URL%.png}.js" -H "$AUTH"

step "7. 卸载后 /plugins/ui 回到空"
INSTALL_ID=$(echo "$UI_JSON" | python3 -c 'import sys,json;o=json.load(sys.stdin)["overlays"];print(o[0]["installId"] if o else "")')
if [ -n "$INSTALL_ID" ]; then
  curl -s -o /dev/null -w "  卸载状态码 = %{http_code}\n" --max-time 10 \
    -X DELETE "$BASE/plugins/$INSTALL_ID" -H "$AUTH"
fi
curl -s --max-time 10 "$BASE/plugins/ui" -H "$AUTH" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print("overlays =",len(d.get("overlays",[])),"(卸载后)")'

step "完成"
