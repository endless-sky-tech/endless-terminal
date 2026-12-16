# 自建 Terminal Cloud

在同一台机器上验证注册、审批和中继时，只需要 Node.js、npm、Python 和本仓库。进入项目根目录，按[中文首页](../../README.zh-CN.md#源码构建)运行 `npm ci` 和 `npm run build`。快速验收可直接用 `npm run test:self-hosted`。下面的手动方式会保留本机配置。

## 启动 Cloud

在第一个终端运行以下命令。首次使用选择空目录并限制其他用户访问。配置目录包含认证信息，请勿提交或公开分享。

```sh
node packages/cloud/dist/cloud/index.js --host 127.0.0.1 --port 38767 --config-dir .local/cloud
```

打开 <http://127.0.0.1:38767/admin>。用户名为 `admin`，初始密码保存在本机 `.local/cloud/initial-admin-password`。首次登录时设置至少 12 个字符的新密码。成功改密后，该文件会自动清除。

## 接入设备

在第二个终端使用独立的空配置目录启动 Web 版 Terminal。显式指定的 `--agent-url` 会写入这个目录，首次注册直接连接本机 Cloud。

```sh
# Linux 与 macOS
ENDLESS_TERMINAL_CONFIG_DIR="$PWD/.local/terminal" npm start -- --port 3000 --agent-url ws://127.0.0.1:38767
```

```powershell
# Windows PowerShell
$env:ENDLESS_TERMINAL_CONFIG_DIR = "$PWD\.local\terminal"
npm start -- --port 3000 --agent-url ws://127.0.0.1:38767
```

打开 <http://127.0.0.1:3000/>，在「设置 → 高级连接设置」查看设备 ID 和配对码。在 Cloud 管理页的「入网审批」核对申请并批准，确认 Terminal 已注册。

使用桌面应用时，可以在第一次运行 `npm run app:dev` 前设置 `ENDLESS_TERMINAL_AUTO_REGISTER=0`，随后在「设置 → 高级连接设置 → 云平台注册」勾选启用，选择「自定义云平台」，填写 `ws://127.0.0.1:38767`。新设备注册凭据留空，保存后审批。桌面应用与 Web 服务使用不同的设备身份。

## CLI 配对

在第三个终端运行以下命令。第一个提示输入 `.local/cloud/config.json` 中的 `token`，仅供受信任的自建 Cloud 管理者使用。第二条命令中的 `DEVICE_ID` 替换为「高级连接设置 → 服务端鉴权」中的设备 ID，在隐藏输入提示中提供该页的设备访问密钥。两者不要放入命令行参数或日志。

```sh
node dist/cli/index.js cloud add --name local --url ws://127.0.0.1:38767 --token-prompt
node dist/cli/index.js device connect --cloud local --device DEVICE_ID --transport relay --token-prompt
node dist/cli/index.js device status --json
```

核对结果中的 `deviceId` 和 `transport`。本例使用令牌模式和 Cloud 中继，预期通道为 `relay`。关闭服务用 Ctrl+C。下次启动同一配置目录时，设备身份和 CLI 的配对关系会保留。

## 跨主机与维护

对外接入前配置 HTTPS/WSS 反向代理，限制管理路径访问并核对[网络端口](network-ports.md)。公网地址只写服务根地址，例如 `wss://cloud.example.com`。点对点连接、TURN 中继和账号登录需要相应的网络或服务配置。

[阿里云 ECS 更新脚本](../../scripts/deploy_cloud_ecs.py) 面向已有的会员服务部署。它依赖目标机的 systemd 单元、`current` 指向的版本目录、配置、SQLite 数据库和 Node.js 运行时。默认布局位于 `/opt/endlesst-cloud`。首次搭建请先按上面的命令验证服务。维护脚本的外部验收还会检查账号页、Casdoor 和两个 STUN 端口。

下面的预演在 Git 工作树中构建 Cloud 并将计划写入 `output/deployment/`，不会访问 ECS。示例参数均为占位值。

```sh
python scripts/deploy_cloud_ecs.py --dry-run --region REGION --instance INSTANCE_ID --node-runtime /usr/bin/node --public-origin https://cloud.example.com
```

实际部署前核对目标、服务目录、备份与回滚条件，并在维护机配置阿里云 CLI 身份。凭据由部署环境保管，不能写入仓库。部署脚本不会修改安全组。检查更新和回滚选项可运行 `python scripts/deploy_cloud_ecs.py --help`。
