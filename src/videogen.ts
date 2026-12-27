/**
 * Warden-owned local video generation (Wan 2.2 A14B T2V / I2V via sd-cli).
 *
 * Background job like /api/imagegen: POST /api/videogen starts it and returns
 * immediately; callers poll /api/videogen/status, then GET /api/videogen/file/:name.
 * Warden owns the VRAM lifecycle: stop strata, hold the chat lock, render on both
 * V100s, set the result, then reload strata and release the lock.
 */
import fs from 'fs';
import path from 'path';
import http from 'http';
import { spawn } from 'child_process';
import { logger } from './logger.js';
import { clearChatLock, setChatLock } from './chat-lock.js';
import {
    CT_BLOCKED_ERROR,
    isVisualPipelineBusy,
    isVisualsBlocked,
    reloadStrata,
    setVisualPipelineBusy,
    strataResident,
    stopStrata,
} from './visual-pipeline.js';

const HOME = process.env.HOME || '/home/dominic';
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const SD_CLI = process.env.SD_CLI_BIN || path.join(HOME, process.platform === 'darwin' ? 'src/stable-diffusion.cpp/build-metal/bin/sd-cli' : 'src/stable-diffusion.cpp/build-v100/bin/sd-cli');
const WAN_T2V_DIR = process.env.WAN_T2V_DIR || path.join(HOME, 'models/wan2.2');
const WAN_I2V_DIR = process.env.WAN_I2V_DIR || path.join(HOME, 'models/wan2.2-i2v');
const WAN_VAE = process.env.WAN_VAE || path.join(HOME, 'ComfyUI/models/vae/wan_2.1_vae.safetensors');
const WAN_TE = process.env.WAN_TE || path.join(WAN_T2V_DIR, 'umt5-xxl-encoder-Q8_0.gguf');
const CUDA12_LIB = path.join(HOME, 'toolchains/cuda12/opt/cuda/targets/x86_64-linux/lib');
const VIDEOGEN_DIR = process.env.WARDEN_HOME
    ? path.join(process.env.WARDEN_HOME, 'videos')
    : path.join(DATA_DIR, 'videos');
const INPUT_DIR = path.join(DATA_DIR, 'videogen-inputs');

export let videoJob: {
    running: boolean;
    name?: string;
    url?: string;
    error?: string;
    mode?: 'text-to-video' | 'image-to-video';
    prompt?: string;
    width?: number;
    height?: number;
    frames?: number;
    startedAt?: number;
    names?: string[];
    urls?: string[];
} = { running: false };

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

async function readBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function extractImage(body: any): Promise<string | null> {
    let src = '';
    if (typeof body?.image === 'string') src = body.image.trim();
    else if (body?.image && typeof body.image === 'object' && typeof body.image.url === 'string') src = body.image.url.trim();
    else if (typeof body?.image_url === 'string') src = body.image_url.trim();
    else if (typeof body?.image_base64 === 'string') src = body.image_base64.trim();
    else if (typeof body?.input_reference === 'string') src = body.input_reference.trim();
    if (!src) return null;
    let buf: Buffer;
    let ext = 'png';
    if (/^https?:\/\//i.test(src)) {
        const r = await fetch(src, { signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error(`image fetch failed: HTTP ${r.status}`);
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        buf = Buffer.from(await r.arrayBuffer());
        ext = ct.includes('jpeg') || ct.includes('jpg') ? 'jpg' : ct.includes('webp') ? 'webp' : 'png';
    } else {
        let b64 = src;
        const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]*)$/.exec(src);
        if (m) {
            b64 = m[2];
            ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
        } else if (src.startsWith('data:')) {
            b64 = src.slice(src.indexOf(',') + 1);
        }
        b64 = b64.replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/=]+$/.test(b64) || b64.length < 32) {
            throw new Error('image must be base64, a data:image/... URL, or an http(s) URL');
        }
        buf = Buffer.from(b64, 'base64');
        if (!buf.length) throw new Error('image is empty');
        if (!/^(png|jpg|webp|bmp|gif)$/.test(ext)) ext = 'png';
    }
    if (buf.length > 16 * 1024 * 1024) throw new Error('image too large (max 16 MB)');
    fs.mkdirSync(INPUT_DIR, { recursive: true });
    const file = path.join(INPUT_DIR, `in-${Date.now()}.${ext}`);
    fs.writeFileSync(file, buf);
    return file;
}

