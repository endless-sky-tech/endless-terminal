// 契约编辑入口是 Zod/TypeScript，必须在 Node 中执行；输出数据，文件生成由 Python 负责。
import { z } from 'zod';
import { deviceMethods } from '../../src/common/device/methods.js';
import { rpcRequestSchema, rpcNotificationSchema, deviceErrorCodes, DEVICE_PROTOCOL, DEVICE_PROTOCOL_NAME } from '../../src/common/device/protocol.js';
import { CLOUD_PROTOCOL_VERSION } from '../../src/common/cloud/protocol.js';
const schema = (value: z.ZodType) => z.toJSONSchema(value, { target: 'draft-7', unrepresentable: 'throw' });
console.log(JSON.stringify({
  protocol: DEVICE_PROTOCOL_NAME, wireProtocol: DEVICE_PROTOCOL, cloudVersion: CLOUD_PROTOCOL_VERSION,
  errors: deviceErrorCodes, request: schema(rpcRequestSchema), notification: schema(rpcNotificationSchema),
  methods: Object.fromEntries(deviceMethods.filter(spec => !spec.runtime).map(spec => [spec.name, { params: schema(spec.params), result: schema(spec.result) }])),
  semanticRules: { sshAuthExactlyOne: ['password', 'privateKey', 'privateKeyPath', 'agent'], maxSafeInteger: Number.MAX_SAFE_INTEGER },
}));
