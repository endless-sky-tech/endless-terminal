# 开发文档

[中文首页](../README.zh-CN.md) · [English](../README.md)

| 主题 | 内容 |
| --- | --- |
| [产品需求文档](prd.md) | Agent 操作远端宿主机与外接 KVM 设备的目标体验、权限边界和真机验收 |
| [远程操作与 KVM 实施计划](架构/远程操作与KVM实施计划.md) | Agent 通过 CLI 操作 Windows 宿主机和外接设备的开发顺序与验收 |
| [功能待办与逐项核对](todo.md) | 按功能查看现状、缺口、验收条件及模拟与真机验证进度 |
| [Agent 命令行](架构/agent-cli.md) | 命令查询、结构化输入、输出流和退出码 |
| [CLI 参考](../skills/endlesst-cli/references/commands.md) | 会话、串口、键鼠、SSH、文件和设备控制 |
| [Terminal Server 与共享工作站](运维/terminal-server.md) | 离线直连、限时授权、常驻采集、控制权和复测对比 |
| [Windows 控件与 KVM 图像识别](架构/Windows与KVM控件和图像识别.md) | 后台操作、Cua Driver 与 MaaFramework 配置、快照和批处理规则 |
| [Windows 与 KVM 局域网验证](测试/Windows与KVM局域网验证.md) | Windows 真机、HDMI 取帧、模拟板卡和私网时延的验证结果 |
| [调试回归验证](测试/回归验证.md) | Orca 每日验证、界面截图、协作、性能、持续采集和只读异常通知 |
| [自建 Terminal Cloud](运维/self-hosting.md) | 本地运行、账户初始化、设备审批、CLI 配对和部署工具 |
| [网络端口](运维/network-ports.md) | 本机入口、公网代理、P2P 与中继的网络要求 |
| [设备协议](../protocol/device.json) | 设备方法与 JSON Schema |
