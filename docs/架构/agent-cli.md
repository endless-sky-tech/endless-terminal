# Agent 命令行约定

## 从目标任务找到命令

命令路径按操作对象和动作命名。查供电状态用 `power status`，读串口用 `serial read`，查询后台任务用 `job status`。只有需要区分子对象时才增加一层，例如 `hid mouse click`。安装 Skill、生成补全和更新程序分别使用 `skill install`、`completion bash` 和 `update`。

Agent 可从已安装的 CLI 获取其实际支持的命令。以下查询在本机完成，不需要配对设备。

```sh
endlesst-cli schema
endlesst-cli schema power
endlesst-cli schema power status
```

根目录和分组返回 `commands` 数组，每项包含完整路径 `command` 和用途 `summary`。具体操作返回 `options`、`output`、`examples` 和 `notes`。支持结构化参数的命令还返回标准 JSON Schema 字段 `inputSchema`。其中的 `properties`、`required` 和 `enum` 对应 CLI 接受的字段。布尔选项支持显式关闭时，`options[].negativeFlag` 给出对应拼写。

## 选择 Terminal 并传入参数

`device list` 列出已配对的 Terminal。只有收到用户提供的邀请时才用 `device connect --invite-stdin` 接受邀请。通过 `device status --device <配对名称>` 核对实际连接的设备、传输方式及它提供的方法。本机 CLI 可以描述的操作，仍取决于所选 Terminal 的实现和本机权限。

例如，已配对的现场 Terminal 名为 `bench`，要读取它所在网络中一台插座的状态，可运行以下命令。将示例地址替换为实际插座地址。

```sh
printf '%s\n' '{"host":"192.168.1.50"}' | endlesst-cli power status --device bench --input -
```

使用 `--input -` 时，stdin 提供一个 UTF-8 JSON 对象。也可通过 `--input <文件>` 传入同一对象。参数字段使用 camelCase，命令行选项使用 kebab-case，显式选项覆盖同名字段。设备名称或 ID 放在 `--device` 中。并发操作多个 Terminal 时逐次指定设备，避免依赖共享默认值。使用本机凭据、安装器等管理命令时，按对应 `options` 提供参数。

## 读取输出并决定下一步

| `output` | stdout 约定 |
| --- | --- |
| `json` | 一个结果对象或数组。通过管道调用时为单行，在交互终端用 `--json` 可显式选择机器模式。 |
| `ndjson` | 每行一个 JSON 对象。例如 `serial watch` 持续发出串口事件，`tcp forward` 报告监听地址和结束时的流量。 |
| `terminal` | 交互式会话的字节流。单次非交互宿主机或 SSH 命令使用对应的 `exec`。 |
| `text` | 帮助、补全脚本或播放器的文本提示。 |

`host exec` 和 `ssh exec` 的 `--raw` 会将远端 stdout、stderr 原样送到本地对应的流，此变化记录在 `outputOverrides`。图片和超长结果通过 `filePath` 或 `artifactPath` 返回本机文件路径。

读取 stdout 后检查进程退出码。0 表示成功，1 表示业务失败或操作未满足预期，2 表示命令或参数问题，3 表示连接、鉴权或协议问题。机器模式的调用错误返回 `{"ok":false,"error":{"code":"…","message":"…"}}`，`error.data` 按错误类型提供字段路径、候选命令或服务端详情。已经执行的操作也可能以退出码 1 返回实际结果，例如串口等待得到 `matched:false`。

文件传输进度和机器模式的更新事件写入 stderr。自动化应分别读取两个流。提交后台执行后保存 `operationId`，连接中断时先用 `job status` 或 `job logs` 查询该任务，再决定是否重试。
