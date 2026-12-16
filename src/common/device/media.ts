import { z } from 'zod';

/** 媒体源只由本机管理员配置；远程调用使用源 ID，不提交文件路径或命令。 */
const path = z.string().min(1).max(4096);
export const mediaVideoSchema = z.object({
  kind: z.enum(['v4l2', 'h264-file']), path,
  width: z.number().int().min(16).max(4096), height: z.number().int().min(16).max(4096),
  fps: z.number().int().min(1).max(60), bitrate: z.number().int().min(64000).max(20000000),
}).strict();
export const mediaAudioSchema = z.object({
  kind: z.enum(['alsa', 'opus-file']), path,
  channels: z.number().int().min(1).max(2), bitrate: z.number().int().min(6000).max(128000),
}).strict();
export const mediaSourceSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), name: z.string().min(1).max(128),
  video: mediaVideoSchema.optional(), audio: mediaAudioSchema.optional(),
}).strict();
export const mediaIceServerSchema = z.object({
  urls: z.array(z.string().regex(/^(?:stun|turn):(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::[0-9]{1,5})?(?:\?transport=udp)?$/).max(512)).min(1).max(4),
  username: z.string().max(256).optional(), credential: z.string().max(1024).optional(),
}).strict();
export const mediaConfigSchema = z.object({
  sources: z.array(mediaSourceSchema).max(16), iceServers: z.array(mediaIceServerSchema).max(8),
  portRangeBegin: z.number().int().min(1024).max(65535), portRangeEnd: z.number().int().min(1024).max(65535),
}).strict();
export const DEFAULT_MEDIA_CONFIG = { sources: [], iceServers: [], portRangeBegin: 1024, portRangeEnd: 65535 } satisfies MediaConfig;
export const mediaSourceInfoSchema = z.object({ id: z.string(), name: z.string(), video: z.boolean(), audio: z.boolean() }).strict();
export const mediaSessionSchema = z.object({
  sessionId: z.string().uuid(), sourceId: z.string(), tracks: z.array(z.enum(['video', 'audio'])),
  state: z.enum(['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed']),
  framesSent: z.number().int().nonnegative(), error: z.string().max(1024).optional(),
}).strict();
export type MediaConfig = z.infer<typeof mediaConfigSchema>;
export type MediaSource = z.infer<typeof mediaSourceSchema>;
export type MediaVideo = z.infer<typeof mediaVideoSchema>;
export type MediaAudio = z.infer<typeof mediaAudioSchema>;
export type MediaSession = z.infer<typeof mediaSessionSchema>;

export function validateMediaConfig(config: MediaConfig): void {
  if (config.portRangeBegin > config.portRangeEnd) throw new Error('Invalid media UDP port range');
  const ids = new Set<string>();
  for (const source of config.sources) {
    if (ids.has(source.id) || (!source.video && !source.audio)) throw new Error('Media sources require unique IDs and at least one track');
    ids.add(source.id);
    if (source.video && source.video.width * source.video.height > 8 * 1024 * 1024) throw new Error('Video pixel budget exceeded');
  }
  for (const server of config.iceServers) for (const url of server.urls) {
    const port = /:(\d+)(?:\?|$)/.exec(url)?.[1];
    if (url.startsWith('turns:') || url.includes('transport=tcp')) throw new Error('Media TURN requires UDP with the current ICE backend');
    if (port && (Number(port) < 1 || Number(port) > 65535)) throw new Error('Invalid ICE server port');
    if (url.startsWith('turn') && (!server.username || !server.credential)) throw new Error('TURN requires username and credential');
  }
}

export function h264ProfileLevelId(video: MediaVideo): string {
  const blocks = Math.ceil(video.width / 16) * Math.ceil(video.height / 16);
  const limits = [[31, 3600, 108000, 14000000], [40, 8192, 245760, 20000000], [42, 8704, 522240, 20000000],
    [50, 22080, 589824, 20000000], [51, 36864, 983040, 20000000], [52, 36864, 2073600, 20000000]];
  const level = limits.find(([, frame, second, bitrate]) => blocks <= frame && blocks * video.fps <= second && video.bitrate <= bitrate)?.[0];
  if (!level) throw new Error('Video exceeds supported H264 levels');
  return `42e0${level.toString(16)}`;
}
