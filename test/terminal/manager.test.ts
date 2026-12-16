import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SerialManager } from '../../src/terminal/serial/manager.js';

function createMockSerialPort() {
  const ctor = function MockSerialPort(this: any, opts: { autoOpen: boolean }) {
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); };
    this.write = (_data: Buffer, cb: (err?: Error | null) => void) => cb(null);
    this.on = (_event: string, _handler: (...args: unknown[]) => void) => {};
  } as any;
  ctor.list = () => Promise.resolve([
    { path: 'COM3', manufacturer: 'FTDI' },
    { path: 'COM4', manufacturer: 'Silabs' },
  ]);
  return ctor;
}

vi.mock('serialport', () => ({
  SerialPort: createMockSerialPort(),
}));

describe('SerialManager', () => {
  let manager: SerialManager;

  beforeEach(() => {
    manager = new SerialManager();
  });

  it('lists available ports', async () => {
    const ports = await manager.listPorts();
    expect(ports).toHaveLength(2);
    expect(ports[0].path).toBe('COM3');
  });

  it('connect opens a session', async () => {
    const session = await manager.connect({ port: 'COM3', baudRate: 115200 });
    expect(session.config.port).toBe('COM3');
    expect(session.config.baudRate).toBe(115200);
  });

  it('getSession returns existing session', async () => {
    const s1 = await manager.connect({ port: 'COM3', baudRate: 115200 });
    const s2 = manager.getSession('COM3');
    expect(s2).toBe(s1);
  });

  it('getSession returns undefined for unknown port', () => {
    expect(manager.getSession('COM99')).toBeUndefined();
  });

  it('listSessions returns active sessions', async () => {
    await manager.connect({ port: 'COM3', baudRate: 115200 });
    const sessions = manager.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].config.port).toBe('COM3');
  });

  it('disconnect removes session', async () => {
    await manager.connect({ port: 'COM3', baudRate: 115200 });
    await manager.disconnect('COM3');
    expect(manager.getSession('COM3')).toBeUndefined();
    expect(manager.listSessions()).toHaveLength(0);
  });
});
