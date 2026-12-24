# 命令说明

先用 `endlesst-cli schema` 获取可用命令，`endlesst-cli schema <命令路径>` 获取该层子命令或具体操作的选项和输入定义。以下端口与设备名称只是示例，执行前从当前服务枚举实际值。

## 调试工作站

现场按 [Terminal Server 指南](https://github.com/endless-sky-tech/endless-terminal/blob/master/docs/运维/terminal-server.md) 建档和签发邀请。私网邀请也用 `device connect --invite-stdin --as bench` 配对，按保存的名称选设备，不加 Cloud 或传输选项。以下命令可通过 `schema bench` 查询。

- `bench status --device bench --id <档案UUID>` 查看控制者。限权客户端写入前用 `bench claim`，结束用 `bench release`，同样指定设备和档案。
- `bench capture --device bench --id <档案UUID> --output <私有目录>` 采集，附加 `--input <上次文件>` 续读。同一设备、档案、板卡和外设才能对比。
- `bench check --device bench --id <档案UUID> --input <上次文件> --output <私有目录> --expect <成功原文> --pattern <故障原文>` 从上次游标只读复测一次。成功标记出现、未见故障且证据连续才通过。可加 `--require-frame` 要求有帧，仍需另行复核图像。异常时可选 `--notify-port <端口>` 仅发送脱敏结果到本机 /regression。见[回归验证](https://github.com/endless-sky-tech/endless-terminal/blob/master/docs/测试/回归验证.md)。
- `bench compare --input <基线文件> --to <复测文件> --pattern <故障原文>` 输出脱敏摘要。日志特征未重现仍需确认画面。用 `bench view --device bench --id <档案UUID> --input <基线文件>` 在本机浏览器复核当前状态。
- `bench prune --output <私有目录> --days 7 --max-mib 500` 先预览。经确认后加 `--apply` 才执行删除。

## 智鸟 HTTP 电源开关

```text
endlesst-cli power status --host 192.168.1.50 --json
endlesst-cli power set --host 192.168.1.50 --state on --json
endlesst-cli power set --host 192.168.1.50 --state off --json
```

`--host` 指定 GSPM1B2 插座，`--port` 默认为 80。Terminal 从现场网络向插座的 `/command` 发送请求。以回读的 `state` 判断通断，空载时功率可以为零。超时后先查询状态，再决定是否重发。该能力受 Terminal 本机的 `power` 权限控制。

## Matter（Windows 桌面 Terminal）

先用 iPhone“家庭”完成设备入网，在配件设置中开启配对模式，再把新共享码通过 Web UI 或 `matter pair --input -` 提交给 Terminal。stdin JSON 的形状为 `{"pairingCode":"手机生成的共享码","name":"台架电源"}`；不要把真实共享码写入 shell 历史、聊天或日志。只支持已入网设备的 IP 配对，Thread 设备需保留边界路由器。

```text
endlesst-cli matter pair --input - --json
endlesst-cli matter list --json
endlesst-cli matter inspect --node-id <节点编号> --json
endlesst-cli matter rename --node-id <节点编号> --name "台架电源" --json
endlesst-cli matter read --node-id <节点编号> --endpoint-id <实际端点> --cluster-id 6 --attribute-id 0 --json
endlesst-cli matter invoke --node-id <节点编号> --endpoint-id <实际端点> --cluster-id 6 --command-id 1 --json
endlesst-cli matter invoke --node-id <节点编号> --endpoint-id <实际端点> --cluster-id 6 --command-id 0 --json
endlesst-cli matter watch --revision <list返回的revision> --timeout-ms 30000 --json
endlesst-cli matter remove --node-id <节点编号> --json
```

`nodeId` 是 64 位十进制字符串，不是 IP 地址；端点必须取 `list/inspect` 返回值，不假定为 1。OnOff 的功能簇为 6、状态属性为 0、关命令为 0、开命令为 1；执行后读取状态确认。`watch` 是一次最长 30 秒的观察，后续调用使用返回的 `revision`。通用属性写入用 `matter write --value <JSON>`，命令参数用 `matter invoke --payload <JSON>`；64 位整数和字节串分别使用 `{"$bigint":"..."}`、`{"$bytes":"base64"}`。

Matter 受 Terminal 本机的 `matter` 权限开关控制。移除设备需要在线并成功撤销 Terminal 的控制身份；失败时保留凭据以便重试。当前没有真实 iPhone/插座和 Windows 运行证据时，mock 或 SDK 主机测试不能代替真机验收。

## 其他设备与会话

```text
endlesst-cli device status --json
endlesst-cli device status --detail --json
endlesst-cli device audit --limit 100 --json
endlesst-cli session list --json
endlesst-cli session attach --session-id <会话ID>
endlesst-cli serial list --json
endlesst-cli serial connect --port COM3 --baud-rate 115200 --answer-cursor-query --json
endlesst-cli serial status --port COM3 --json
endlesst-cli serial exec --port COM3 --command "uname -a" --expect "[#>]\s*$" --clean-output --json
endlesst-cli serial read --port COM3 --lines 30 --json
endlesst-cli serial read --port COM3 --json
endlesst-cli serial wait --port COM3 --cursor <read返回的cursor> --pattern "login:" --timeout-ms 30000 --json
endlesst-cli serial profile get --port COM3 --json
endlesst-cli serial profile set --port COM3 --default-line-ending cr --default-prompt-pattern "sh>" --json
endlesst-cli serial watch --port COM3 --duration-ms 10000 --json
```

命令行正则中的反斜杠只需传递一次，复杂模式优先放进 JSON 文件。`--input` 参数是 UTF-8 JSON 文件，字段名使用 camelCase；显式命令参数覆盖文件中的同名字段。`serial connect` 可选 `--data-bits 8`、`--stop-bits 1`、`--parity none`、`--answer-cursor-query`，缺省沿用已有会话参数；`serial status` 返回会话状态、波特率与自身模式（owner/writer/observer）。`--answer-cursor-query` 让服务端自动应答设备的 `ESC[6n` 光标查询（回 `ESC[1;1R`）：linenoise 等行编辑 shell 每条命令都发该查询并阻塞到收到应答，无 GUI 终端在线时必须开启，否则 `serial exec --expect` 会一直等待；它是会话级开关，也适用于 GUI 观察中的同一端口。

`serial wait` 省略 `--cursor` 时从当前缓冲末尾开始，只匹配之后到达的新数据；要回看或匹配历史缓冲，先用 `serial read` 取得游标再传回。`serial read` 返回 `{data, nextCursor, oldestCursor, overflow, source}`；可组合 `--cursor` 与 `--lines`，先增量读取再截取最近 N 行。read/wait 默认 `--source all`；接续 exec 的游标时通常选 `--source rx`，以免混入发送字节。同一会话内各方向共用 cursor，`--source` 只决定过滤方向。cursor 必须原样传回；`oldestCursor` 是缓冲区仍可读的最旧位置，更旧的游标读取会返回 `overflow: true`；无效游标返回 INVALID_CURSOR，需省略 `--cursor` 重新读取。

二进制发送例子：

```text
endlesst-cli serial write --port COM3 --encoding hex --data "0x7E,0x00,0xFF,0x7E" --json
endlesst-cli serial write --port COM3 --encoding base64 --data "fgD/fg==" --json
endlesst-cli serial write --port COM3 --binary-file payload.bin --json
endlesst-cli serial write --port COM3 --binary-file - --json
endlesst-cli serial write --port COM3 --data "boot" --line-ending cr --json
endlesst-cli serial exec --port COM3 --binary-file payload.bin --line-ending none --expect "sh>" --json
endlesst-cli serial exec --port COM3 --command "" --line-ending cr --expect "sh>" --json
endlesst-cli serial read --port COM3 --cursor <exec返回的cursor> --source rx --json
```

`serial write` 默认不追加任何换行（`--line-ending` 可选 none/lf/cr/crlf，与 exec 同一规则）；只发一个回车可用 `serial exec --command "" --line-ending cr`。帧只用于演示编码，发送前采用目标设备已知协议。hex 支持连续数字、空白、冒号、逗号分隔，每段必须是完整字节（偶数位），`0x` 只允许在段首；`0x1,0x2`、`100x` 均为非法输入；base64 支持标准字符集和可省略的末尾填充，拒绝非法字符。`--binary-file` 原样读取字节并自动使用 base64，与 `--encoding`、`--data-file`、data/command 互斥；不能让 JSON 输入与载荷同时读取 stdin。管道上游须提供原始字节，避免 shell 将二进制转换成文本。注意 `--data`/`--command` 的值含空格时必须整体加引号，否则多余单词会被当成子命令。

exec 的行尾继续按参数、profile、默认 LF 的顺序确定；只有 `--line-ending none` 不追加字节。`--full` 可查看真实 `sentBytesHex`。编码只控制发送，等待正则、输出和日志仍按 UTF-8 文本处理；单次 JSON-RPC 请求体上限 10 MiB，包括完整 JSON 与编码膨胀；CLI 在上传前检查实际 UTF-8 字节数，超限返回退出码 2；stdin 等待 EOF 后发送。

多步骤流程由 agent 组合原子工具：先 read 取得游标，再 write，最后 wait 使用该游标与同一 source；条件未匹配时检查设备输出，再决定后续动作。`serial watch` 通过 `stream.open`/`stream.credit`/`stream.close` 接收实时帧，每行 NDJSON 含 `streamId`、`sequence`、`direction`、`cursor` 和 base64 `dataBase64`。配置默认值使用 `serial profile get/set`，所有入口（CLI、Web UI）共用同一方法。

```text
endlesst-cli hid config get --json
endlesst-cli hid config set --input hid.json --json
endlesst-cli hid keyboard press --key enter --json
endlesst-cli hid keyboard combo --keys ctrl,c --json
endlesst-cli hid keyboard type --data-file text.txt --json
endlesst-cli hid mouse move --dx 10 --dy -5 --json
endlesst-cli hid mouse click --button left --json
endlesst-cli hid mouse move-to --x 100 --y 120 --width 1920 --height 1080 --json
endlesst-cli hid mouse click-at --x 100 --y 120 --width 1920 --height 1080 --json
endlesst-cli hid calibration status --json
endlesst-cli hid calibration run --width 1920 --height 1080 --json
endlesst-cli media devices --json
endlesst-cli media sources --json
endlesst-cli media play --source-id camera --tracks video,audio
endlesst-cli media capture --device-id <枚举所得ID> --output frame.jpg --json
endlesst-cli media stream start --device-id <枚举所得ID> --fps 30 --json
endlesst-cli media stream status --json
endlesst-cli media stream stop --device-id <枚举所得ID> --json
```

`hid config set` 输入为 `{ "hid": { "keyboard": { "port": "...", "baudRate": 9600 }, "mouse": { "port": "...", "baudRate": 9600 } } }`，保存时需提供完整配置。HID 文本输入采用美式键盘 ASCII；不会自动输入中文。

`media capture` 支持 `--region` JSON `{ "x": 0, "y": 0, "w": 640, "h": 480 }`、`--resize-width`、`--resize-height`、`--format jpg|png`、`--quality`。默认抓取不指定设备时的首个枚举设备；已有视频流时应显式选定该流的 deviceId。

绝对鼠标动作支持 `--source-x/y/width/height` 指明输入坐标空间内的有效设备画面区域，以及 `--absolute-width/height` 覆盖已有 CH9329 校准范围。ROI 截图上的点击位置必须先换算回设备屏幕坐标，不应直接把裁剪后坐标当成全屏坐标。`hid calibration run` 采集若干绝对坐标点并拟合 CH9329 坐标范围，结果写入服务端 `svr-config.json`。

CLI 自身：

```text
endlesst-cli --help                        # 总览；<命令> --help 或 help <命令> 查看选项、必填项与示例
endlesst-cli serial                        # 只给分组名：列出该组子命令
endlesst-cli help input                    # 专题：input、output、serial-cursor、env
endlesst-cli update --check --json         # 只检查新版本，返回 current/latest/updateAvailable
endlesst-cli update --json                 # 从发布渠道下载并校验后替换当前可执行文件；--to <版本> 指定版本（含回退）
endlesst-cli completion bash               # 输出 bash 补全脚本：source <(endlesst-cli completion bash)
```

布尔选项是无值开关：`--clean-output`、`--answer-cursor-query`，对应关闭写成 `--no-clean-output`、`--no-answer-cursor-query`（二者互斥）。独立版遇到新版时，`--json` 模式在标准错误输出 `{"event":"cli.update.available","current":"…","latest":"…","command":"endlesst-cli update"}`。业务结果仍从标准输出读取。设置 `ENDLESST_NO_UPDATE_CHECK=1` 可关闭主动提醒。`update` 从发布渠道（默认优先 AtomGit，备用 GitHub，`ENDLESST_RELEASE_BASE` 可改）取平台清单，下载可执行文件并校验大小、SHA-256 和真实版本后替换当前程序，失败保留旧程序。用户无需 Node/npm；只支持独立发行版，源码入口返回 `UPDATE_UNSUPPORTED`。渠道不存在或网络不通返回 `UPDATE_CHECK_FAILED`，下载失败返回 `UPDATE_DOWNLOAD_FAILED`，摘要不符返回 `UPDATE_VERIFY_FAILED`，候选版本不符返回 `UPDATE_INSTALL_VERIFY_FAILED`。升级后运行着的 `connection` 需 stop 再 start。指定版本必须已以独立包发布；不处理旧 npm 清单。


退出码：0 成功；1 业务失败或等待未匹配；2 参数错误；3 通信、鉴权或服务版本问题。服务端默认启用远程秘钥鉴权，远程连接在握手时校验设备秘钥或账号客户端授权派生的 Bearer 凭据；media capture 的图片字节经同一 RPC 返回。CLI 不会启动第二个串口管理进程。


## TCP 转发与文件传输

`tcp forward --local 18080 --target 192.0.2.10:80`，默认回环监听，经已建立的 P2P/TURN/relay 通道访问 Terminal 所在网络。RTSP 使用 `-rtsp_transport tcp`；不转发 UDP。Ctrl+C 回收监听与子流。

`host upload/download --source <源路径> --destination <目标路径>` 上传或下载二进制文件；`ssh upload/download` 再加 SSH 主机、用户、已核对的指纹和认证参数，使用内置 SFTP。`--resume` 校验前缀后按偏移续传，完整 SHA256 一致后才提交最终文件；`--overwrite` 显式允许覆盖，SFTP 覆盖需要原子 rename 扩展。目标目录由 Terminal 本机“能力权限”中的 hostRoots/sshRoots 配置，`device status --detail` 返回允许的目录。

结果报告 transport、文件字节、双向 RPC 字节、SHA256 与速度；stderr 每秒输出进度。`--max-relay-bytes` 可限制本次 TURN/relay 的 RPC 字节，预算不等于 Cloud 账单，已在途数据仍有开销。

## 宿主机与管理边界

```bash
endlesst-cli host exec --command 'uname -a' --json
endlesst-cli host exec --command 'pwd' --cwd /tmp --json
endlesst-cli host shell
```

命令在 Terminal 宿主机执行，使用其文件、网络、硬件和进程权限；`host shell` 需要交互 TTY。`host exec --input <JSON 文件>` 可传 `env` 字符串映射。`device status --detail` 可读取当前权限。

`host exec` / `ssh exec` 可用 `--stdin-file <文件|->` 流式提供原始 stdin，完成后发送 EOF。`host exec --shell none --program <程序> --args <JSON数组>` 直接传参；Windows 可选 cmd/powershell，Linux 可选 sh。`--output-encoding auto` 使用 Terminal 的控制台代码页，也可指定 gbk/utf8/base64；`--raw` 直接输出原始字节。

默认执行期限 600000 ms，`--run-timeout-ms` 最长一天，独立于单次 RPC 的 `--request-timeout-ms`。`--background` 返回 operationId，使用 `job status/logs/cancel --operation-id <UUID>` 查询或取消。日志按 stdoutOffset/stderrOffset 分段返回 base64。任务在客户端断连后继续；Terminal 重启后未完成记录为 interrupted，不自动重放。提交响应丢失时先用任务 ID 查询，不要重发升级命令。SSH 取消会请求 TERM 并关闭通道，仍需核对设备自身进程状态。

能力权限、设备秘钥轮换和注册配置由 Terminal 本机管理。嵌入式部署可使用设备本机工具调用统一 RPC。

## Telnet（经 Terminal 内置客户端）

`endlesst-cli telnet shell --host 192.168.1.10 --port 23 --device <deviceId>` 打开交互控制台，默认端口为 23，不支持 `--json`。CLI 仍通过 Cloud 发现 Terminal，TCP 连接由 Terminal 从其所在网络发起；支持终端类型、窗口尺寸与回显协商，网络能力权限关闭后不能连接。Telnet 使用明文，请限于可信网络。按需输入远端用户名和密码，不保存到调试档案或命令参数。

## SSH（经 Terminal 内置客户端）

SSH 由 Terminal 从其所在网络发起，不依赖本机预装 `ssh`；目标是远程 Terminal 所在网络时统一加 `--device <deviceId>`。

```text
endlesst-cli ssh host-key --host 192.168.1.10 --port 22 --json
endlesst-cli ssh exec --host 192.168.1.10 --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-password-env DEVICE_SSH_PASSWORD --command "uname -a" --json
endlesst-cli ssh exec --host 192.168.1.10 --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-private-key-file ./id_ed25519 --command "uname -a" --json
endlesst-cli ssh shell --host 192.168.1.10 --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-private-key-file ./id_ed25519
```

- `--host-key-sha256` 必填，值取 `ssh host-key` 并向用户核对后使用，格式 `SHA256:<base64>`。
- 认证只能选一种：`--ssh-password-env`（环境变量）、`--ssh-private-key-file`（文件内容经 CLI 临时送达 Terminal，不落盘）或 `--input` JSON `{"auth":{"password":"..."}}` / `{"auth":{"privateKey":"..."}}`。不要把凭据写进命令参数、聊天或日志。
- `ssh exec` 适合自动化；`ssh shell` 是交互式 TTY（不支持 `--json`），终端尺寸随窗口变化。

## 首次连接账号设备

每台 Terminal 用持久 deviceId（`dev-` 加 16 位小写 hex）标识。默认由 Cloud 协商。私网直连须有现场签发的直连邀请，明确选择已保存的条目。先从 Terminal 菜单栏“平台 → 账号”打开账号窗口，网页注册后在 Terminal 登录并自动绑定，再在 CLI 登录同一账号：

```text
endlesst-cli cloud login
endlesst-cli device connect
endlesst-cli device status --json
# 多设备时显式按名称选择；--as 是本机条目名称
endlesst-cli device connect --cloud cloud --device-name "办公室电脑" --as office
endlesst-cli device select --name office
```

首次 `cloud login` 默认添加官方 Cloud `cloud`；自建会员 Cloud 首次用 `cloud login --name cloud --url wss://cloud.example.com`。已保存的 Cloud 用 `cloud login --name cloud`，不再加 `--official` 或 `--url`。登录提示浏览器网址和授权码，由用户完成授权；客户端凭据保存于 0600 的 `cli-servers.json`，自动刷新且输出脱敏，不读取或打印该文件中的凭据。

账号 `device connect` 使用当前客户端授权，不需要设备秘钥；加 `--token-prompt` 或 `--token-stdin` 会被拒绝。仅一台设备时自动选中，多台时交互选择，非交互任务显式指定名称或 ID。同名设备不随机选择。首次账号条目默认名为 `terminal`、`terminal-2` 等，已配对设备默认沿用原条目名，也可用 `--as` 自定义。成功后设置默认设备。

设备操作可用 `--device <deviceId>`、已保存的条目名称或默认设备；多设备任务始终显式指定目标。同一 ID 有多个 Cloud 配对时加 `--cloud <名称>`。无配对条目或默认设备时明确报错，不回落本机。`--url` 只配置 Cloud 基地址，例子不附加 `/cloud`；CLI 会补全 WebSocket 路径。`--server`、`server add` 和任意 Terminal 地址参数已移除。

`cloud logout --name cloud` 先撤销当前客户端再清除本机登录；账号中心也可撤销对应操作电脑并断开其连接。购买尚未开放，账号设备与连接额度以 Cloud 配置为准。

## 游客设备秘钥配对

在 Terminal 菜单栏“平台 → 账号”启用免费连接，从顶部“CLI 配对”或“平台 → CLI 配对”取得 deviceId 与设备访问秘钥：

```text
endlesst-cli cloud add --name guest --official
endlesst-cli device connect --device <deviceId> --cloud guest --token-prompt
endlesst-cli device status --device <deviceId> --cloud guest --json
```

游客使用 `device list --cloud <名称>` 时只显示该 Cloud 下本机已配对条目；条目默认以 deviceId 命名，`--as` 可覆盖。秘钥在交互终端隐藏输入；已有可信输入通道可用 `--token-stdin`，不把秘钥放进命令参数、URL、聊天、日志或仓库。官方游客必须提供设备秘钥，不能省略秘钥连接免密设备。账号接管后使用所属账号登录与客户端授权，不继续输入游客秘钥。

游客或使用设备秘钥的私有 Cloud 在设备秘钥轮换后更新配对：

```text
endlesst-cli device set-key --name <配对条目名> --token-prompt
endlesst-cli device status --device <deviceId> --json
```

自动化也可用 `--token-stdin` 或 `--token-env` 更新。新秘钥经设备身份和鉴权验证后才保存，失败保留旧值；账号连接使用客户端授权，不用此命令更换账号凭据。只删除本机配对不会轮换设备秘钥，也不会撤销云端账号授权。

## 自建 Cloud 与常驻连接

Terminal 在本机“平台连接”配置自建 Cloud 的基地址并启用 agent，按 Cloud 配置审批；注册凭据是每台设备独立生成的值，不是 CLI 的部署者 token。源码 Terminal 的启动参数是 `--agent-url` 和 `--agent-registration-token`，没有 `--agent-token`；生产配置通过本机管理界面或统一 RPC 输入凭据，不写入命令参数。

私有 Cloud 的 CLI 部署者模式与会员账号登录是两种部署方式，不能用部署者 token 绕过会员授权。私有部署的例子：

```text
endlesst-cli cloud add --name ecs --url wss://cloud.example.com --token-prompt
endlesst-cli device list --cloud ecs
endlesst-cli device connect --device <deviceId> --cloud ecs --token-prompt
endlesst-cli device status --device <deviceId> --cloud ecs --json
```

`cloud add` 输入的是部署者 token，`device connect` 输入的是设备访问秘钥；Terminal 免密模式下，私有部署可省略设备秘钥。会员高级自动化另有 `cloud claim --cloud cloud --device <deviceId> --pairing-code <八位配对码>`，须验证设备本机配对证明；普通用户在 Terminal 登录自动绑定即可。

Cloud 信令和 relay 共用 WSS；P2P 使用两端动态 UDP，不依赖 FRP。公网入口、双端口 STUN、内部端口及出站要求见 [网络端口](https://github.com/endless-sky-tech/endless-terminal/blob/master/docs/运维/network-ports.md)。`--transport` 默认 `auto`，最多三次 P2P 建链和实际 RPC 验证失败后回落 relay；`p2p` 失败即报错，`relay` 强制中继。STUN 地址由 Cloud 下发，`device connect --stun-server <主机:端口>` 可保存覆盖，单次命令也可覆盖。`device status --json` 的 `transport` 报告实际数据通道。远程 Cloud 必须使用 WSS，回环测试可用 WS；设备秘钥不进入 Cloud 控制信令或 URL。

```text
endlesst-cli connection start
endlesst-cli connection status
endlesst-cli connection stop
endlesst-cli device remove --name <配对条目名>
endlesst-cli cloud remove --name ecs
```

`connection start` 为已配对的 Cloud 条目建立常驻连接，可用 `--device <deviceId>` / `--cloud <名称>` 筛选。后续进程通过带随机凭据的本机 RPC 入口，共用一条上游 WebSocket，host/SSH、文件和转发可并发；隧道断开自动重连，移除条目后对应隧道停止。状态 `cloud-daemon.json` 和日志 `cloud-daemon.log` 位于 CLI 凭据文件所在目录；升级后 stop 再 start 才加载新版本。单次命令显式 `--transport` 或 `--stun-server` 时按参数内联建连，不附着 daemon。

`media play` 复用常驻控制连接和本条命令已验证的能力表。播放命令断开时，常驻进程关闭该命令创建的媒体会话。播放期间的音视频由 Terminal 经 WebRTC 发送给浏览器。

## 调试档案

`profile list --json` 读取当前 Terminal 的档案；`profile save --input target.json` 保存严格结构 `{ "target": { "id": "UUID", "name": "开发板", "serial": { "port": "COM3", "baudRate": 115200 } } }`，同 UUID 更新，同名新档案拒绝。`profile remove --id <UUID>` 只删除档案，保留设备与全局操作。可选参数包括 video、hid、ssh、telnet 和 commandIds；完整结构以 `src/common/targets.ts` 的 schema 为准。SSH 不接受密码或私钥内容。应用档案属于客户端的配置恢复与编排，不引入第二个设备控制入口。


## 共享会话能力

`session list` / `session attach` 需要目标设备提供相应的共享会话方法。`session attach` 加入已有 SSH、Telnet 或宿主机 shell，双方可输入和控制；最后参与端退出才关闭进程，不支持 `--json`。串口用原有 connect/watch/write，视频生产流自动显示为 UVC 会话；默认不打开视频。原生 C++ 服务不公布桌面专属共享会话方法，CLI 返回明确的 `INCOMPATIBLE_SERVER`。


## 按目标操作 Windows 与被测设备

先用 `schema computer` 核对 CLI，用 `device status` 核对 Terminal 的方法。需要两端都具备对应的 `computer.*` 方法。缺失时报告版本或授权问题，禁止把被测设备输入转发到 Windows。命令行中的 `--device` 选择 Terminal 配对条目，`--target` 选择该条目可见的操作对象。

```sh
endlesst-cli computer list --device lab-host --json
endlesst-cli desktop windows --device lab-host --process powershell --json
endlesst-cli computer capture --device lab-host --target host --window-id "$window" --json
endlesst-cli computer click --device lab-host --target host --delivery background --frame-id "$frame" --x 120 --y 80 --after-capture --json
endlesst-cli computer type --device lab-host --target host --delivery background --frame-id "$next" --text KVM-2026 --after-capture --json

endlesst-cli computer list --device lab-board --json
endlesst-cli bench claim --device lab-board --id "$board" --json
endlesst-cli computer capture --device lab-board --target "$board" --json
endlesst-cli computer key --device lab-board --target "$board" --frame-id "$frame" --key Down --after-capture --json
endlesst-cli computer click --device lab-board --target "$board" --frame-id "$next" --x 250 --y 285 --after-capture --json
endlesst-cli computer wait --device lab-board --target "$board" --frame-id "$last" --region '{"x":20,"y":40,"w":300,"h":150}' --timeout-ms 3000 --json
endlesst-cli bench release --device lab-board --id "$board" --json
```

- 分别选择已核实的宿主机窗口编号 `$window` 和板卡档案 UUID `$board`。每行的帧变量取同一授权、同一目标上一步返回的 `frameId`，图片在 `filePath`。帧最多有效 30 秒，输入后使用新帧。示例坐标必须按现场图片重新确定。
- 从 0.2.15 起，Windows 坐标和键盘默认 `--delivery background`，需要 CLI 和 Terminal 同步更新。0.2.14 的旧路径仍使用前台。后台只接受窗口截图，无法初始化 Cua、窗口变化或驱动拒绝时停止。旧脚本要去掉自动激活、移动鼠标和前台重试。即使返回 `applied=true` 也应回读确认，再使用新帧输入。
- `click`、`drag`、`scroll` 以截图左上角为原点。拖动终点用 `--to-x`、`--to-y`，滚轮用 `--ticks`。键盘组合键可用 `--key A --modifiers ctrl`，部分应用会拒绝后台组合键。Windows 真实 `move` 需要 `--delivery foreground`，可能占用用户键鼠。只有明确获准时才使用前台模式，焦点丢失立即停止。被测设备不接受 `--delivery`，文本限美式键盘可编码字符，键盘动作可以不带帧。
- 板卡授权中，`video.capture` 允许抓帧，`video.stream` 另允许订阅和等待画面变化，`hid.control` 允许申请键鼠控制权，后两者均需同时授予抓帧。串口读写要另行授权，调试口必须与键鼠口分开。Windows 只读用 `desktop.read`，可输入用 `desktop`，两端分别配对。
- `wait --frame-id` 比较可选区域或全图，画面变化不保证指定页面已打开。超时返回 `matched=false`。操作返回 `applied=true` 只说明输入已发送，若同时有 `captureError`，先单独抓帧核对，不自动再发。失败路径也要释放控制权。

## 快照与后台控制

先取快照，按该客户端最近一次快照中的 `actionable=true` 元素操作。引用单次消费且最多有效 30 秒。文字需完整匹配且唯一，忽略空白和大小写。按引用或文字点击沿用快照引擎，不传 `--delivery`。Windows 控件操作默认使用 Cua Driver。快照和文字等待首次初始化失败时自动选择只读 UIA，检查返回的 `engine`。批处理或显式传 `--engine cua` 时初始化失败即停止。显式指定 `--engine uia` 允许原生 UIA 调用，可能切换焦点。若驱动未确认效果，用页面结果判断，避免重发。

```bash
endlesst-cli computer snapshot --device lab-host --target host --window-id "$window" --json
endlesst-cli computer click --device lab-host --target host --ref "$ref" --after-capture --json
endlesst-cli computer wait --device lab-host --target host --window-id "$window" --text "PASS Verify invoked" --json
```

被测设备需要 Terminal 端 MaaFramework。模板用 `snapshot --template settings.png` 获取引用。文字和模板等待返回结构化结果，按需单独抓帧。画面变动时重新观察。

```bash
endlesst-cli bench claim --device lab-board --id "$board" --json
endlesst-cli computer snapshot --device lab-board --target "$board" --json
endlesst-cli computer click --device lab-board --target "$board" --text "打开设置" --after-capture --json
endlesst-cli computer wait --device lab-board --target "$board" --text "系统设置" --json
endlesst-cli bench release --device lab-board --id "$board" --json
```

同一目标可通过 batch 顺序执行 1 到 8 个步骤，两次点击之间必须等待文字。某步失败后停止，查看 completed 和 reason。已执行的步骤不会回滚，禁止直接重放整批命令。

```bash
endlesst-cli computer batch --device lab-host --target host --window-id "$window" --steps '[{"op":"wait","text":"Verify"},{"op":"click","text":"Verify"},{"op":"wait","text":"PASS Verify invoked"}]' --json
```

## Windows 宿主机桌面

```text
endlesst-cli desktop windows --device DEVICE_ID --process WeChat --json
endlesst-cli desktop inspect --device DEVICE_ID --window-id WINDOW_ID --json
endlesst-cli desktop capture --device DEVICE_ID --window-id WINDOW_ID --max-edge 768 --output window.jpg --json
endlesst-cli desktop input --device DEVICE_ID --window-id WINDOW_ID --capture-id CAPTURE_ID --x 120 --y 80 --ticks -3 --after-capture --output after.jpg --json
endlesst-cli desktop input --device DEVICE_ID --window-id WINDOW_ID --capture-id NEW_CAPTURE_ID --action '{"kind":"type","text":"test"}' --wait-for '{"automationId":"Input","property":"value","equals":"test"}' --json
```

- 用 `device status --json` 检查桌面方法，再用 `desktop windows` 按进程筛选。窗口结果含屏幕、物理像素边界和前台状态。遇到多个窗口时，先核对标题和句柄。
- `desktop capture` 默认取前台窗口，也可明示 `--window-id` 截取失焦或被遮挡的窗口。最小化或无法取帧时返回错误。`--format png` 指定 PNG，`--region '{"x":0,"y":0,"width":640,"height":480}'` 按所选范围裁剪。图片保存位置在 `filePath`。
- `desktop input` 默认后台。坐标从截图左上角计算，`--capture-id` 使用最近 30 秒内最新窗口截图的 ID，后台键盘动作也要传。加 `--ticks` 滚动，省略则点击。`--after-capture` 返回操作后的图片位置和新截图 ID。若 `captureError` 与 `applied: true` 同时出现，先核对实际效果再决定下一步。UI Automation 未列出微信正文时可用截图观察，打开未读会话可能改变已读状态。
- `focus`、`activate`、`move`、`invoke` 需显式传 `--delivery foreground`。需要保持前台时，按控件点击用 `computer snapshot --engine cua` 和 `computer click --ref`。
- `--wait-for` 可回读 `name`、`value` 或 `enabled`。`--timeout-ms` 设置等待期限，默认为 1000 毫秒。期限内未匹配时退出码为 1，JSON 仍返回 `confirmation.matched` 和 `applied`，可据此判断是否重试。
