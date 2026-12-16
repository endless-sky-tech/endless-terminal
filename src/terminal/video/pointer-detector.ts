import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

export interface PointerDetection {
  x: number;
  y: number;
  bbox: { x: number; y: number; width: number; height: number };
  pixels: number;
}

interface Component {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  count: number;
  sumX: number;
  sumY: number;
}

export async function detectMousePointerInImage(input: {
  filePath: string;
  width: number;
  height: number;
  expected?: { x: number; y: number };
}): Promise<PointerDetection> {
  const raw = await decodeRgb24(input.filePath);
  const expectedBytes = input.width * input.height * 3;
  if (raw.length !== expectedBytes) {
    throw new Error(`decoded image size mismatch: expected ${expectedBytes} bytes, got ${raw.length}`);
  }

  const mask = new Uint8Array(input.width * input.height);
  for (let i = 0, pixel = 0; i < raw.length; i += 3, pixel++) {
    const r = raw[i];
    const g = raw[i + 1];
    const b = raw[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (r > 210 && g > 210 && b > 210 && max - min < 35) {
      mask[pixel] = 1;
    }
  }

  const seen = new Uint8Array(mask.length);
  const candidates: Component[] = [];
  const stack: number[] = [];

  for (let index = 0; index < mask.length; index++) {
    if (!mask[index] || seen[index]) continue;
    const component = floodFill(mask, seen, stack, index, input.width, input.height);
    const width = component.maxX - component.minX + 1;
    const height = component.maxY - component.minY + 1;
    if (width < 8 || width > 30 || height < 8 || height > 30) continue;
    if (component.count < 50 || component.count > 220) continue;
    candidates.push(component);
  }

  if (candidates.length === 0) {
    throw new Error('mouse pointer was not detected in the captured frame');
  }

  const selected = candidates.sort((a, b) => scoreComponent(a, input.expected) - scoreComponent(b, input.expected))[0];
  return {
    x: selected.minX,
    y: selected.minY,
    bbox: {
      x: selected.minX,
      y: selected.minY,
      width: selected.maxX - selected.minX + 1,
      height: selected.maxY - selected.minY + 1,
    },
    pixels: selected.count,
  };
}

function floodFill(
  mask: Uint8Array,
  seen: Uint8Array,
  stack: number[],
  start: number,
  width: number,
  height: number,
): Component {
  stack.length = 0;
  stack.push(start);
  seen[start] = 1;

  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  let count = 0;
  let sumX = 0;
  let sumY = 0;

  while (stack.length > 0) {
    const index = stack.pop()!;
    const x = index % width;
    const y = Math.floor(index / width);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    count++;
    sumX += x;
    sumY += y;

    for (let ny = y - 1; ny <= y + 1; ny++) {
      if (ny < 0 || ny >= height) continue;
      for (let nx = x - 1; nx <= x + 1; nx++) {
        if (nx < 0 || nx >= width) continue;
        const next = ny * width + nx;
        if (!mask[next] || seen[next]) continue;
        seen[next] = 1;
        stack.push(next);
      }
    }
  }

  return { minX, minY, maxX, maxY, count, sumX, sumY };
}

function scoreComponent(component: Component, expected?: { x: number; y: number }): number {
  if (!expected) return -component.count;
  return Math.hypot(component.minX - expected.x, component.minY - expected.y);
}

function decodeRgb24(filePath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveFfmpegPath(), [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      filePath,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ], { windowsHide: true });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Unable to decode image for pointer detection: ${stderr.trim() || `ffmpeg exited with code ${code}`}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

function resolveFfmpegPath(): string {
  if (process.env.ENDLESS_TERMINAL_FFMPEG_PATH) return process.env.ENDLESS_TERMINAL_FFMPEG_PATH;
  try {
    const require = createRequire(import.meta.url);
    const bundledPath = require('ffmpeg-static');
    if (typeof bundledPath === 'string' && bundledPath) {
      const unpackedPath = bundledPath.replace('app.asar', 'app.asar.unpacked');
      return existsSync(unpackedPath) ? unpackedPath : bundledPath;
    }
  } catch {
    // Fall back to PATH.
  }
  return 'ffmpeg';
}
