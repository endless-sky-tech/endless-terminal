# 网络端口

| 连接 | 默认地址或端口 | 使用范围 |
| --- | --- | --- |
| Terminal 桌面与 Web | `127.0.0.1` 随机 TCP 端口 | 供本机界面访问。可通过 `--port` 选择固定端口 |
| 官方 Cloud | `terminal.endless-sky-tech.com` TCP 443 | [账号中心](https://terminal.endless-sky-tech.com/account/)、HTTPS API 和 WebSocket `/cloud`。CLI 的浏览器授权还会使用同一域名的 TCP 8443 |
| 自建 Cloud | `127.0.0.1:38767` | 本机管理页 `/admin`、HTTP API 和 WebSocket `/cloud` |
| 跨主机 Cloud | HTTPS 和 WSS 通常使用 TCP 443 | 在受信任的反向代理上终止 TLS，支持 WebSocket 升级，限制管理路径访问 |
| 直连发现 | 外部 STUN，缺省端口 UDP 3478 | 通过 Cloud 的 `stunAddr`、`stunPort` 配置。P2P 还需要两端可用的动态 UDP |
| TURN 中继 | 取决于 coturn 的监听端口和分配范围 | 需要单独配置 TURN 服务与鉴权库，和 Cloud WebSocket 中继分别验证 |

CLI 访问设备使用配对后的 Cloud 与设备 ID。不要把 Terminal 的本机管理端口直接映射到公网。自建示例只走回环地址和 Cloud 中继，可先在本机完成[自建验证](self-hosting.md)。
