#!/usr/bin/env bash
# NapCat 看门狗 v2 —— 掉线自愈（永不永久放弃）+ 告警 + 状态上报
#
# 相对 v1（napcat-setup/napcat-watchdog.sh）改了什么：
#   1. v1 是 MAX_ATTEMPTS=1：失败一次就永久等人扫码，12-05 那次掉了 7 天。
#      v2 改成「指数退避 + 永不放弃」：10m / 30m / 2h / 6h，之后每 6h 一次，
#      24h 内最多 ~5 次重启 —— 卡不死，也撞不上 QQ 风控。
#   2. 退避计数不再依赖 root 独占的单文件：改成状态目录里滚动的尝试时间戳，
#      并且接受 reset.req（任何用户 touch 一下即可清零）。
#   3. 识别 KickedOffLine（同账号在手机端登录把 PC 挤下线）：这种重启没用，
#      直接拉满退避并告警，避免无意义的登录尝试把风控招来。
#   4. 状态落成 JSON（面板/脚本可读），关键转折点走 notify 钩子。
#
# 由 napcat-watchdog.timer 每 10 分钟以 root 触发，也可手工跑：
#   ./napcat-watchdog.sh                 # 正常巡检
#   ./napcat-watchdog.sh --status        # 只打印状态
#   ./napcat-watchdog.sh --reset         # 清空退避计数
#   ./napcat-watchdog.sh --refresh-qr    # 强制重启刷新二维码
set -uo pipefail

