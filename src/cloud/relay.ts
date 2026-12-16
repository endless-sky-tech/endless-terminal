/** 中继限速只延迟透明字节流；不解析 RPC，也不因月度额度中断已有通道。 */
export class RelayScheduler {
  private readonly queues = new Map<number, Array<{ data: Buffer; offset: number; deliver: (part: Buffer) => void }>>();
  private readonly sizes = new Map<number, number>();
  private queuedBytes = 0;
  private tokens: number;
  private updatedAt = performance.now();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly bytesPerSecond: number | null,
    private readonly overflow: (channelId: number) => void,
  ) { this.tokens = bytesPerSecond === null ? 0 : bytesPerSecond / 10; }

  push(channelId: number, data: Buffer, deliver: (part: Buffer) => void): void {
    if (this.closed || !data.length) return;
    if (this.bytesPerSecond === null) { deliver(data); return; }
    if ((this.sizes.get(channelId) ?? 0) + data.length > 16 * 1024 * 1024 || this.queuedBytes + data.length > 64 * 1024 * 1024) {
      this.drop(channelId); this.overflow(channelId); return;
    }
    const queue = this.queues.get(channelId) ?? [];
    queue.push({ data, offset: 0, deliver }); this.queues.set(channelId, queue);
    this.sizes.set(channelId, (this.sizes.get(channelId) ?? 0) + data.length);
    this.queuedBytes += data.length;
    this.drain();
  }

  private drain(): void {
    if (this.closed || this.bytesPerSecond === null) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const now = performance.now();
    this.tokens = Math.min(this.bytesPerSecond / 10, this.tokens + (now - this.updatedAt) * this.bytesPerSecond / 1000);
    this.updatedAt = now;
    while (this.queues.size && this.tokens >= 1) {
      const [channelId, queue] = this.queues.entries().next().value!;
      const frame = queue[0];
      const size = Math.min(16 * 1024, Math.floor(this.tokens), frame.data.length - frame.offset);
      const part = frame.data.subarray(frame.offset, frame.offset + size);
      frame.offset += size; this.tokens -= size; this.queuedBytes -= size;
      this.sizes.set(channelId, (this.sizes.get(channelId) ?? size) - size);
      this.queues.delete(channelId);
      if (frame.offset === frame.data.length) queue.shift();
      if (queue.length) this.queues.set(channelId, queue); else this.sizes.delete(channelId);
      frame.deliver(part);
    }
    if (this.queues.size) this.timer = setTimeout(() => { this.timer = undefined; this.drain(); }, 10);
  }

  drop(channelId: number): void {
    this.queuedBytes -= this.sizes.get(channelId) ?? 0;
    this.sizes.delete(channelId); this.queues.delete(channelId);
    if (!this.queues.size && this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined; this.queues.clear(); this.sizes.clear(); this.queuedBytes = 0;
  }
}
