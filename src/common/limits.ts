// CLI 在上传前按服务端相同的 JSON 请求体上限校验，避免超限上传被重置后误报连接失败。
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/** 单个二进制设备帧的载荷上限（视频帧和串口分片共用）。 */
export const MAX_DEVICE_FRAME_BYTES = 8 * 1024 * 1024;

/** stream.open 的初始 credit 和 stream.credit 的累计上限。 */
export const DEFAULT_STREAM_CREDITS = 100;
export const MAX_STREAM_CREDITS = 10_000;

/** credit 耗尽时 stream 的待发队列上限；超出后丢弃并回报 droppedBytes。 */
export const MAX_STREAM_QUEUE_BYTES = 4 * 1024 * 1024;

/** 串口日志只保留近期内容；同时限制字节和对象数，避免碎片数据占用大量内存。 */
export const MAX_SERIAL_HISTORY_BYTES = 64 * 1024;
export const MAX_SERIAL_HISTORY_EVENTS = 1024;
export const MAX_SERIAL_STREAM_QUEUE_BYTES = 64 * 1024;
export const MAX_SERIAL_STREAM_QUEUE_FRAMES = 256;
export const MAX_SERIAL_FRAME_BYTES = 16 * 1024;
