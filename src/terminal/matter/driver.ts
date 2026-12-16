import type { CommissioningController } from '@project-chip/matter.js';
import type { PairedNode, Endpoint } from '@project-chip/matter.js/device';
import type { ClusterClientObj } from '@project-chip/matter.js/cluster';
import { DeviceError } from '../../common/device/protocol.js';
import { encodeMatterValue, decodeMatterValue, type MatterDevice, type MatterValue } from '../../common/device/matter.js';
import type { MatterDriver, MatterPath, MatterAttributePath, MatterCommandPath } from '../services/matter-service.js';
import { loadMatterSdk, type MatterSdk } from './sdk.js';
import { createMatterEnvironment } from './environment.js';

export class MatterJsDriver implements MatterDriver {
  /** 测试可注入隔离网络；生产始终使用 Node.js 的本机网络。 */
  constructor(private readonly network?: import('@matter/main').Network) {}
  private sdk!: MatterSdk;
  private controller?: CommissioningController;
  private readonly nodes = new Map<string, PairedNode>();
  private changed: () => void = () => {};
  private readonly unlisten = new Map<string, () => void>();

  async start(directory: string, changed: () => void): Promise<void> {
    this.sdk = await loadMatterSdk(directory);
    this.changed = changed;
    const environment = createMatterEnvironment(this.sdk, directory, this.network);
    this.controller = new this.sdk.controller.CommissioningController({
      environment: { environment, id: 'terminal-controller' },
      adminFabricLabel: 'Endless Terminal', autoConnect: false,
    });
    await this.controller.start();
    await this.restoreKnownNodes();
  }

  private async restoreKnownNodes(): Promise<void> {
    for (const nodeId of this.controller!.getCommissionedNodes()) {
      if (!this.nodes.has(nodeId.toString())) await this.monitor(nodeId.toString());
    }
  }

  private async monitor(nodeId: string): Promise<PairedNode> {
    const existing = this.nodes.get(nodeId);
    if (existing) return existing;
    const node = await this.controller!.getNode(this.sdk.types.NodeId(BigInt(nodeId)));
    this.nodes.set(nodeId, node);
    const changed = () => this.changed();
    node.events.attributeChanged.on(changed);
    node.events.stateChanged.on(changed);
    node.events.structureChanged.on(changed);
    node.events.initialized.on(changed);
    node.events.initializedFromRemote.on(changed);
    this.unlisten.set(nodeId, () => {
      node.events.attributeChanged.off(changed); node.events.stateChanged.off(changed);
      node.events.structureChanged.off(changed); node.events.initialized.off(changed);
      node.events.initializedFromRemote.off(changed);
    });
    if (!node.isConnected) node.connect();
    return node;
  }

  devices(): MatterDevice[] {
    return [...this.nodes].map(([nodeId, node]) => {
      const basic = node.basicInformation;
      const endpoints: MatterDevice['endpoints'] = [];
      const seen = new Set<number>();
      const visit = (endpoint: Endpoint) => {
        const endpointId = Number(endpoint.number);
        if (!Number.isInteger(endpointId) || seen.has(endpointId)) return;
        if (seen.size >= 128) throw new DeviceError('DEVICE_ERROR', 'Matter endpoint limit exceeded');
        seen.add(endpointId);
        endpoints.push({
          endpointId,
          deviceTypes: endpoint.getDeviceTypes().map(type => ({ id: Number(type.code), name: type.name })),
          clusters: endpoint.getAllClusterClients().map(cluster => ({
            id: Number(cluster.id), name: cluster.name,
            attributes: [...new Map(Object.values(cluster.attributes).map(attribute => [Number(attribute.id), attribute])).values()]
              .filter(attribute => cluster.isAttributeSupported(attribute.id)).map(attribute => {
                const value = attribute.getLocal();
                return { id: Number(attribute.id), name: attribute.name, writable: this.isWritable(cluster, attribute),
                  ...(value === undefined ? {} : { value: encodeMatterValue(value) }) };
              }),
            commands: Object.entries(this.definition(cluster)?.commands ?? {})
              .filter(([, command]) => cluster.isCommandSupported(command.id))
              .map(([name, command]) => ({ id: Number(command.id), name })),
          })),
        });
        for (const child of endpoint.getChildEndpoints()) visit(child);
      };
      if (node.initialized) {
        const root = node.getRootEndpoint();
        if (root) visit(root);
      }
      const state = node.connectionState;
      return { nodeId, name: basic?.nodeLabel || basic?.productName || `Matter ${nodeId}`,
        status: node.isConnected ? 'connected' : state === this.sdk.device.NodeStates.Reconnecting ? 'connecting' : 'disconnected',
        ...(basic ? { manufacturer: basic.vendorName, product: basic.productName } : {}), endpoints };
    });
  }

