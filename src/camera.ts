/**
 * Camera + vision helpers. One place for "grab a frame" and "ask the local
 * multimodal model", shared by the standalone scripts (see.ts, watch.ts) and,
 * later, the Warden `camera_capture` host handler.
 *
 * No Warden service dependency — pure node + ffmpeg/curl + sharp + Ollama HTTP.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import sharp from 'sharp';

const pexecFile = promisify(execFile);

export interface VisionImage {
  /** base64-encoded JPEG bytes (no data: prefix) */
  b64: string;
  width: number;
  height: number;
}

/**
 * Get a single frame as a file on disk. Accepts:
 *  - an RTSP/RTMP stream (ffmpeg, TCP transport)
 *  - an HTTP snapshot / still URL (curl)
 *  - an HTTP MJPEG/other stream (ffmpeg)
 *  - a local file path (used as-is)
 * Returns the path to the frame.
 */
export async function acquireFrame(source: string, savePath: string): Promise<string> {
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(source);

  if (!isUrl) {
    if (!fs.existsSync(source)) {
      throw new Error(`not a URL and not a local file: ${source}`);
    }
    return source;
  }

  const u = source.toLowerCase();
  const isRtsp = u.startsWith('rtsp://') || u.startsWith('rtmp://');
  const looksStill =
    /\.(jpe?g|png|bmp|webp)(\?|$)/.test(u) || /(shot|snapshot|still|photo)/.test(u);

  if (looksStill && !isRtsp) {
    await pexecFile('curl', ['-fsS', '--max-time', '10', source, '-o', savePath], {
      timeout: 15000,
    });
  } else {
    const args = ['-y', '-loglevel', 'error'];
    if (isRtsp) args.push('-rtsp_transport', 'tcp');
    args.push('-i', source, '-frames:v', '1', '-q:v', '3', savePath);
    await pexecFile('ffmpeg', args, { timeout: 25000 });
  }

  if (!fs.existsSync(savePath) || fs.statSync(savePath).size === 0) {
    throw new Error('frame grab produced no data (bad URL, auth, or cam asleep)');
  }
  return savePath;
}

/** Normalise image bytes to a vision-sized JPEG and base64 it (honours EXIF rotation). */
export async function toVisionImageBuffer(buf: Buffer): Promise<VisionImage> {
  const out = await sharp(buf)
    .rotate()
    .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer({ resolveWithObject: true });
  return {
    b64: out.data.toString('base64'),
    width: out.info.width,
    height: out.info.height,
  };
}

/** Normalise a frame file to a vision-sized JPEG and base64 it. */
export async function toVisionImage(file: string): Promise<VisionImage> {
  return toVisionImageBuffer(await fs.promises.readFile(file));
}

export interface AskOptions {
  /** Ask Ollama to return strict JSON (sets `format: "json"`). */
  formatJson?: boolean;
}

export async function askVision(
  host: string,
  model: string,
  prompt: string,
  b64: string,
  opts: AskOptions = {},
): Promise<string> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: 'user', content: prompt, images: [b64] }],
    stream: false,
    think: false,
  };
  if (opts.formatJson) body.format = 'json';

  const res = await fetch(`${host.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const j = (await res.json()) as { message?: { content?: string } };
  return (j.message?.content ?? '').trim();
}

/**
 * Cheap perceptual change metric between two frame files (0..1 mean abs diff on
 * a 32×32 grayscale downscale). Used as the "did anything actually change" gate
 * — physics, not salience. ~0 = identical, ~1 = totally different.
 */
export async function frameDiff(a: string, b: string): Promise<number> {
  const [ra, rb] = await Promise.all([grayscale(a), grayscale(b)]);
  const n = Math.min(ra.length, rb.length);
  if (n === 0) return 1;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(ra[i] - rb[i]);
  return sum / (n * 255);
}

async function grayscale(file: string): Promise<Buffer> {
  return sharp(file)
    .rotate()
    .resize(32, 32, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer();
}