BASE=${NAPCAT_BASE:-/home/ubuntu/napcat-setup}
TOKEN_FILE=${TOKEN_FILE:-/home/ubuntu/.dsh-onebot-token.txt}
API=${NAPCAT_API:-http://127.0.0.1:3000}
QR=$BASE/cache/qrcode.png
LOG=$BASE/watchdog.log
STATE_DIR=$BASE/state
ATTEMPTS=$STATE_DIR/attempts
STATE=$STATE_DIR/watchdog-state.json
RESET_REQ=$STATE_DIR/reset.req
ALERT_LOG=$BASE/alert.log
ALERT_ENV=/etc/napcat-secrets/alert.env

WINDOW=86400
BACKOFF=(600 1800 7200 21600)
QR_MAX_AGE=1800
STARTUP_GRACE=150
KICK_MARK='KickedOffLine'
KICK_WINDOW=1800

mkdir -p "$STATE_DIR" 2>/dev/null || true

say() { echo "$(date '+%F %T') $*" >>"$LOG"; logger -t napcat-watchdog "$*" 2>/dev/null || true; }

notify() {
  local level="$1" msg="$2" hook=""
  say "[$level] $msg"
  printf '%s\t%s\t%s\n' "$(date '+%F %T')" "$level" "$msg" >>"$ALERT_LOG" 2>/dev/null || true
  if [ -r "$ALERT_ENV" ]; then
    hook=$(sed -n 's/^ALERT_WEBHOOK=//p' "$ALERT_ENV" 2>/dev/null | tail -1 | tr -d '"')
  fi
  if [ -n "$hook" ] && command -v curl >/dev/null 2>&1; then
    curl -s -m 8 -X POST "$hook" -H 'Content-Type: application/json' \
      -d "{\"text\":\"[NapCat] $msg\"}" >/dev/null 2>&1 || true
  fi
}

api() {
  curl -s -m 10 -X POST "$API/$1" -H "Authorization: Bearer ${TOKEN:-}" \
    -H 'Content-Type: application/json' -d '{}' 2>/dev/null
}

py() { python3 -c "$1" 2>/dev/null; }

online_state() {
  api get_status | py "
import sys, json
try:
    v = json.load(sys.stdin).get('data', {}).get('online')
    print('True' if v is True else ('False' if v is False else 'ERR'))
except Exception:
    print('ERR')
"
}

service_active() { systemctl is-active --quiet napcat 2>/dev/null; }

svc_age() {
  local pid a
  pid=$(systemctl show -p MainPID --value napcat 2>/dev/null)
  a=$(ps -o etimes= -p "${pid:-0}" 2>/dev/null | tr -d ' ')
  echo "${a:-999}"
}

qr_age() {
  if [ -f "$QR" ]; then echo $(( $(date +%s) - $(stat -c %Y "$QR") )); else echo 999999; fi
}

kicked_recently() {
  local f
  for f in "$BASE"/logs/*.log; do
    [ -f "$f" ] || continue
    if tail -n 500 "$f" 2>/dev/null | grep -aq "$KICK_MARK"; then return 0; fi
  done
  return 1
}

prune_attempts() {
  [ -f "$ATTEMPTS" ] || return 0
  local cutoff=$(( $(date +%s) - WINDOW ))
  awk -v c="$cutoff" '($1+0) >= c' "$ATTEMPTS" >"$ATTEMPTS.tmp" 2>/dev/null && mv "$ATTEMPTS.tmp" "$ATTEMPTS"
}

attempt_count() {
  if [ -f "$ATTEMPTS" ]; then awk 'NF' "$ATTEMPTS" 2>/dev/null | wc -l | tr -d ' '; else echo 0; fi
}

next_allowed_at() {
  local n last idx wait
  n=$(attempt_count)
  if [ "$n" -eq 0 ]; then echo 0; return; fi
  last=$(tail -1 "$ATTEMPTS" | awk '{print $1+0}')
  idx=$(( n - 1 ))
  if [ "$idx" -ge "${#BACKOFF[@]}" ]; then idx=$(( ${#BACKOFF[@]} - 1 )); fi
  wait=${BACKOFF[$idx]}
  echo $(( last + wait ))
}

record_attempt() { echo "$(date +%s)" >>"$ATTEMPTS"; }
clear_attempts() { rm -f "$ATTEMPTS" "$RESET_REQ" 2>/dev/null || true; }

do_restart() {
  local reason="$1"
  if [ "$(id -u)" -ne 0 ]; then
    notify WARN "需要重启但看门狗不是 root（${reason}）→ 只能等人工"
    return 1
  fi
  say "重启 napcat：${reason}"
  record_attempt
  systemctl restart napcat
  return 0
}

write_state() {
  local online="$1" action="$2" detail="${3:-}"
  STATE="$STATE" ONLINE="$online" ACTION="$action" DETAIL="$detail" \
  N="$(attempt_count)" NEXT="$(next_allowed_at)" QAGE="$(qr_age)" python3 - <<'PY' 2>/dev/null || true
import json, os, time
d = {
    "ts": int(time.time()),
    "time": time.strftime("%F %T"),
    "online": os.environ["ONLINE"],
    "action": os.environ["ACTION"],
    "detail": os.environ["DETAIL"],
    "attempts_24h": int(os.environ["N"] or 0),
    "next_attempt_at": int(os.environ["NEXT"] or 0),
    "next_attempt_in": max(0, int(os.environ["NEXT"] or 0) - int(time.time())),
    "qr_age": int(os.environ["QAGE"] or 0),
}
p = os.environ["STATE"]
tmp = p + ".tmp"
with open(tmp, "w") as f:
    json.dump(d, f, ensure_ascii=False)
os.replace(tmp, p)
PY
}

case "${1:-}" in
  --status)
    prune_attempts
    if [ -f "$STATE" ]; then cat "$STATE"; else echo '{"state":"never-run"}'; fi
    echo "attempts_24h=$(attempt_count) next_allowed=$(next_allowed_at) qr_age=$(qr_age)"
    exit 0 ;;
  --reset)
    clear_attempts; say "人工 --reset：退避计数清零"; exit 0 ;;
  --refresh-qr)
    do_restart "人工刷新二维码"; exit 0 ;;
esac

if [ -f "$RESET_REQ" ]; then clear_attempts; say "检测到 reset.req → 退避计数清零"; fi
prune_attempts
TOKEN=$(cat "$TOKEN_FILE" 2>/dev/null || true)

svc=$(systemctl is-active napcat 2>/dev/null || true)
case "$svc" in
  active|activating) : ;;
  inactive|failed|deactivating)
    say "service ${svc} → 启动"
    if [ "$(id -u)" -eq 0 ]; then systemctl start napcat; else say "非 root，跳过启动"; fi
    write_state unknown restart "service ${svc}"
    exit 0 ;;
  *)
    say "无法查询 napcat 服务状态（${svc:-空}）→ 跳过本轮"
    write_state unknown unknown "systemd query failed"
    exit 0 ;;
esac

if ! ss -ltn 2>/dev/null | grep -q '127.0.0.1:3000'; then
  age=$(svc_age)
  if [ "$age" -lt "$STARTUP_GRACE" ]; then
    say "服务启动中（${age}s），等下一轮"
    write_state unknown wait "startup ${age}s"
    exit 0
  fi
  qage=$(qr_age)
  if [ "$qage" -le "$QR_MAX_AGE" ]; then
    say "未登录，二维码还新鲜（${qage}s），等扫码"
    write_state False wait "qr fresh ${qage}s"
    exit 0
  fi
  nxt=$(next_allowed_at)
  if [ "$(date +%s)" -lt "$nxt" ]; then
    say "未登录且二维码过期，退避中（还有 $(( nxt - $(date +%s) ))s）"
    write_state False backoff "qr stale, waiting"
    exit 0
  fi
  notify WARN "QQ 未登录且二维码已过期（${qage}s）→ 重启刷新二维码，需人工扫码"
  do_restart "未登录且二维码过期 ${qage}s"
  write_state False restart "qr stale ${qage}s"
  exit 0
fi

online=$(online_state)

if [ "$online" = ERR ]; then
  nxt=$(next_allowed_at)
  if [ "$(date +%s)" -lt "$nxt" ]; then
    say "API 无响应，退避中（还有 $(( nxt - $(date +%s) ))s）"
    write_state ERR backoff "api no response"
    exit 0
  fi
  notify WARN "OneBot API 无响应（疑似 NTQQ 卡死）→ 重启"
  do_restart "API 无响应"
  write_state ERR restart "api no response"
  exit 0
fi

if [ "$online" = True ]; then
  rc=$(api get_group_list | py "
import sys, json
try:
    print(json.load(sys.stdin).get('retcode', -1))
except Exception:
    print(-1)
")
  if [ "$rc" = "0" ]; then
    clear_attempts
    write_state True ok "group_list ok"
    exit 0
  fi
  nxt=$(next_allowed_at)
  if [ "$(date +%s)" -lt "$nxt" ]; then
    say "在线但 get_group_list 失败（retcode=${rc}），退避中"
    write_state True backoff "group_list retcode=${rc}"
    exit 0
  fi
  notify WARN "在线但消息服务不通（retcode=${rc}）→ 重启"
  do_restart "已登录但 get_group_list 失败（retcode=${rc}）"
  write_state True restart "group_list retcode=${rc}"
  exit 0
fi

if kicked_recently; then
  echo "$(date +%s)" >>"$ATTEMPTS"
  notify ALERT "检测到 KickedOffLine（同账号在别的设备登录）→ 不自动重启；人工：手机端退出该 QQ，或给机器人换号"
  write_state False kicked "session kicked by another device"
  exit 0
fi

qage=$(qr_age)
if [ "$qage" -le "$QR_MAX_AGE" ]; then
  say "未登录，二维码还新鲜（${qage}s），等扫码"
  write_state False wait "qr fresh ${qage}s"
  exit 0
fi

nxt=$(next_allowed_at)
if [ "$(date +%s)" -lt "$nxt" ]; then
  say "未登录，退避中（还有 $(( nxt - $(date +%s) ))s）"
  write_state False backoff "not logged in, waiting"
  exit 0
fi

notify WARN "QQ 未登录（会话失效）→ 重启刷新二维码，需人工扫码"
do_restart "未登录且二维码过期 ${qage}s"
write_state False restart "not logged in, qr stale ${qage}s"
exit 0
