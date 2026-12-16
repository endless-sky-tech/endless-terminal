/** 对编码器输出做有界分帧，不解码或重编码视频。 */
export class AnnexBFrames {
  private buffer = Buffer.alloc(0);
  private frame: Buffer[] = [];
  private size = 0;
  private vcl = false;
  constructor(private readonly emit: (frame: Buffer) => void) {}
  write(bytes: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    if (this.buffer.length > 4 * 1024 * 1024) throw new Error('H264 access unit exceeds 4 MiB');
    for (;;) {
      const first = startCode(this.buffer, 0), next = startCode(this.buffer, first + 3);
      if (first < 0 || next < 0) break;
      this.nal(this.buffer.subarray(first, next));
      this.buffer = this.buffer.subarray(next);
    }
  }
  end(): void { if (this.buffer.length) this.nal(this.buffer); this.flush(); this.buffer = Buffer.alloc(0); }
  private nal(bytes: Buffer): void {
    const prefix = bytes[2] === 1 ? 3 : 4;
    const type = bytes[prefix] & 31;
    if (type === 9 && this.vcl) this.flush();
    this.frame.push(bytes); this.size += bytes.length; this.vcl ||= type === 1 || type === 5;
    if (this.size > 4 * 1024 * 1024) throw new Error('H264 access unit exceeds 4 MiB');
  }
  private flush(): void {
    if (this.vcl) this.emit(Buffer.concat(this.frame));
    this.frame = []; this.size = 0; this.vcl = false;
  }
}
function startCode(bytes: Buffer, start: number): number {
  for (let i = Math.max(0, start); i + 3 < bytes.length; i++)
    if (bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))) return i;
  return -1;
}

export function opusSamples(packet: Buffer): number {
  if (!packet.length || packet.length > 1275) throw new Error('Invalid Opus packet');
  const config = packet[0] >> 3;
  const duration = config >= 16 ? 120 << (config & 3) : config >= 12 ? 480 << (config & 1) : [480, 960, 1920, 2880][config & 3];
  const code = packet[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 63 : 2;
  if (!frames || duration * frames > 5760) throw new Error('Invalid Opus duration');
  return duration * frames;
}

export class OggOpusPackets {
  private buffer = Buffer.alloc(0);
  private packet: Buffer[] = [];
  private size = 0;
  private header = false;
  constructor(private readonly channels: number, private readonly emit: (packet: Buffer, samples: number) => void) {}
  write(bytes: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    if (this.buffer.length > 128 * 1024) throw new Error('Ogg input exceeds buffer limit');
    while (this.buffer.length >= 27) {
      if (this.buffer.toString('ascii', 0, 4) !== 'OggS' || this.buffer[4] !== 0) throw new Error('Invalid Ogg page');
      const count = this.buffer[26], header = 27 + count;
      if (this.buffer.length < header) return;
      let length = header;
      for (let i = 27; i < header; i++) length += this.buffer[i];
      if (this.buffer.length < length) return;
      let offset = header;
      for (let i = 27; i < header; i++) {
        const size = this.buffer[i];
        this.packet.push(this.buffer.subarray(offset, offset + size)); this.size += size; offset += size;
        if (this.size > 65536) throw new Error('Ogg packet exceeds limit');
        if (size === 255) continue;
        const packet = Buffer.concat(this.packet); this.packet = []; this.size = 0;
        if (packet.subarray(0, 8).toString() === 'OpusHead') {
          if (packet.length < 19 || packet[9] !== this.channels || packet[18] !== 0) throw new Error('Unsupported Opus channel mapping');
          this.header = true;
        } else if (packet.subarray(0, 8).toString() !== 'OpusTags') {
          if (!this.header) throw new Error('Missing OpusHead');
          this.emit(packet, opusSamples(packet));
        }
      }
      this.buffer = this.buffer.subarray(length);
    }
  }
  end(): void { if (this.buffer.length || this.size) throw new Error('Truncated Ogg stream'); }
}
