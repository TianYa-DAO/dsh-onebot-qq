#!/usr/bin/env bash
# 安装/升级 NapCat 看门狗 v2。幂等，可重复执行。需要 root。
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
DEST_SCRIPT=${DEST_SCRIPT:-/home/ubuntu/napcat-setup/napcat-watchdog.sh}
UNIT_DIR=/etc/systemd/system

[ "$(id -u)" -eq 0 ] || { echo "请用 root 运行：sudo $0" >&2; exit 1; }

install -m 755 "$HERE/napcat-watchdog.sh" "$DEST_SCRIPT"
install -m 644 "$HERE/napcat-watchdog.service" "$UNIT_DIR/napcat-watchdog.service"
install -m 644 "$HERE/napcat-watchdog.timer" "$UNIT_DIR/napcat-watchdog.timer"

# 清掉旧版残留的 10min override（v1 靠 drop-in 改的周期，v2 已写进 timer 本体）
rm -rf "$UNIT_DIR/napcat-watchdog.timer.d"

# v1 的 root 独占计数文件：留着只会继续误伤，直接清
rm -f /home/ubuntu/napcat-setup/watchdog.retry-count
install -d -o ubuntu -g ubuntu -m 755 /home/ubuntu/napcat-setup/state

systemctl daemon-reload
systemctl enable --now napcat-watchdog.timer

echo "已安装。当前状态："
systemctl --no-pager --lines=0 status napcat-watchdog.timer | sed -n '1,6p'
echo
echo "试跑一次："
sudo -u ubuntu NAPCAT_BASE=/home/ubuntu/napcat-setup "$DEST_SCRIPT" --status || true