function runSd(args: string[], timeoutMs: number): Promise<{ code: number | null; log: string }> {
    return new Promise((resolve) => {
        const env = { ...process.env };
        if (process.platform !== 'darwin') env.LD_LIBRARY_PATH = [CUDA12_LIB, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
        const child = spawn(SD_CLI, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        let settled = false;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code, log });
        };
        const onData = (d: Buffer) => { log = (log + d.toString()).slice(-4000); };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* gone */ }
            finish(-2);
        }, timeoutMs);
        child.on('error', (err: any) => {
            log = (log + `\nspawn error: ${err?.message ?? err}`).slice(-4000);
            finish(-1);
        });
        child.on('close', (code) => finish(code));
    });
}

function videoDir(): string {
    fs.mkdirSync(VIDEOGEN_DIR, { recursive: true });
    return VIDEOGEN_DIR;
}

function mimeOf(name: string): string {
    if (/\.webm$/i.test(name)) return 'video/webm';
    if (/\.mp4$/i.test(name)) return 'video/mp4';
    if (/\.mov$/i.test(name)) return 'video/quicktime';
    return 'application/octet-stream';
}

export async function handleVideogenRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (req.method === 'POST' && pathname === '/api/videogen') {
        try {
            if (videoJob.running) return writeJson(res, 200, { ok: false, error: 'A video is already generating.' }), true;
            if (isVisualPipelineBusy()) return writeJson(res, 409, { ok: false, error: 'Visual pipeline busy (text model reloading). Try again shortly.' }), true;
            if (isVisualsBlocked()) return writeJson(res, 409, { ok: false, error: CT_BLOCKED_ERROR }), true;
            const body = await readBody(req, readBodyFn);
            let prompt = String(body?.prompt || '').trim();
            let imagePath: string | null = null;
            try {
                imagePath = await extractImage(body);
            } catch (err: any) {
                return writeJson(res, 400, { ok: false, error: String(err?.message ?? err) }), true;
            }
            const i2v = !!imagePath;
            if (!prompt) {
                if (i2v) prompt = 'subtle natural motion in the scene, cinematic lighting';
                else return writeJson(res, 400, { ok: false, error: 'prompt is required' }), true;
            }

            const sizeStr = String(body?.size || '832x480').toLowerCase();
            let width = 832, height = 480;
            const sm = /^(\d+)\s*x\s*(\d+)$/.exec(sizeStr);
            if (sm) { width = parseInt(sm[1], 10); height = parseInt(sm[2], 10); }
            if (Number.isInteger(Number(body?.width))) width = Number(body.width);
            if (Number.isInteger(Number(body?.height))) height = Number(body.height);
            width = Math.max(256, Math.min(1024, Math.round(width / 16) * 16));
            height = Math.max(256, Math.min(1024, Math.round(height / 16) * 16));
            let frames = Number.isInteger(Number(body?.video_frames ?? body?.frames))
                ? Number(body.video_frames ?? body.frames)
                : Number.isInteger(Number(body?.num_frames)) ? Number(body.num_frames) : 33;
            frames = Math.max(9, Math.min(81, frames));
            if ((frames - 1) % 4 !== 0) frames = Math.max(9, Math.min(81, Math.round((frames - 1) / 4) * 4 + 1));

            const modelDir = i2v ? WAN_I2V_DIR : WAN_T2V_DIR;
            const low = path.join(modelDir, 'LowNoise', i2v ? 'Wan2.2-I2V-A14B-LowNoise-Q8_0.gguf' : 'Wan2.2-T2V-A14B-LowNoise-Q8_0.gguf');
            const high = path.join(modelDir, 'HighNoise', i2v ? 'Wan2.2-I2V-A14B-HighNoise-Q8_0.gguf' : 'Wan2.2-T2V-A14B-HighNoise-Q8_0.gguf');
            const missing = [SD_CLI, low, high, WAN_VAE, WAN_TE].find((p) => !fs.existsSync(p));
            if (missing) {
                if (imagePath) { try { fs.unlinkSync(imagePath); } catch { /* ignore */ } }
                return writeJson(res, 503, { ok: false, error: `video model not installed: ${missing}` }), true;
            }

            const dir = videoDir();
            const name = `video-${Date.now()}.webm`;
            const outPath = path.join(dir, name);
            const mode = i2v ? 'image-to-video' : 'text-to-video';
            const startedAt = Date.now();
            videoJob = { running: true, name, mode, prompt, width, height, frames, startedAt };
            setVisualPipelineBusy(true);
            setChatLock('videogen', 'Generating video');

            void (async () => {
                try {
                    if (strataResident()) await stopStrata();
                    const args = [
                        '-M', 'vid_gen',
                        '--diffusion-model', low,
                        '--high-noise-diffusion-model', high,
                        '--vae', WAN_VAE,
                        '--t5xxl', WAN_TE,
                        '-p', prompt,
                        '--cfg-scale', '3.5', '--sampling-method', 'euler', '--steps', '10',
                        '--high-noise-steps', '8',
                        '-W', String(width), '-H', String(height),
                        '--video-frames', String(frames), '--flow-shift', '3.0',
                        '--backend', 'diffusion=cuda0&cuda1,te=cuda0&cuda1', '--split-mode', 'layer',
                        '--offload-to-cpu',
                        '-o', outPath,
                    ];
                    if (imagePath) args.push('-i', imagePath);
                    const { code, log } = await runSd(args, 45 * 60_000);
                    if (code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
                        const tail = log.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(-300);
                        throw new Error(`video generation failed (exit ${code})${tail ? `: ${tail}` : ''}`);
                    }
                    const url = `/api/videogen/file/${encodeURIComponent(name)}`;
                    videoJob = { running: false, name, url, mode, prompt, width, height, frames, startedAt, names: [name], urls: [url] };
                    logger.info({ name, mode, width, height, frames }, 'video generated');
                } catch (err: any) {
                    videoJob = { running: false, error: String(err?.message ?? err), mode, prompt, startedAt };
                    logger.warn({ err }, 'videogen failed');
                } finally {
                    try { if (imagePath) fs.unlinkSync(imagePath); } catch { /* ignore */ }
                    // Keep the chat lock and busy flag until strata is back.
                    void reloadStrata().finally(() => {
                        clearChatLock('videogen');
                        setVisualPipelineBusy(false);
                    });
                }
            })();

            return writeJson(res, 200, { ok: true, running: true, name }), true;
        } catch (err: any) {
            clearChatLock('videogen');
            setVisualPipelineBusy(false);
            videoJob = { running: false, error: String(err?.message ?? err) };
            return writeJson(res, 500, { ok: false, error: String(err?.message ?? err) }), true;
        }
    }

    if (req.method === 'GET' && pathname === '/api/videogen/status') {
        writeJson(res, 200, { ok: true, ...videoJob });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/videogen/history') {
        try {
            const dir = videoDir();
            const files = fs.readdirSync(dir)
                .filter((f) => /\.(webm|mp4|mov)$/i.test(f))
                .map((f) => {
                    const st = fs.statSync(path.join(dir, f));
                    return { name: f, url: `/api/videogen/file/${encodeURIComponent(f)}`, mtime: st.mtimeMs, size: st.size };
                })
                .sort((a, b) => b.mtime - a.mtime);
            writeJson(res, 200, { ok: true, files });
        } catch (err: any) {
            writeJson(res, 500, { ok: false, error: String(err?.message ?? err) });
        }
        return true;
    }

    if (pathname.startsWith('/api/videogen/file/')) {
        const name = decodeURIComponent(pathname.slice('/api/videogen/file/'.length));
        if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
            writeJson(res, 400, { error: 'invalid file name' });
            return true;
        }
        const full = path.join(videoDir(), name);
        if (!fs.existsSync(full)) {
            writeJson(res, 404, { error: 'not found' });
            return true;
        }
        if (req.method === 'DELETE') {
            try { fs.unlinkSync(full); writeJson(res, 200, { ok: true }); } catch (err: any) { writeJson(res, 500, { error: String(err?.message ?? err) }); }
            return true;
        }
        if (req.method === 'GET') {
            const st = fs.statSync(full);
            res.writeHead(200, {
                'Content-Type': mimeOf(name),
                'Content-Length': st.size,
            });
            fs.createReadStream(full).pipe(res);
            return true;
        }
    }

    return false;
}
