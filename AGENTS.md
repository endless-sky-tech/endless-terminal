# Endless Terminal 协作指南

- 先阅读 [README](README.md) 和[文档索引](docs/README.md)。文档和注释使用中文，代码标识符与协议字段使用英文。新增专题文档放在 `docs/` 子目录，并登记索引。
- 涉及产品需求、宿主机操作或外接设备 KVM 时，先读[产品需求文档](docs/prd.md)，区分规划目标、当前实现和真机验收结果。
- CLI 负责编排，Terminal 在获得授权的设备上执行操作，Cloud 负责发现、鉴权、信令和中继。修改设备契约后运行 `npm run protocol:export` 和 `npm run protocol:check`。
- 修改代码时补充相应用例。提交前运行 `npm run build`、`npm test` 和 `npm run test:self-hosted`。测试使用临时配置和本机服务，不连接生产设备或读取真实用户凭据。
- 不提交私钥、令牌、设备邀请、运行时配置、日志、用户数据或部署清单。使用模拟值编写示例。生产操作、变更版本、提交、推送和发布均按维护者明确授权执行。
