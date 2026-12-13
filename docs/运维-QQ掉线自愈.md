# QQ 线掉线自愈（NapCat 看门狗 v2）

> 面向运维：QQ 线（NapCat + OneBot v11）掉线后怎么自己爬回来、爬不回来时怎么让主人第一时间知道。
> 代码在 [`ops/watchdog/`](../ops/watchdog/)，本文是设计与部署说明。

## 1. 这次事故

| 时间 | 事件 |
| --- | --- |
| 12-05 06:35 / 17:02 | `[KickedOffLine] 你的账号当前登录已失效` —— 同账号在手机端登录，把 PC 端挤下线 |
| 12-05 17:02 起 | `127.0.0.1:3000/3001` 不再监听（= 未登录），所有 `send_message` 返回 `fetch failed` |
| 12-05 → 12-13 | 一直没恢复，**掉了 8 天**，群里的人在干等 |
| 12-13 09:44 | 网络恢复后才重新说上话 |

## 2. 为什么 v1 看门狗没救回来

v1 脚本（`napcat-setup/napcat-watchdog.sh`）逻辑没错，但有三个结构性缺陷：

1. **`MAX_ATTEMPTS=1` = 永久放弃。**
   第一次重启失败后，之后每 10 分钟的巡检只会往日志里写一行「放弃自动重启…→ 等人工扫码」，
   再也不动手。没人看日志，就等于永远不动。

2. **计数文件删不掉。**
   `watchdog.retry-count` 属 root（`-rw-r--r-- root`），跑 agent 的用户没有权限删；
   于是**连「人工让它再试一次」都做不到**，只能等下一次服务重启时文件被覆盖。

3. **分不清「被踢」和「普通掉线」。**
   被手机端踢下线时，重启 NapCat 不可能解决问题（除非顺便重新扫码），
   但 v1 把它当成普通掉线处理 → 重启 → 再掉 → 再重启。
   当初写 `MAX_ATTEMPTS=1` 的动机正是怕这个循环撞上 QQ 风控；代价是一旦真的需要重试，它已经不重试了。

**结论**：治「撞风控」不该用「永久放弃」，而该用「退避」；治「要不要重启」不该靠猜，而该先看日志里是不是 `KickedOffLine`。

## 3. v2 的设计

三条原则：**永不永久放弃**（退避代替放弃）、**先判类型再动手**（被踢不重启）、**每次转折都留痕且可告警**。

### 3.1 状态机

| 观测到的状态 | 判定 | 动作 |
| --- | --- | --- |
| `systemctl is-active` = inactive/failed | 进程没了 | 直接启动（退避无关，systemd 自身也有 `Restart=always`） |
| 查不到 systemd 状态 | 权限/环境异常 | 跳过本轮并记 `systemd query failed`，不乱猜 |
| 端口 3000 不监听，服务启动 <150s | 正在启动 | 等下一轮 |
| 端口不监听，二维码新鲜（≤30min） | 等扫码 | 等，不重启 |
| 端口不监听，二维码过期，退避已到点 | 扫码窗口没了 | 重启刷新二维码 + `WARN` 告警 |
| `get_status` 无响应/解析不了 | NTQQ 卡死 | 退避到点就重启 + `WARN` |
| 在线但 `get_group_list` retcode≠0 | 看着在线、发不出消息 | 退避到点就重启 + `WARN` |
| 在线且 `get_group_list` retcode=0 | 健康 | **清空退避计数**，写 `ok` |
| 未登录 + 近 30min 日志里有 `KickedOffLine` | 被别的设备踢了 | **不重启**，`ALERT` 告警，退避拉满 |

### 3.2 退避表

按 24h 滚动窗口内的尝试次数取等待时长：

| 第 n 次 | 等待 |
| --- | --- |
| 1 | 立即 |
| 2 | 10 分钟 |
| 3 | 30 分钟 |
| 4 | 2 小时 |
| 5+ | 6 小时（封顶） |

