# ops/watchdog —— NapCat 掉线自愈

QQ 线（NapCat + OneBot）掉线后自动恢复的看门狗，替代 `napcat-setup/napcat-watchdog.sh` v1。

| 文件 | 用途 |
| --- | --- |
| `napcat-watchdog.sh` | 看门狗本体（root 运行），指数退避 + 告警 + 状态 JSON |
| `napcat-watchdog.service` / `.timer` | systemd 单元，每 10 分钟触发 |
| `install.sh` | 幂等安装/升级（清掉 v1 残留） |
| `alert.env.example` | 可选，告警 webhook 配置样板 |

设计说明见 [`docs/运维-QQ掉线自愈.md`](../../docs/运维-QQ掉线自愈.md)。

手工用法：

```bash
sudo ./install.sh                    # 安装 / 升级
sudo /home/ubuntu/napcat-setup/napcat-watchdog.sh --status
sudo /home/ubuntu/napcat-setup/napcat-watchdog.sh --reset
sudo /home/ubuntu/napcat-setup/napcat-watchdog.sh --refresh-qr
```
