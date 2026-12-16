import type { SerialConfig, SerialPortInfo } from './types.js';
import type { SerialSession } from './session.js';

export class SerialManager {
  private sessions = new Map<string, SerialSession>();

  async listPorts(): Promise<SerialPortInfo[]> {
    const { SerialPort } = await import('serialport');
    const ports = await SerialPort.list();
    return ports.map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer ?? undefined,
      pnpId: p.pnpId ?? undefined,
      serialNumber: p.serialNumber ?? undefined,
      vendorId: p.vendorId ?? undefined,
      productId: p.productId ?? undefined,
    }));
  }

  async connect(config: SerialConfig): Promise<SerialSession> {
    const existing = this.sessions.get(config.port);
    if (existing && existing.status === 'connected') {
      // 行为开关随每次 open 更新，串口参数一致性由 broker 的 sameSerialConfig 保证。
      existing.answerCursorQuery = config.answerCursorQuery === true;
      return existing;
    }
    if (existing) {
      await existing.close().catch(() => {});
      this.sessions.delete(config.port);
    }
    const { SerialSession } = await import('./session.js');
    const session = new SerialSession(config);
    await session.open();
    this.sessions.set(config.port, session);
    return session;
  }

  async reconnect(port: string): Promise<SerialSession> {
    const session = this.sessions.get(port);
    if (!session) throw new Error(`No serial session for ${port}`);
    return this.connect(session.config);
  }

  getSession(port: string): SerialSession | undefined {
    return this.sessions.get(port);
  }

  listSessions(): SerialSession[] {
    return Array.from(this.sessions.values());
  }

  async disconnect(port: string): Promise<void> {
    const session = this.sessions.get(port);
    if (session) {
      await session.close();
      this.sessions.delete(port);
    }
  }
}