24h 内最多约 5 次重启 —— 卡不死，也远低于会招来风控的频率。

### 3.3 计数可以被人清零

- `sudo … --reset`
- 或任何人 `touch /home/ubuntu/napcat-setup/state/reset.req`（下一轮巡检自动清零并删掉）——
  这一条专门修掉「root 文件删不掉」的老毛病。

### 3.4 告警

- 永远写 `napcat-setup/alert.log`（一行：时间 / 级别 / 内容）
- 配了 `/etc/napcat-secrets/alert.env` 里的 `ALERT_WEBHOOK` 就往 webhook POST
  `{"text": "[NapCat] …"}`（企业微信/飞书/Slack 机器人都吃这个格式），样板见 `ops/watchdog/alert.env.example`
- 级别：`WARN`（动手了）/ `ALERT`（要人动手了）

### 3.5 状态文件

`/home/ubuntu/napcat-setup/state/watchdog-state.json`，每轮覆盖写：

```json
{
  "time": "2026-12-13 11:19:40",
  "online": "False",
  "action": "kicked",
  "detail": "session kicked by another device",
  "attempts_24h": 1,
  "next_attempt_at": 1797132580,
  "next_attempt_in": 600,
  "qr_age": 999999
}
```

`action` 取值：`ok` / `wait` / `backoff` / `restart` / `kicked` / `unknown`。
面板或别的脚本读这一个文件就知道现在什么状况、下次什么时候动手。

## 4. 部署

```bash
cd /path/to/dsh-onebot-qq-src/ops/watchdog
sudo ./install.sh
```

`install.sh` 做的事（幂等，可重复跑）：

1. 装脚本到 `/home/ubuntu/napcat-setup/napcat-watchdog.sh`（755）
2. 装 `napcat-watchdog.service` / `.timer` 到 `/etc/systemd/system/`
3. 删掉旧版遗留的 `napcat-watchdog.timer.d/` drop-in（v1 用它把周期改成 10 分钟）
4. 删掉 root 独占的 `watchdog.retry-count`
5. 建 `state/` 目录（属 ubuntu，agent 也能读）
6. `daemon-reload`、`enable --now` timer、打一次 `--status`

上线后确认：

```bash
systemctl list-timers | grep napcat          # 下一次触发时间
cat /home/ubuntu/napcat-setup/state/watchdog-state.json
tail -5 /home/ubuntu/napcat-setup/alert.log
```

## 5. 已做的验证

- `bash -n` 语法检查通过（脚本 276 行 / 安装器 29 行）
- 用 stub 掉 `systemctl` / `ss` / `curl` 的假环境跑了四个分支：
  - 健康：`action=ok`，退避计数被清空
  - 被踢：`action=kicked`，只告警、不重启，计数 +1
  - 未登录 + 二维码过期：`action=restart`，两条 `WARN`（第二条是「不是 root 只能等人工」的降级提示）
  - API 无响应：`action=restart`，同上
- 非 root 运行时**不会**误执行重启，只告警 —— 避免本地误跑把线上服务踢了

## 6. 回滚

```bash
sudo systemctl disable --now napcat-watchdog.timer
sudo cp /path/to/backup/napcat-watchdog.sh /home/ubuntu/napcat-setup/
sudo systemctl daemon-reload
```

v1 脚本仍能从 git 历史取回；`state/`、`alert.log` 是新增文件，删掉无副作用。

## 7. 下一步（还没做）

- [ ] **别让机器人号在手机端登录**（这是 12-05 那次事故的唯一根因）。要看消息就换号，或者只让手机看群推送
- [ ] 二维码固定 URL 的页面/面板显示，带 `qr_age` 倒计时，别让人对着过期的码扫
- [ ] 把 `watchdog-state.json` 接到控制台面板，掉线时面板直接红
- [ ] 告警升级：webhook 之外，超过 1 小时没恢复就打电话/发短信（目前 webhook 也可能因为网络断而失效）
- [ ] 双实例/备用号：主号被踢时另一个号顶上喊人
