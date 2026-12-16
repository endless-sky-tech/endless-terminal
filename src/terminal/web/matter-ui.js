import { DeviceRpcClient } from './device-rpc.js';
import { createMatterController } from './matter-controller.js';

createMatterController({ rpc: new DeviceRpcClient() });
