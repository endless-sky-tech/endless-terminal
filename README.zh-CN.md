# Endless Terminal

[English](README.md) · **简体中文**

**用 Codex 在本地或远程调试真实硬件。** 即使开发板在 SSH 服务启动前就卡住，Codex 也能通过 Endless Terminal 读取串口启动日志、查看采集卡画面，结合源码定位故障。你可以在工位上调试手边的板卡，也可以远程复测实验室里的同一台设备。

[官网](https://www.endless-sky-tech.com/) · [Terminal 账号中心](https://terminal.endless-sky-tech.com/account/) · [快速连接](#快速连接) · [源码构建](#源码构建) · [自建 Cloud](docs/运维/self-hosting.md) · [CLI 参考](skills/endlesst-cli/references/commands.md) · [MIT](LICENSE)

## 用 Codex 调试开发板

在连接硬件的电脑上运行 Terminal，在运行 Codex 的电脑上安装 `endlesst-cli`，并让 Codex 读取 [endlesst-cli Skill](skills/endlesst-cli/SKILL.md)。按[快速连接](#快速连接)完成配对，只开放本次调试需要的能力。

| 场景 | 如何连接 | Codex 可以做什么 |
| --- | --- | --- |
| 本地调试 | Terminal、CLI 和 Codex 运行在同一台电脑上，板卡通过串口和视频采集卡接入 | 把启动日志中的错误与当前工作区的驱动和配置改动逐项核对 |
| 远程调试 | 板卡留在实验室，现场人员通过「让 Agent 连接」授权远程开发电脑 | 通过同一套 CLI 读取现场日志和画面，复测时无需现场人员反复复制日志或转发截图 |

例如，升级固件后屏幕黑了。串口日志可以帮助判断系统启动到了哪一步，采集画面可以验证显示输出是否恢复。把下面的任务交给能访问固件源码的 Codex。

> 先确认已配对的目标板和可用串口。只读检查最近一次启动日志，截取一帧视频，找出第一条与显示初始化有关的错误。对照最近的代码改动，给出可验证的原因和最小修复建议。证据不足时列出缺少的信息。不要刷写固件或重启设备。

你把修复版本部署到同一块板卡后，可以让 Codex 重复采集，对比两次日志和画面，分别报告错误是否消失、画面是否恢复。远程协助结束后，在「已授权客户端」撤销访问。

## 项目组件

| 组件 | 用途 |
| --- | --- |
| [Terminal](src/terminal/) | Electron 桌面应用与 Web 服务，共享串口、SSH、Telnet、本机 Shell 和视频会话 |
| [endlesst-cli](src/cli/) | 供开发者、自动化脚本和 [Agent Skill](skills/endlesst-cli/SKILL.md) 调用，支持命令查询、结构化输入和 JSON 输出 |
| [Terminal Cloud](src/cloud/) | 设备注册、授权、连接协商与中继，可自行部署 |
| [设备协议](protocol/device.json) | WebSocket 上的设备 RPC，方法、参数和返回值由 [TypeScript 契约](src/common/device/) 定义 |

## 离线与共享实验室

[源码构建](#源码构建)后可在 Linux 现场电脑运行 [Terminal Server](docs/运维/terminal-server.md)。通过附带证书的邀请，在回环、局域网或 VPN 内配对，无需运行 Cloud。管理界面保留在回环地址。用 `python scripts/terminal_service.py preview` 预览用户服务。

在「让 Agent 连接」中选择观察或调试、档案和时长。用 `bench capture` 采集接收日志和画面，`bench compare` 对照报错，`bench view` 在操作电脑的浏览器中查看前后画面。限权调试者写串口或控制供电前，先执行 `bench claim`。用 `node dist/cli/index.js schema bench` 查看选项。两端都使用 0.2.15。Linux 常驻服务从源码构建。

## 快速连接

从 [AtomGit](https://atomgit.com/endless-sky-tech/endlesst-releases/releases/v0.2.15) 或 [GitHub](https://github.com/endless-sky-tech/endlesst-releases/releases/tag/v0.2.15) 下载 **0.2.15 开发版**，也可[从源码运行](#源码构建)。Windows x64 推荐 [Setup 安装版](https://github.com/endless-sky-tech/endlesst-releases/releases/download/v0.2.15/Endless.Terminal-Setup-0.2.15-x64.exe)，支持应用内更新。[Portable 便携版](https://github.com/endless-sky-tech/endlesst-releases/releases/download/v0.2.15/Endless.Terminal-Portable-0.2.15-x64.exe) 需手动升级。独立 CLI 支持 Windows x64 和 Linux glibc x64。本版不含 ARM 原生包。

已有独立 CLI 用户可执行 `endlesst-cli update --to 0.2.15`。如果无法访问 AtomGit，可在 Linux 上临时指定 GitHub 下载。

```sh
ENDLESST_RELEASE_BASE=https://github.com/endless-sky-tech/endlesst-releases/releases endlesst-cli update --to 0.2.15
```

使用 Windows 后台控件操作或 USB KVM 时，请同时升级 CLI 和 Terminal。参阅[操作示例](skills/endlesst-cli/references/commands.md)和[实测范围](docs/测试/Windows与KVM局域网验证.md)。

1. 在现场 Windows 电脑启动 Terminal。首次启动默认连接官方 Cloud，可在「设置 → 高级连接设置」关闭云注册或切换到自建服务。
2. 在「设置 → 能力权限」关闭用不到的能力。宿主机命令默认开启，持有相应权限的客户端可以使用 Terminal 进程能访问的文件、网络和硬件。
3. 点击「让 Agent 连接」，选择本次协助或长期调试。只将一次性邀请交给可信的操作者。邀请在 10 分钟内有效，已授权的协助会持续到手动结束或撤销。
4. 在操作电脑运行下列第一条命令，通过标准输入传入邀请并结束输入。再查询设备状态，核对设备 ID 和实际传输方式。

```sh
endlesst-cli device connect --invite-stdin
endlesst-cli device status --json
```

官方 Cloud 的游客模式支持 P2P 直连，中继需要设备绑定账号。默认配对流程在同机时也通过 Cloud 发现设备。本地使用 Terminal 的串口和 Shell 无需登录。

### 使用官方账号

源码版和自行打包的桌面端首次启动默认连接 `wss://terminal.endless-sky-tech.com`。需要中继或账号设备列表时，先[注册账号](https://terminal.endless-sky-tech.com/account/?register=1)，再在 Terminal 的「设置 → 平台 → 账号」登录并绑定当前设备。操作电脑执行以下命令，按提示在浏览器中授权 CLI。

```sh
endlesst-cli cloud login
endlesst-cli device connect
endlesst-cli device status --json
```

## 源码构建

建议使用 Node.js 24、npm 和 Python 3.12 或更高版本，确保 `python` 命令可用。安装依赖时需要联网获取 npm 包和 FFmpeg，部分平台需要本机编译工具。

```sh
npm ci
npm run build
npm run test:self-hosted
```

看到 `relay RPC passed` 即已验证一条完整连接。测试在本机临时目录启动独立 Cloud 和 Terminal，完成管理员改密、设备审批、CLI 配对和中继查询，结束时自动清理。无需外部账号或硬件。

**仅在本地使用**时，在首次启动前设置环境变量 `ENDLESS_TERMINAL_AUTO_REGISTER=0`。已有配置由「高级连接设置」管理。自建用户可直接按[自建指南](docs/运维/self-hosting.md)启动，不经过官方 Cloud。

```sh
# 打开桌面应用
npx --no-install install-electron
npm run app:dev
```

也可以运行 `npm start -- --port 3000`，用本机浏览器打开 <http://127.0.0.1:3000/>。源码桌面端、源码 Web 服务和独立发行版分别保存设备配置。

命令行示例中的 `endlesst-cli` 可以替换成 `node dist/cli/index.js`。例如，先查看有哪些设备操作，再查询串口读操作的参数。

```sh
node dist/cli/index.js schema
node dist/cli/index.js schema serial read
```

## 开发与测试

- `npm run protocol:check` 检查协议，修改契约后运行 `npm run protocol:export`。
- 构建后运行 `npm run test:regression` 验证界面、多人协作与性能，`npm run test:soak` 持续检查采集和重连。首次需安装 Chromium，见[回归验证指南](docs/测试/回归验证.md)。
- `npm test` 运行单元和集成测试。Linux 上可通过 `ENDLESST_TEST_TURNSERVER` 指定 coturn 的 `turnserver` 路径，启用真实 TURN 用例。
- `npm run build:cli:executable` 构建 Linux glibc x64 或 Windows x64 的独立 CLI。桌面目录包使用 `npm run app:pack`。Windows 上用 `npm run app:windows` 生成安装版和便携版，二者沿用桌面发行版配置。独立 CLI 也沿用原发行目录。
- Windows 窗口控制和 DirectShow 采集需在对应系统上验证。Linux 桌面版处于预览阶段。嵌入式 C++ 实现、交叉编译 SDK 和系统镜像不在此仓库中。

提交反馈时请附系统版本、复现步骤和预期结果，删除密钥、邀请、设备标识和截图中的敏感信息。安全问题请通过[私下报告渠道](SECURITY.md)反馈。更多内容见[文档索引](docs/README.md)。

## 许可

本项目自有代码采用 [MIT 许可证](LICENSE)。依赖和运行时保留各自的许可，具体版本见 [package-lock.json](package-lock.json)。分发自行打包的程序前请核对实际包含的 Electron、FFmpeg 和原生模块及其许可文件。