  private definition(cluster: ClusterClientObj) {
    const model = this.sdk.main.Matter.clusters(cluster.id);
    return model ? this.sdk.types.ClusterType(model) as import('@matter/main/types').ClusterType.Concrete : undefined;
  }

  private isWritable(cluster: ClusterClientObj, attribute: ClusterClientObj['attributes'][string]): boolean {
    return !cluster.isUnknown && !!this.sdk.main.Matter.clusters(cluster.id)?.attributes(attribute.id)
      && attribute.attribute.schema.writable;
  }

  async pair(pairingCode: string): Promise<string> {
    let payload: { passcode: number; shortDiscriminator?: number; discriminator?: number };
    try {
      if (pairingCode.startsWith('MT:')) {
        const codes = this.sdk.types.QrPairingCodeCodec.decode(pairingCode);
        if (codes.length !== 1) throw new Error('Single device code required');
        payload = codes[0];
      } else payload = this.sdk.types.ManualPairingCodeCodec.decode(pairingCode);
    } catch { throw new DeviceError('INVALID_ARGUMENT', 'Invalid Matter pairing code'); }
    try {
      const nodeId = await this.controller!.commissionNode({
        passcode: payload.passcode,
        commissioning: {},
        discovery: { identifierData: payload.discriminator === undefined
          ? { shortDiscriminator: payload.shortDiscriminator } : { longDiscriminator: payload.discriminator },
          // 手机已完成入网；限制 IP 发现/PASE 阶段，错误共享码不会重试数分钟。
          timeout: this.sdk.main.Seconds(30),
          discoveryCapabilities: { ble: false } },
      });
      await this.monitor(nodeId.toString());
      this.changed();
      return nodeId.toString();
    } catch {
      // SDK 可能已完成凭据写入但尚未恢复 CASE；保留并列出这些设备供确认。
      await this.restoreKnownNodes().catch(() => {});
      throw new DeviceError('DEVICE_ERROR', 'Matter pairing failed. Reopen pairing mode and check local IPv6 connectivity.');
    }
  }

  private node(nodeId: string): PairedNode {
    const node = this.nodes.get(nodeId);
    if (!node) throw new DeviceError('INVALID_ARGUMENT', 'Matter device not found', 404);
    if (!node.isConnected) throw new DeviceError('UNAVAILABLE', 'Matter device is offline', 503);
    return node;
  }

  private cluster(path: MatterPath): ClusterClientObj {
    const endpoint = this.node(path.nodeId).getDeviceById(path.endpointId);
    const cluster = endpoint?.getClusterClientById(this.sdk.types.ClusterId(path.clusterId));
    if (!cluster) throw new DeviceError('INVALID_ARGUMENT', 'Matter endpoint or cluster not supported');
    return cluster;
  }

  private attribute(path: MatterAttributePath) {
    const cluster = this.cluster(path);
    const attribute = Object.values(cluster.attributes).find(value => Number(value.id) === path.attributeId);
    if (!attribute || !cluster.isAttributeSupported(attribute.id)) throw new DeviceError('INVALID_ARGUMENT', 'Matter attribute not supported');
    return { cluster, attribute };
  }

