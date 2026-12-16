import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { TargetProfile } from '../common/targets.js';
import { CliError, type DeviceClient } from './client.js';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const serial = z.object({
  sessionId: z.uuid(), nextCursor: z.string().max(64), oldestCursor: z.string().max(64),
  gap: z.enum(['overflow', 'session-changed', 'cursor-reset']).optional(), data: z.string(), at: z.iso.datetime(),
}).strict();
const frame = z.object({ at: z.iso.datetime(), mime: z.enum(['image/jpeg', 'image/png']), data: z.base64() }).strict();
const runSchema = z.object({
  format: z.literal('endlesst.run/1'), id: z.uuid(), at: z.iso.datetime(), targetId: z.uuid(),
  board: z.string().min(1).max(128), firmware: z.string().min(1).max(128), binding: digest,
  previous: z.uuid().optional(), serial: serial.optional(), frame: frame.optional(),
  missing: z.array(z.enum(['serial', 'video'])),
}).strict();
export type BenchRun = z.infer<typeof runSchema>;
const mismatch = () => new CliError('DEVICE_MISMATCH', '板卡、现场设备或采集源不一致，请核对档案。', 3);
const now = () => new Date().toISOString();

export async function readRun(path: string) {
  if ((await stat(path)).size > 64 * 1024 * 1024) throw new CliError('INVALID_INPUT', '采集文件过大。', 2);
  return runSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

async function profile(client: DeviceClient, id: string) {
  const { targets } = await client.call<{ targets: TargetProfile[] }>('config.targets.list');
  const target = targets.find(item => item.id === id);
  if (!target?.boardId || !target.firmware) throw new CliError('INVALID_ARGUMENT', '请先在调试档案中填写板卡标识和实际固件版本。', 2);
  const device = (await client.capabilities()).deviceId;
  if (!device) throw mismatch();
  const binding = hash(JSON.stringify([device, id, target.boardId, target.serial, target.video?.deviceId]));
  return { target, binding, firmware: target.firmware, board: target.boardId };
}

async function receive(client: DeviceClient, port: string, previous?: BenchRun) {
  const sessionId = await client.resolveSession(port, 'observer');
  const prior = previous?.serial;
  const changed = previous && prior?.sessionId !== sessionId;
  const read = (cursor?: string) => client.call<{ data: string; nextCursor: string; oldestCursor: string; overflow: boolean }>(
    'serial.read', { sessionId, source: 'rx', cursor });
  let gap: z.infer<typeof serial>['gap'] = changed ? 'session-changed' : undefined;
  let result;
  try { result = await read(changed ? undefined : prior?.nextCursor); }
  catch (error) {
    if (!prior || !(error instanceof CliError) || error.code !== 'INVALID_CURSOR') throw error;
    gap = 'cursor-reset';
    result = await read();
  }
  const { nextCursor, oldestCursor, data, overflow } = result;
  return { at: now(), sessionId, nextCursor, oldestCursor, data, gap: gap ?? (overflow ? 'overflow' as const : undefined) };
}

async function snapshot(client: DeviceClient, deviceId: string) {
  const { capture } = await client.call<{ capture: { deviceId: string; dataBase64: string; mimeType: string } }>(
    'video.capture', { deviceId, format: 'jpg' }, 30000);
  if (capture.deviceId !== deviceId || !capture.dataBase64) throw mismatch();
  return frame.parse({ at: now(), mime: capture.mimeType, data: capture.dataBase64 });
}

/** 只读取已经打开的会话，不打开串口、不重放写入，也不把整个档案写入采集文件。 */
export async function collectRun(client: DeviceClient, id: string, previous?: BenchRun): Promise<BenchRun> {
  const { target, binding, board, firmware } = await profile(client, id);
  if (previous && binding !== previous.binding) throw mismatch();
  const run: BenchRun = { format: 'endlesst.run/1', id: randomUUID(), at: now(), targetId: target.id,
    board, firmware, binding, previous: previous?.id, missing: [] };
  const [rx, picture] = await Promise.allSettled([
    target.serial && receive(client, target.serial.port, previous),
    target.video && snapshot(client, target.video.deviceId),
  ]);
  for (const part of [rx, picture]) {
    if (part.status === 'rejected' && (!(part.reason instanceof CliError) ||
        !['SESSION_NOT_FOUND', 'SESSION_DISCONNECTED', 'UNAVAILABLE', 'RESOURCE_BUSY', 'REQUEST_TIMEOUT', 'VIDEO_CAPTURE_FAILED', 'DEVICE_ERROR', 'DEVICE_NOT_FOUND'].includes(part.reason.code)))
      throw part.reason;
  }
  if (rx.status === 'fulfilled' && rx.value) run.serial = rx.value;
  if (picture.status === 'fulfilled' && picture.value) run.frame = picture.value;
  if (!run.serial) run.missing.push('serial');
  if (!run.frame) run.missing.push('video');
  const end = await profile(client, id);
  if (end.binding !== binding || end.firmware !== firmware) throw mismatch();
  return runSchema.parse(run);
}

// 可分享摘要只输出白名单字段，避免原始屏幕、日志、档案名、凭据和任意用户文本外泄。
export function summary(run: BenchRun, pattern?: string) {
  const rx = run.serial;
  return { id: run.id, at: run.at, previous: run.previous, firmwareDigest: hash(run.firmware), missing: run.missing,
    serial: rx && { at: rx.at, bytes: Buffer.byteLength(rx.data), gap: rx.gap,
      match: pattern && rx.data ? rx.data.includes(pattern) : undefined, sha256: hash(rx.data) },
    video: run.frame && { at: run.frame.at, sha256: hash(Buffer.from(run.frame.data, 'base64')) } };
}

export function compareRuns(before: BenchRun, after: BenchRun, pattern?: string) {
  if (before.binding !== after.binding || before.board !== after.board || before.targetId !== after.targetId) throw mismatch();
  const first = summary(before, pattern), second = summary(after, pattern);
  return { before: first, after: second, firmwareChanged: before.firmware !== after.firmware,
    serial: !first.serial?.bytes || !second.serial?.bytes || first.serial.gap || second.serial.gap ? 'insufficient-evidence'
      : !pattern ? 'review-required' : second.serial.match ? 'present' : first.serial.match ? 'no-longer-observed' : 'baseline-not-observed',
    video: first.video && second.video ? 'review-required' : 'insufficient-evidence' };
}

export async function saveRun(dir: string, run: BenchRun) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'run-' + run.id + '.json');
  await writeFile(file, JSON.stringify(runSchema.parse(run)) + '\n', { mode: 0o600, flag: 'wx' });
  return { file, ...summary(run) };
}

/** 仅处理用户指定目录下格式和文件名都匹配的采集文件，默认先预览。 */
export async function pruneRuns(dir: string, days: number, maxMiB: number, apply: boolean) {
  if (![days, maxMiB].every(n => Number.isSafeInteger(n) && n > 0)) throw new CliError('INVALID_ARGUMENT', '需要正整数留存天数和容量。', 2);
  const entries = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (!item.isFile() || !/^run-[0-9a-f-]{36}\.json$/.test(item.name)) continue;
    const path = join(dir, item.name);
    const run = await readRun(path).catch(() => undefined);
    if (!run || item.name !== 'run-' + run.id + '.json') continue;
    const { mtimeMs, size } = await stat(path);
    entries.push({ path, mtimeMs, size });
  }
  let bytes = 0;
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    bytes += entry.size;
    if (Date.now() - entry.mtimeMs > days * 86400000 || bytes > maxMiB * 1024 * 1024) {
      files.push(entry.path);
      if (apply) await unlink(entry.path);
    }
  }
  return { applied: apply, files };
}
