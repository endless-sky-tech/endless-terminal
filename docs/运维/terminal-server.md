# Terminal Server 与共享调试工作站

[文档索引](../README.md) · [CLI 参考](../../skills/endlesst-cli/references/commands.md) · [网络端口](network-ports.md)

适用于本仓源码构建。普通桌面端仍默认连接官方 Cloud。实验室可单独启动无界面服务，让 Codex 所在电脑经明确授权访问现场板卡。开发机和板卡在同一台电脑上时，使用回环地址即可。

## 先在本机跑通

按[源码构建](../../README.zh-CN.md#源码构建)准备 Node.js、npm、Python 和依赖。以下命令在项目根目录运行，需要 OpenSSL。请选择独立的现场账号和可信的单用户环境。本机管理接口沿用回环信任，同机其他用户或进程也可能管理设备。

```bash
npm run build
umask 077
export ENDLESS_TERMINAL_CONFIG_DIR="$(mktemp -d)"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=Terminal -addext subjectAltName=IP:127.0.0.1 \
  -keyout "$ENDLESS_TERMINAL_CONFIG_DIR/direct.key" -out "$ENDLESS_TERMINAL_CONFIG_DIR/direct.pem"
npm start -- --offline --direct https://127.0.0.1:9443 \
  --cert "$ENDLESS_TERMINAL_CONFIG_DIR/direct.pem" --key "$ENDLESS_TERMINAL_CONFIG_DIR/direct.key"
```

这个例子使用临时目录。重启时沿用同一目录、证书和参数才能识别已有授权。在另一个终端设置相同的 `ENDLESS_TERMINAL_CONFIG_DIR`。打开启动输出中的本机 HTTP 地址，或运行 `node_modules/.bin/electron packages/terminal --attach` 附着到已运行的本机服务。退出附着窗口会保留服务。无图形环境下用下面的 CLI 管理。桌面更新和 Windows 桌面操作取决于实际运行环境。

- `--offline` 在当前进程禁用 Cloud 注册与账号入口，保留原配置。恢复默认启动方式即可继续使用原 Cloud。这个开关只控制 Terminal 的连接路径，宿主机网络、第三方工具和 Codex 自身的网络需求另行管理。
- 私网或 VPN 用现场电脑可绑定的 IPv4 地址替换证书 SAN 和 `--direct` 中的回环地址。支持回环、RFC 1918 私网和 100.64.0.0/10。只向可信对端开放直连端口。管理端保留回环，不能与 `--no-auth` 混用。
- 直连监听器只提供 HTTPS 单次配对和 WSS 设备 RPC。客户端验证邀请中的自签名证书、IP 与设备 ID，凭据只用于该入口。未授权连接即使来自回环也会被拒绝。直连失败不会回落到 Cloud。证书到期或 IP 改变时，在现场撤销旧授权，更新证书并重新配对。
- 在服务目录保管私钥、授权文件、截图、设备档案和账号信息。邀请只通过可信渠道传递，避免写入命令参数、终端录屏或日志。设备主密钥不能替代直连邀请。

## Linux 视频采集

Linux 使用 FFmpeg 的 V4L2 输入，按 /dev/v4l/by-id、/dev/v4l/by-path、/dev/videoN 的顺序选择可用路径。用现场界面核对视频源并保存档案。一个采集卡可能有多个节点，部分仅提供元数据，请以实际抓帧结果为准。只有动态编号的设备在拔插后可能对应另一块板，使用前重新确认物理接线。限权抓帧遇到 ID 缺失或重复时会拒绝。Windows 沿用 DirectShow。请核对服务用户是否有对应视频和串口节点的读写权限。

## 现场建档和授权

在调试档案中保存板卡标识、固件版本、串口、串口序列号与采集源，或者用 `access configure` 保存完整档案。以下均为模拟值。每块板使用独立 UUID，修改时提交完整档案。串口序列号标识转接器，接线改变后仍需人工确认板卡。视频源和供电通道也需现场确认。

```bash
node dist/cli/index.js access configure --input - <<'JSON'
{"target":{"id":"ca070a27-a741-4fe0-88c9-43472cad6a13","name":"Bench A","boardId":"board-A","firmware":"baseline","serial":{"port":"/dev/ttyUSB0","baudRate":115200,"serialNumber":"example-A"},"video":{"deviceId":"example-video"}}}
JSON
node dist/cli/index.js access profiles
```

先在现场打开串口，或重启服务加 `--monitor ca070a27-a741-4fe0-88c9-43472cad6a13`。该参数只打开档案中身份唯一且路径匹配的串口。更换端口或出现重复序列号时，现场核对并更新绑定。服务重启不会自动重发按键、命令、供电操作或刷写任务。

在「让 Agent 连接」中选观察或调试、档案、时长和私网直连。也可在现场用 CLI 签发。下面的管道仅用于同机试用，邀请直接交给配对进程。

```bash
node dist/cli/index.js access invite --input - <<'JSON' | node dist/cli/index.js device connect --invite-stdin --as bench
{"mode":"session","direct":true,"policy":{"targetId":"ca070a27-a741-4fe0-88c9-43472cad6a13","actions":["serial.read","video.capture"],"durationMs":3600000}}
JSON
node dist/cli/index.js device status --device bench
```

远程开发者在自己的电脑运行 `device connect --invite-stdin --as bench`，通过标准输入接收邀请。十分钟内只能兑换一次。示例授权自兑换起一小时有效。使用 `access list` 查看授权 ID 和到期时间，`access revoke --name <授权ID>` 立即结束授权或取消待用邀请。更改档案的板卡或外设绑定需重新授权。更新固件版本允许继续复测。

| 授权动作 | 范围 |
| --- | --- |
| `serial.read` | 读取已打开串口的接收数据，允许加入和离开观察会话 |
| `video.capture` | 枚举指定采集源并取单帧 |
| `serial.write` | 包含串口读写，写入及打开前必须取得控制权并匹配唯一序列号 |
| `power` | 仅限档案中绑定的供电主机和端口，改变通断需要控制权 |
| `host.exec`、`desktop` | 宿主机级高权限，单独邀请且省略 targetId。可以影响整台主机，仅适用于可信管理员 |

每个限时邀请必须指定动作和 1000 至 2592000000 毫秒的期限。现场总开关继续生效。Cloud 模式也支持限时权限，去掉 `direct` 即可。既有整机邀请和账号连接维持原有范围。请在共享实验室逐项检查并撤销过宽的旧授权。授权到期或撤销会断开连接，已经发到硬件的动作仍需核对结果。

## Linux 用户服务

在已完成构建的稳定路径运行。脚本使用当前用户的 systemd 和默认源码配置目录，通常为 `~/.config/endlesst-terminal-source`。不要与独立运行的同配置服务并发使用。安装会生成专用证书、写入用户单元、启用并启动或重启服务，默认离线并仅监听回环。

```bash
python scripts/terminal_service.py preview
python scripts/terminal_service.py install
python scripts/terminal_service.py status
python scripts/terminal_service.py logs
```

首次安装可指定 `--ip`、`--port`、`--monitor`。若需注册到原 Cloud，加 `--cloud`。安装命令重复执行时给出完整参数。脚本保留已有证书和私钥。运行期间可用 `start`、`stop`、`restart`、`disable`，停用自启与停止当前进程需分别执行。用户单元随用户管理器启动。需要未登录即运行时，由主机管理员评估用户驻留、外设权限和密钥保护。先用 `status`、`logs` 核对端口占用、权限、证书和档案，不要公开原始日志。

## 排查与复测

先读取 `profile list` 和 `bench status`，核对目标、当前控制者和实际固件。观察者可以并行采集。调试者先用 `bench claim`，默认 60 秒，可用 `--duration-ms` 指定 1 秒到 15 分钟，且不超过授权期限。再次申请可续期。用 `bench release` 释放后再由另一客户端申请。现场可用 `access takeover` 接管，`access release` 释放。控制权覆盖指定串口和供电接口，其他协议及宿主机管理员权限需独立管理。

```bash
id=ca070a27-a741-4fe0-88c9-43472cad6a13
node dist/cli/index.js bench status --device bench --id "$id"
node dist/cli/index.js bench capture --device bench --id "$id" --output "$HOME/bench-runs"
```

将第一次返回的文件路径设为 `before`。经授权部署修复并更新现场档案的实际固件版本。再次采集时从原游标续读，将新文件路径设为 `after`。

```bash
node dist/cli/index.js bench capture --device bench --id "$id" --input "$before" --output "$HOME/bench-runs"
node dist/cli/index.js bench compare --input "$before" --to "$after" --pattern 'display init failed'
node dist/cli/index.js bench view --device bench --id "$id" --input "$before"
node dist/cli/index.js bench prune --output "$HOME/bench-runs" --days 7 --max-mib 500
```

- `bench view` 由 CLI 在操作电脑的回环地址提供只读网页。用本机浏览器打开临时链接，刷新可对照基线和当前画面、日志、控制者。按 Ctrl+C 关闭，请勿转发链接、代理到公网或在共享终端公开输出。
- 通过常驻 CLI 使用宿主机、SSH 或 Telnet 主 Shell 时，操作端断开会触发 `stream.detach`。现场 Terminal 进程和 Shell 仍在运行、原授权仍有效时，原会话所有者可在 60 秒内重新附着。主动关闭会结束会话。旧版服务端不支持分离时，代理沿用原来的关闭行为。
- 串口历史在现场进程内有限保留。断线后显式传入前一次采集文件，才会按游标补读。记录缺口或样本缺失时，先补证据。比较只匹配给定字面文本，图像需要人工或经授权的 Codex 判断。日志错误消失不能证明画面恢复。
- 采集文件含原始接收内容与截图，保存在操作者指定的私有目录。分享前只预览和导出 `bench compare` 输出的摘要。该摘要没有原始日志、图片或档案明文。清理默认预览，核对后加 `--apply`，只处理格式和名称匹配的采集文件。现场服务原有截图目录单独管理。
- 现场确认时另测断网、冷启动、拔插同型号设备和撤销后的重连。ARM Linux 网关还需实测目标板驱动、串口和采集卡兼容性、稳定性、功耗与维护成本。

## 验证范围

2026-12-16 在 Ubuntu 24.04、Node.js 24 上完成源码构建、协议同步检查、610 项 Vitest 用例、4 项 Python 用例及自建 Cloud 的配对与中继联调。包含 5 项使用临时 coturn 进程的回环测试。复现时需将 `ENDLESST_TEST_TURNSERVER` 指向本机测试用 turnserver 可执行文件，否则这 5 项会跳过。

| 证据 | 已核对的结果 |
| --- | --- |
| [离线与协作测试](../../test/integration/direct.test.ts) | 自签名证书校验、主密钥拒绝、限权、撤销、断线续读、控制权、启动串口绑定和只读快照页面 |
| [常驻代理测试](../../test/cli/rpc-multiplexer.test.ts)和[重连测试](../../test/integration/cli-recovery.test.ts) | 操作端断开后可重新附着宿主机 Shell 并主动关闭。Cloud 重启后常驻 CLI 恢复连接，现场 Terminal 重启后可新建通道 |
| [Cloud 授权测试](../../test/platform/device-access.test.ts) | 既有配对与新限权邀请可以分别重连，重连保持权限 |
| [视频后端](../../test/terminal/ffmpeg-backend.test.ts)与[采集服务](../../test/terminal/video-manager.test.ts) | 模拟 Linux 设备目录和采集进程核对稳定路径及 FFmpeg 参数，限权抓帧拒绝同名替换和重复标识 |
| [用户服务脚本测试](../../test/scripts/test_terminal_service.py) | 隔离目录中生成证书和单元，模拟 systemctl 操作，重复安装保留证书密钥。单元另经 systemd-analyze verify 解析 |
| 本地进程联调 | 管理端与开发端分别在两个无公网路由的 Linux 网络命名空间内运行，经虚拟网卡连接。现场打开系统伪串口，开发端用独立 CLI 配对、读取接收数据并标记缺失画面。重启服务后复用原授权再次通过。Chromium 已检查英文授权界面及档案字段回显 |

尚未在实际系统中启用用户单元并重启主机。实体板卡、视频采集卡、多机 VPN、连续无人值守和 ARM 设备的验收仍待进行。
