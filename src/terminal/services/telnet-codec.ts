/** Telnet 的分片状态机；协商字节不进入终端输出，子协商有固定上限。 */
export class TelnetCodec {
  private state: 'data' | 'iac' | 'option' | 'sub' | 'sub-iac' = 'data';
  private verb = 0;
  private sub: number[] = [];
  private afterCr = false;
  private expandedCr = false;
  private readonly local = new Map<number, boolean>();
  private readonly remote = new Map<number, boolean>();

  constructor(private rows: number, private cols: number, private readonly send: (data: Buffer) => void) {}

  get remoteEcho(): boolean { return this.remote.get(1) === true; }

  receive(data: Uint8Array): Buffer {
    const output: number[] = [];
    const emit = (value: number) => {
      if (!this.remote.get(0) && this.afterCr && value === 0) { this.afterCr = false; return; }
      this.afterCr = value === 13; output.push(value);
    };
    for (const value of data) {
      switch (this.state) {
        case 'data': if (value === 255) this.state = 'iac'; else emit(value); break;
        case 'iac':
          if (value === 255) { emit(value); this.state = 'data'; }
          else if ([251, 252, 253, 254].includes(value)) { this.verb = value; this.state = 'option'; }
          else if (value === 250) { this.sub = []; this.state = 'sub'; }
          else this.state = 'data';
          break;
        case 'option': this.negotiate(this.verb, value); this.state = 'data'; break;
        case 'sub': if (value === 255) this.state = 'sub-iac'; else this.sub.push(value); break;
        case 'sub-iac':
          if (value === 240) { this.subnegotiation(); this.state = 'data'; }
          else { if (value === 255) this.sub.push(255); this.state = 'sub'; }
          break;
      }
      if (this.sub.length > 4096) throw new Error('Telnet subnegotiation exceeds limit');
    }
    return Buffer.from(output);
  }

  encode(data: Uint8Array, maxBytes = Number.POSITIVE_INFINITY): Buffer {
    const output: number[] = [];
    let expandedCr = this.expandedCr;
    for (let index = 0; index < data.length; index++) {
      const value = data[index]!;
      if (!this.local.get(0) && expandedCr && (value === 10 || value === 0)) { expandedCr = false; continue; }
      expandedCr = false;
      output.push(value);
      if (value === 255) output.push(255);
      // 终端的 Enter 为 CR；NVT 模式按一行结束发送，二进制模式保留原始字节。
      if (!this.local.get(0) && value === 13 && data[index + 1] !== 10 && data[index + 1] !== 0) { output.push(10); expandedCr = index === data.length - 1; }
      if (output.length > maxBytes) throw new Error('Telnet input queue is full');
    }
    this.expandedCr = expandedCr;
    return Buffer.from(output);
  }

  resize(rows: number, cols: number): void { this.rows = rows; this.cols = cols; if (this.local.get(31)) this.window(); }

  private negotiate(verb: number, option: number): void {
    const local = verb === 253 || verb === 254, enabled = verb === 251 || verb === 253;
    const states = local ? this.local : this.remote;
    const accepted = enabled && (local ? [0, 3, 24, 31] : [0, 1, 3]).includes(option);
    const previous = states.get(option);
    states.set(option, accepted);
    if (enabled ? previous !== accepted : previous === true) this.send(Buffer.from([255, local ? (accepted ? 251 : 252) : (accepted ? 253 : 254), option]));
    if (local && option === 31 && accepted && previous !== true) this.window();
  }

  private subnegotiation(): void {
    if (this.sub.length === 2 && this.sub[0] === 24 && this.sub[1] === 1 && this.local.get(24)) this.sendSub(24, Buffer.concat([Buffer.from([0]), Buffer.from('xterm-256color')]));
    this.sub = [];
  }
  private window(): void {
    const size = Buffer.alloc(4); size.writeUInt16BE(this.cols, 0); size.writeUInt16BE(this.rows, 2); this.sendSub(31, size);
  }
  private sendSub(option: number, data: Uint8Array): void {
    const bytes = [255, 250, option];
    for (const value of data) { bytes.push(value); if (value === 255) bytes.push(value); }
    bytes.push(255, 240); this.send(Buffer.from(bytes));
  }
}
