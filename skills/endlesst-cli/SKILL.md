---
name: endlesst-cli
description: 通过 endlesst-cli 控制 Endless Terminal 的 Windows 宿主机，按窗口截图、点击、滚动和回帧，执行宿主机命令并传输文件。也可操作 Terminal 的串口、CH9329 键鼠、音视频采集和内置 SSH。适用于经 Terminal 授权的设备。
---

# endlesst-cli 设备调试

使用已安装的 `endlesst-cli` 命令访问常驻服务。此 Skill 通过 CLI 访问设备。

## CLI 准备

先用 `endlesst-cli schema` 核对实际命令目录。按任务逐层查询，例如 `endlesst-cli schema power` 列出电源操作，`endlesst-cli schema power set` 返回可用选项和参数定义。源码构建后从仓库根目录使用 `node dist/cli/index.js` 代替 `endlesst-cli`。

如果尚未安装，请参阅[项目首页](https://github.com/endless-sky-tech/endless-terminal#readme)。独立发行版可用 `endlesst-cli update --check --json` 查询更新，只有用户明确要求才升级。

## Agent 调用约定

读取当前命令的 `schema` 后再构造参数。设备操作支持 `--input -`，从 stdin 接受一个 JSON 对象，字段名和嵌套结构以 `inputSchema` 为准。设备选择用 `--device` 单独传入。并发操作多台 Terminal 时为每次调用指定已配对名称或 ID。

普通命令读取 stdout 的 JSON 并检查进程退出码，失败时先看 `error.code` 和 `error.data`。串口监听和 TCP 转发逐行读取，交互式 shell 按字节读取。更新提醒与文件进度从 stderr 读取。提交后台任务后保留返回的 `operationId`，通过 `job status` 查询结果。

## 共享实验室

使用前用 `schema bench` 检查当前版本是否支持。先取得授权并核对 `device status`、`profile list` 和 `bench status`。优先用已有只读授权采集，现场管理命令 `access` 由现场人员使用。限权写操作经同意后先 `bench claim`，结束后 `bench release`。连接中断先核对结果，不能自动重发写入、刷写或断电操作。用 `bench capture` 保留私有样本，复测时用 `--input` 传入上一份采集文件。按[命令说明](references/commands.md)核对日志缺口和画面，未经授权不共享原始文件。

## Windows 与外接 KVM

先核对 `schema computer`、`device status` 和 `computer list`。宿主机用 `--target host`，被测设备用获准的档案 UUID。板卡输入先申请控制权，结束后释放。坐标输入先截图并用最新的 `frameId`。Windows 控件点击先 `computer snapshot --engine cua`，再用 `--ref` 或唯一的 `--text`。自动回退的 UIA 只读，显式选择 UIA 操作可能抢焦点。Windows 的坐标和键盘操作默认后台，使用窗口截图的 `frameId`。需要保持前台时显式传 `--delivery background`，不支持就停止。禁止自动切换目标、改用前台或回退到全局 HID。用 `computer wait --text` 或回帧核对结果。详见[操作示例](references/commands.md)。

## 设备寻址

每台 Terminal 由持久 deviceId 标识，默认使用 Cloud 协商连接。现场另行签发的私网直连邀请绑定证书，不自动回落到 Cloud。用户可以使用已保存的设备名称或默认设备，不要求手抄内部 ID。

先运行 `endlesst-cli device list --json` 检查已保存的目标；已有目标时直接 `device status` 验证并继续原任务。账号设备在 Terminal 菜单栏“平台 → 账号”登录后自动加入，操作电脑执行：

```text
endlesst-cli cloud login
endlesst-cli device connect
endlesst-cli device status --json
```

只有一台设备时自动选中；多台设备应明确使用 `device connect --device-name "设备名称" --as office`，不可擅自改选其他设备。非交互任务不能等待菜单输入，应先查询 `device list --cloud cloud --json`。账号登录签发独立客户端凭据，无需手动设备秘钥，账号中心可撤销客户端，`cloud logout` 同样立即撤销当前电脑。不能读取或打印凭据文件，不向聊天索要密码；检查配置用脱敏的 `device list --json`。

临时协助或持续调试使用 Terminal 的“让 Agent 连接”入口：用户选择“本次协助”或“长期调试”，复制邀请。收到明确授权的邀请后执行 `endlesst-cli device connect --invite-stdin`，通过标准输入传入邀请，再执行 `endlesst-cli device status --json`。不要把邀请放进命令参数、URL、日志或仓库；不读取、打印客户端凭据文件。邀请只使用一次且 10 分钟内有效。本次协助可重连，由用户手动结束，不设使用时长限制；长期调试由用户明确授权，不能擅自把协助改成永久权限。已有授权直接使用默认设备或保存的名称，Terminal 登录账号不要求 Agent 改换身份。

无需登录即可 P2P 直连，不限设备数、连接数或使用时长。直连不计流量；设备绑定账号后才支持 Cloud 和 TURN 中继，共享账号月度流量额度，已获设备授权的 Agent 无需另外登录。自建 Cloud 的部署者 token 使用 `cloud add --name <名称> --url wss://<地址> --token-prompt`。普通设备命令不接受任意 Terminal 地址，仅现场管理命令 access 使用本机运行时端点。不用 `--url`、`--server` 或 `server add` 绕过云端限制。`device status --json` 的 `transport` 报告 direct、p2p、turn 或 relay。账号 `device connect` 不加 `--token-prompt` / `--token-stdin`；只有游客或使用设备秘钥的私有 Cloud 才输入设备秘钥。已保存 Cloud 的重新登录只加 `--name`，不重复 `--official` / `--url`。网络诊断依据 [端口清单](https://github.com/endless-sky-tech/endless-terminal/blob/master/docs/运维/network-ports.md)，当前实现不依赖 FRP。

- `CLIENT_ACCESS_REVOKED`：账号客户端授权已撤销，需用户重新登录授权。
- `DEVICE_NOT_PAIRED` / `DEVICE_REQUIRED`：先接受用户从“让 Agent 连接”签发的邀请，或使用 `device connect` 选择账号设备；不要擅自改选其他目标。
- `CONNECTION_FAILED`：检查 Cloud、Terminal 在线状态与网络，不擅自改选其他设备。
- `AUTH_FAILED`：账号重新登录；游客或自建 Cloud 核对设备秘钥，可用 `device set-key --name <条目名> --token-prompt` 更新。
- `DEVICE_MISMATCH`：停止操作并核对目标，不绕过身份校验。
- `RELAY_ACCOUNT_REQUIRED`：设备未绑定账号，仅可 P2P 直连；需要中继时在 Terminal“账号”登录并绑定本机，不要求已授权的 Agent 重新登录。
- `RELAY_QUOTA_EXCEEDED`：所属账号本月中继额度用完；读取错误返回的用量、额度和重置时间，可继续 P2P，已有连接继续运行。
- CLI 错误中保留具体错误码、原因、处理办法和失败阶段；用 `--json` 获取结构化诊断，`connection status --json` 查看后台最近错误。不要把未知错误、账号服务故障或授权超时推断成额度耗尽。
- `INVITE_USED` / `INVITE_EXPIRED`：已有保存授权先直接连接；没有可用授权时请用户重新生成邀请。
- `ACCESS_REVOKED` / `ACCESS_EXPIRED`：授权已撤销或协助已结束，停止自动重试，需用户重新邀请。
- `ACCESS_DENIED` / `ACCESS_NOT_FOUND`：设备授权无效，不改用其他身份绕过。
- `DEVICE_OFFLINE` / `ACCESS_UNAVAILABLE`：检查 Terminal 在线状态，保留当前设备授权重试。
- `DEVICE_GUEST_DISABLED` / `GUEST_NOT_REGISTERED`：只影响主设备密钥的游客方式，优先使用用户明确签发的邀请。
- `INCOMPATIBLE_SERVER`：检查 `device status --json` 的协议与方法列表，选择提供所需方法的 Terminal。

调试档案用 `profile list --json` 读取，包含设备参数和常用操作引用；执行前确认目标，读取档案本身不会启动连接或命令。保存使用 `profile save --input <文件>`，载荷为 `{ "target": { "id": "UUID", "name": "名称", ... } }`；禁止加入密码、私钥内容或账号凭据。

## 多代理共用同一服务端

服务端按凭据和客户端 ID 区分会话参与者，允许多个代理同时连接。一个服务端用于一个调试任务；确实需要共用时：

- 串口会话按端口共享：多个客户端可通过 `serial connect` 加入并写入同一端口，观察者经 `session.attach` 只读附加；同一端口的并发写入冲突返回 `RESOURCE_BUSY`，只读观察者写入返回 `FORBIDDEN`。CLI 的读写命令会按需加入已有会话，`serial status --port` 查看会话状态与自身模式，`serial disconnect` 只退出当前客户端，最后一个写入者退出才关闭端口。等待输出用带唯一标记的 `serial wait --pattern`，不要依赖裸 `serial read` 的独占性。
- 串口写入、HID、视频采集和配置写入由服务端动作网关按资源 lease 互斥，冲突返回 `RESOURCE_BUSY`，稍后重试即可。HID 键鼠与视频流是全局单例：并发点击、输入会互相插入，切换视频流会影响其他使用者的观察画面。
- 秘钥轮换会立即断开所有远程客户端，需要各自重新同步。

## CLI 与 Terminal 共享会话

提供共享会话能力的桌面 Terminal 会显示 CLI 创建的串口、SSH、Telnet、宿主机 shell 与视频流。交互会话的参与端都可输入。用下面的命令查找并加入已有会话：

```text
endlesst-cli session list --json
endlesst-cli session attach --session-id <sessionId>
```

`session attach` 用于 SSH、Telnet 与宿主机交互 shell，不支持 `--json`；串口仍使用 `serial connect/watch/write`。宿主机 shell 在 Terminal 所在机器执行。退出仅移除本端，最后参与端退出才关闭实际会话；异常掉线有 60 秒重连窗口。UVC 由“会话”菜单创建，默认不展示视频；CLI 启动视频生产流后会出现在 Terminal 中。不同参与端输入会交错，按任务约定轮流操作。能力缺失时报告 `INCOMPATIBLE_SERVER`，不尝试兼容旧接口。

## Windows 宿主机桌面

用 `device status --json` 确认目标提供桌面方法。先用 `desktop windows --process <进程名>` 定位窗口，再用 `desktop inspect --window-id <编号>` 查控件或 `desktop capture --window-id <编号>` 取图。向 `desktop input` 传入 30 秒内最新窗口图的 `--capture-id`，点击和滚动再传 `--x`、`--y`。后台模式不支持 focus、activate、move、invoke。仅在用户明确允许占用前台时使用 `--delivery foreground`。若 `applied` 为真但回帧失败，先核对状态。参数见[命令说明](references/commands.md)。

## 设备操作

常用命令如下。`PORT` 与 `DEVICE_ID` 为枚举所得值——注意视频的 `DEVICE_ID` 是目标机上的采集设备编号，与本机设备唯一 ID（deviceId）无关；shell 命令及提示符须按实际设备确定。远程操作在每条命令后加 `--device <deviceId>`。

```text
endlesst-cli serial list --json
endlesst-cli serial connect --port PORT --baud-rate 115200 --json
endlesst-cli serial exec --port PORT --command "uname -a" --expect "sh>" --json
endlesst-cli serial read --port PORT --json
endlesst-cli serial wait --port PORT --cursor <read返回的cursor> --pattern "BOOT_READY" --timeout-ms 3000 --json
endlesst-cli media devices --json
endlesst-cli media capture --device-id DEVICE_ID --format png --json
```

- 目标设备一律用 `--device <deviceId>` 指定；设备秘钥读取已配对条目。设置过 `device select --name <条目名>` 后可省略目标参数，但多设备任务始终显式指定 deviceId。
- `device status --detail --json` 查看现有连接，`serial status --port PORT --json` 查看单个会话状态与自身模式（owner/writer/observer）；需要连接时使用实际枚举得到的串口及用户提供的波特率（可选 `--data-bits`、`--stop-bits`、`--parity`）。CLI 退出后连接仍由服务端持有，只关闭本次任务明确要求关闭的会话。
- 普通命令在管道中默认输出单行 JSON。分配了终端时可用 `--json` 明确机器模式。一般用 `serial exec` 完成发送和等待，不要把每次读写都拆成一次模型往返。先从输出确定 Linux、U-Boot 或设备自定义 shell 及提示符；`--expect` 是 JavaScript 正则，`--line-ending` 支持 `none/lf/cr/crlf`。
- `serial read`、`serial wait` 默认 `--source all`，表示收发混合日志；`--source rx` 仅读设备响应。同一会话内收发共用游标，`--source` 只决定读取方向；`serial exec` 后通常用 `--source rx` 续读。cursor 是绑定串口会话的不透明字符串，必须原样传回；返回的 `oldestCursor` 是缓冲区仍可读的最旧位置，落后于它时会得到 `overflow: true`，需要重新对齐。跨端口、重连、超前位置及旧数字游标都会报参数错误。
- `matched: false`、`ok: false`、`hit: false` 或非零退出码需要检查。`matched: true` 只说明提示符匹配，不保证设备命令成功；分析实际输出。`overflow: true` 表示部分历史数据已丢失，不能据此断言中间没有异常。
- 复杂输入用 `--input <JSON文件>`；多步骤流程由代理组合 `read/write/wait/exec`，不再提供 `run-script`。write 默认不追加换行（`--line-ending` 可选 none/lf/cr/crlf）；`serial wait` 省略 cursor 时只匹配之后到达的新数据，回看历史缓冲用 `serial read`。
- 精确文本用 `--data-file <UTF-8文件>`；二进制用 `--encoding hex|base64` 或 `--binary-file <原始文件|->`，`-` 表示 stdin。write 原样发送；exec 的行尾同样作用于二进制，完整协议帧用 `--line-ending none`。只发一个回车用 `serial exec --command "" --line-ending cr`。编码只控制发送，回读仍为文本。
- 设备 shell（linenoise 等行编辑）发送 `ESC[6n` 光标查询并阻塞等待应答；无 GUI 终端在线时在 connect 或 exec 加 `--answer-cursor-query`，服务端自动应答 `ESC[1;1R`（会话级开关）。
- HID 使用服务端保存的键盘、鼠标配置，不自行猜测或覆盖端口。绝对坐标与截图的裁剪、缩放及屏幕尺寸有关；需要时阅读[命令说明](references/commands.md)。发送报文成功不等于目标设备已完成 UI 操作，应按任务需要抓帧验证。
- `media capture --json` 返回客户端可读取的绝对 `filePath`。获取图片后用当前代理的图像读取工具查看该文件，不能仅根据路径或元数据推断画面。图片和超长结果文件默认保存到用户配置目录的 `output/endlesst-terminal/`（Windows `%APPDATA%\endlesst-terminal\`、Linux `~/.config/endlesst-terminal/`），也可用 `--output` 指定新文件。
- 默认输出精简调试字段；任一字段超长时所有字段仍在顶层，附加 `truncated: true` 与保存完整结果的 `artifactPath`，必要时读取该文件。`--full` 用于取回完整结果。
- 写入超时后先查询状态或新日志，不直接重复发送（写入有 ack 游标，可用 `serial read --source all` 核对）。持续观察可以用 `serial watch --duration-ms <毫秒>`，输出为 NDJSON；等待特定条件优先使用 `serial wait`。
- 服务异常或需要核对并发动作时先运行 `endlesst-cli device status --detail --json`；需要复盘最近的 RPC 调用时运行 `endlesst-cli device audit --limit 100 --json`。审计只含方法与输入字段名，不含串口、固件或 token 载荷。

## SSH（Terminal 内置客户端）

Windows 桌面 Terminal 支持已入网 Matter 设备：先由 iPhone“家庭”入网并生成共享配对码，再使用 `matter pair --input -` 添加。`matter list/inspect` 枚举实际端点和功能，`matter read/write/invoke/watch` 访问属性、命令和状态；端点必须从设备结果选择，nodeId 使用字符串。真实共享码不进入参数、聊天或日志。移除设备需要成功撤销设备上的 Terminal Fabric；离线失败保留凭据。完整用法见 [命令说明](references/commands.md)。

SSH 由 Terminal 从其所在网络发起，不依赖本机预装 `ssh`。先扫描主机密钥指纹并向用户核对，再执行命令或打开交互 shell：

```text
endlesst-cli telnet shell --host <设备IP> --port 23
endlesst-cli ssh host-key --host <设备IP> --port 22 --json
endlesst-cli ssh exec --host <设备IP> --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-password-env <环境变量名> --command "uname -a" --json
endlesst-cli ssh shell --host <设备IP> --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-private-key-file <私钥文件>
```

- 指纹必须先 `ssh host-key` 取得并向用户核对，不要跳过校验或接受未经确认的指纹。
- 认证三选一：`--ssh-password-env`（读环境变量）、`--ssh-private-key-file`（私钥内容经 CLI 临时送达 Terminal）或 `--input` JSON；不要把密码或私钥写进命令参数、聊天或日志。
- `ssh shell` 是交互式 TTY（不支持 `--json`），自动化任务用 `ssh exec`。远程设备命令同样加 `--device <deviceId>`。

不确定参数时运行对应子命令的 `--help`（如 `endlesst-cli serial exec --help`，会列出必填项、枚举取值和示例）；只给分组名（如 `endlesst-cli serial`）列出该组子命令；`endlesst-cli help input|output|serial-cursor|env` 查看输入方式、输出与退出码、游标语义等专题。完整命令例子和二进制用法见[命令说明](references/commands.md)。CLI 不可用时报告具体原因；切换到其他入口前说明原因，避免一次任务混用不同游标来源。

## 传输与长任务

优先用 `tcp forward` 访问 Terminal 网络内的 HTTP、SSH、RTSP/TCP 服务；文件使用 `host upload/download` 或内置 SFTP 的 `ssh upload/download`，不要用环境变量搬运 base64 大文件。先核对服务端允许的目录，按需 `--resume`，检查最终 SHA256、transport 和字节统计。

`host exec` / `ssh exec` 支持 `--stdin-file`、`--background` 和独立运行期限。长任务保存 operationId，断连后用 `job status/logs` 查询，再决定是否重试；interrupted 表示结果未知。并发操作先使用 `connection start` 复用连接。完整参数与边界见 references/commands.md。
