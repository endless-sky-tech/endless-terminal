import { t } from './i18n.js';
const WIRE_PROTOCOL = 'endlesst.device.v1';
const CLIENT_PROTOCOL_PREFIX = 'endlesst.client.';
const JSON_RPC = '2.0';

function newClientId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function browserClientId() {
  try {
    const saved = sessionStorage.getItem('endlesst.clientId');
    if (saved && /^[0-9a-f]{32}$/.test(saved)) return saved;
    const id = newClientId();
    sessionStorage.setItem('endlesst.clientId', id);
    return id;
  } catch { return newClientId(); }
}

export class DeviceRpcClient {
  constructor({ onEvent, onBinary, onOverflow, onClosed, onAck, onClose, onSessionsChanged, url } = {}) {
    this.url = url;
    this.onEvent = onEvent;
    this.onBinary = onBinary;
    this.onOverflow = onOverflow;
    this.onClosed = onClosed;
    this.onAck = onAck;
    this.onClose = onClose;
    this.onSessionsChanged = onSessionsChanged;
    this.socket = null;
    this.pending = new Map();
    this.nextId = 1;
    this.clientId = browserClientId();
    this.connecting = null;
  }

  async connect() {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(this.url ?? `${protocol}//${location.host}/ws`, [WIRE_PROTOCOL, `${CLIENT_PROTOCOL_PREFIX}${this.clientId}`]);
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => { this.socket = socket; this.connecting = null; resolve(); };
      socket.onmessage = event => this.handleMessage(event);
      socket.onerror = () => { if (this.connecting) { this.connecting = null; reject(new Error(t('RPC connection failed'))); } };
      socket.onclose = () => {
        if (this.socket === socket) this.socket = null;
        for (const pending of this.pending.values()) pending.reject(new Error(t('RPC connection closed')));
        this.pending.clear();
        this.onClose?.();
      };
    });
    return this.connecting;
  }

  async call(method, params = {}, { deadlineMs } = {}) {
    await this.connect();
    const id = String(this.nextId++);
    const payload = JSON.stringify({ jsonrpc: JSON_RPC, id, method, params, ...(deadlineMs === undefined ? {} : { deadlineMs }) });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(payload);
    });
  }

  notify(method, params = {}) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ jsonrpc: JSON_RPC, method, params }));
  }

  sendFrame(frame) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error(t('RPC connection is closed'));
    this.socket.send(encodeDeviceFrame(frame));
  }

  close() {
    this.socket?.close();
    this.socket = null;
  }

  handleMessage(event) {
    if (typeof event.data !== 'string') {
      this.onBinary?.(event.data);
      return;
    }
    let value;
    try { value = JSON.parse(event.data); } catch { return; }
    if (value?.method === 'session.changed') this.onSessionsChanged?.(value.params);
    if (value?.method === 'stream.event') this.onEvent?.(value.params);
    if (value?.method === 'stream.overflow') this.onOverflow?.(value.params);
    if (value?.method === 'stream.closed') this.onClosed?.(value.params);
    if (value?.method === 'stream.ack') this.onAck?.(value.params);
    if (value?.id === undefined || value?.id === null) return;
    const pending = this.pending.get(String(value.id));
    if (!pending) return;
    this.pending.delete(String(value.id));
    if (value.error) {
      const error = new Error(t(value.error.data?.capability ? 'Capability disabled' : value.error.message || 'RPC request failed'));
      error.code = value.error.code;
      error.data = value.error.data;
      pending.reject(error);
    } else pending.resolve(value.result);
  }
}

export function decodeDeviceFrame(data) {
  const view = new DataView(data);
  if (view.byteLength < 50 || view.getUint8(0) !== 0x45 || view.getUint8(1) !== 0x54 || view.getUint8(2) !== 0x44 || view.getUint8(3) !== 0x31) throw new Error('Invalid device frame');
  const directions = ['rx', 'tx', 'video'];
  const direction = directions[view.getUint8(5)];
  if (!direction) throw new Error('Invalid device frame direction');
  const sequence = Number(view.getBigUint64(38));
  const length = view.getUint32(46);
  if (length + 50 !== view.byteLength) throw new Error('Invalid device frame length');
  return { direction, sequence, payload: new Uint8Array(data, 50, length), payloadId: uuidFromBytes(view, 22), streamId: uuidFromBytes(view, 6) };
}

export function encodeDeviceFrame({ streamId, payloadId, sequence, direction, payload }) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const frame = new ArrayBuffer(50 + bytes.byteLength);
  const view = new DataView(frame);
  [0x45, 0x54, 0x44, 0x31].forEach((value, index) => view.setUint8(index, value));
  view.setUint8(4, 1);
  const directionCode = { rx: 0, tx: 1, video: 2 }[direction];
  if (directionCode === undefined) throw new Error('Invalid device frame direction');
  view.setUint8(5, directionCode);
  writeUuid(view, 6, streamId);
  writeUuid(view, 22, payloadId);
  view.setBigUint64(38, BigInt(sequence));
  view.setUint32(46, bytes.byteLength);
  new Uint8Array(frame, 50).set(bytes);
  return frame;
}

function writeUuid(view, offset, uuid) {
  const hex = uuid.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('Invalid UUID');
  for (let index = 0; index < 16; index++) view.setUint8(offset + index, parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

function uuidFromBytes(view, offset) {
  const bytes = [];
  for (let i = 0; i < 16; i++) bytes.push(view.getUint8(offset + i).toString(16).padStart(2, '0'));
  const hex = bytes.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