  async read(path: MatterAttributePath): Promise<MatterValue> {
    const { attribute } = this.attribute(path);
    try { return encodeMatterValue(await attribute.get(true)); }
    catch { throw new DeviceError('DEVICE_ERROR', 'Matter attribute read failed'); }
  }

  async write(path: MatterAttributePath, value: MatterValue): Promise<MatterValue> {
    const { cluster, attribute } = this.attribute(path);
    if (!this.isWritable(cluster, attribute)) throw new DeviceError('INVALID_ARGUMENT', 'Matter attribute is not writable');
    let decoded: unknown;
    try {
      decoded = decodeMatterValue(value);
      this.sdk.types.TlvOfModel(attribute.attribute.schema).validate(decoded);
    } catch { throw new DeviceError('INVALID_ARGUMENT', 'Invalid Matter attribute value'); }
    try {
      await attribute.set(decoded);
      return encodeMatterValue(await attribute.get(true));
    } catch { throw new DeviceError('DEVICE_ERROR', 'Matter attribute write failed'); }
  }

  async invoke(path: MatterCommandPath): Promise<MatterValue> {
    const cluster = this.cluster(path);
    const entry = Object.entries(this.definition(cluster)?.commands ?? {}).find(([, command]) => Number(command.id) === path.commandId);
    if (!entry || !cluster.isCommandSupported(entry[1].id)) throw new DeviceError('INVALID_ARGUMENT', 'Matter command not supported');
    const [, command] = entry;
    const schema = this.sdk.types.TlvOfModel(command.schema);
    // SDK 也用 NoArgumentsSchema 表示无参命令，按 schema 的实际语义判断。
    let voidRequest = false;
    try { schema.validate(undefined); voidRequest = true; } catch { /* 命令需要结构化参数。 */ }
    let decoded: unknown;
    try {
      decoded = voidRequest ? undefined : decodeMatterValue(path.payload ?? {});
      if (voidRequest && Object.keys(path.payload ?? {}).length) throw new Error('Unexpected payload');
      schema.validate(decoded);
    } catch { throw new DeviceError('INVALID_ARGUMENT', 'Invalid Matter command payload'); }
    const options = path.timedRequestTimeoutMs === undefined ? {} : {
      asTimedRequest: true, timedRequestTimeout: this.sdk.main.Millis(path.timedRequestTimeoutMs),
    };
    try {
      const result = await this.node(path.nodeId).getInteractionClient().invoke({
        endpointId: this.sdk.types.EndpointNumber(path.endpointId), clusterId: cluster.id,
        command, request: decoded, ...options,
      });
      // OnOff 的命令 ack 与实际状态分开确认；其他功能沿用 SDK 的属性订阅。
      if (path.clusterId === 6 && (path.commandId === 0 || path.commandId === 1)) {
        const actual = await cluster.attributes.onOff.get(true);
        if (actual !== (path.commandId === 1)) throw new Error('Switch state confirmation failed');
      }
      return encodeMatterValue(result);
    } catch { throw new DeviceError('DEVICE_ERROR', 'Matter command failed'); }
  }

  async remove(nodeId: string): Promise<void> {
    const node = this.node(nodeId);
    try { await node.decommission(); }
    catch { throw new DeviceError('DEVICE_ERROR', 'Matter unpair failed. Device credentials retained for retry.'); }
    if (this.controller!.getCommissionedNodes().some(id => id.toString() === nodeId)) {
      await this.controller!.removeNode(node.nodeId, false);
    }
    this.unlisten.get(nodeId)?.();
    this.unlisten.delete(nodeId);
    this.nodes.delete(nodeId);
    this.changed();
  }

  async close(): Promise<void> {
    for (const off of this.unlisten.values()) off();
    this.unlisten.clear();
    const controller = this.controller;
    this.controller = undefined;
    this.nodes.clear();
    await controller?.close();
  }
}
