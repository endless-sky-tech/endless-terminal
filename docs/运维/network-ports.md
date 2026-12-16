# 网络端口

| 连接 | 默认地址或端口 | 使用范围 |
| --- | --- | --- |
| Terminal 桌面与 Web | `127.0.0.1` 随机 TCP 端口 | 供本机界面访问。可通过 `--port` 选择固定端口 |
| [可选直连服务](terminal-server.md) | 用户服务默认回环 TCP 9443，可指定私网 IPv4 | HTTPS 配对与 WSS 设备 RPC。管理端单独监听回环。CLI 只读快照网页也只在操作电脑回环随机端口提供 |
| 官方 Cloud | `terminal.endless-sky-tech.com` TCP 443 | [账号中心](https://terminal.endless-sky-tech.com/account/)、HTTPS API 和 WebSocket `/cloud`。CLI 的浏览器授权还会使用同一域名的 TCP 8443 |
| 自建 Cloud | `127.0.0.1:38767` | 本机管理页 `/admin`、HTTP API 和 WebSocket `/cloud` |
| 跨主机 Cloud | HTTPS 和 WSS 通常使用 TCP 443 | 在受信任的反向代理上终止 TLS，支持 WebSocket 升级，限制管理路径访问 |
| 直连发现 | 外部 STUN，缺省端口 UDP 3478 | 通过 Cloud 的 `stunAddr`、`stunPort` 配置。P2P 还需要两端可用的动态 UDP |
| TURN 中继 | 取决于 coturn 的监听端口和分配范围 | 需要单独配置 TURN 服务与鉴权库，和 Cloud WebSocket 中继分别验证 |

默认模式下 CLI 使用已配对的 Cloud 与设备 ID。私网直连条目使用邀请中的证书和地址。不要把 Terminal 的本机管理端口直接映射到公网。自建示例只走回环地址和 Cloud 中继，可先在本机完成[自建验证](self-hosting.md)。
