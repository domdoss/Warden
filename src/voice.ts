/**
 * /api/voice — the mic feed for the VOICE page's hologram + the wake companion.
 *
 * Capturing audio is opt-in: the page posts /api/voice/listen {on:true} and the
 * bridge starts one `parec` stream, emitting a 0..1 peak every 100 ms. It stops
 * again when the page turns it off or stops asking, so the mic is never hot
 * just because plasmashell is running.
 *
 * The always-on wake-word ("warden") + STT/TTS loop lives in the separate
 * `warden-voice.service` companion (default 127.0.0.1:8772). This module
 * proxies its state and arms/disarms it alongside the mic toggle.
 *
 *   GET  /api/voice/level   → { listening, level, speaking, armed, wakeState, … }
 *   POST /api/voice/listen  { on }      (arms/disarms the wake companion too)
 *   GET  /api/voice/wake    → companion state { available, armed, state, … }
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const STATE_FILE = path.join(DATA_DIR, 'voice-state.json');
const COMPANION_URL = (process.env.WARDEN_VOICE_URL || 'http://127.0.0.1:8772').replace(/\/+$/, '');

interface WakeState {
    available: boolean;
    armed: boolean;
    state: string;
    transcript: string;
    reply: string;
    error: string;
}
let wakeCache: WakeState = {
    available: false,
    armed: false,
    state: 'unavailable',
    transcript: '',
    reply: '',
    error: '',
};
let wakeCacheAt = 0;

async function getWakeState(force = false): Promise<WakeState> {
    if (!force && Date.now() - wakeCacheAt < 400) return wakeCache;
    wakeCacheAt = Date.now();
    try {
        const r = await fetch(`${COMPANION_URL}/state`, { signal: AbortSignal.timeout(700) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d: any = await r.json();
        wakeCache = {
            available: true,
            armed: !!d.armed,
            state: String(d.state || 'idle'),
            transcript: String(d.last_transcript || ''),
            reply: String(d.last_reply || ''),
            error: d.error ? String(d.error) : '',
        };
    } catch {
        wakeCache = { ...wakeCache, available: false };
    }
    return wakeCache;
}

async function setCompanionArmed(on: boolean): Promise<boolean> {
    try {
        const r = await fetch(`${COMPANION_URL}/arm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ on }),
            signal: AbortSignal.timeout(1000),
        });
        return r.ok;
    } catch {
        return false;
    }
}

let proc: ReturnType<typeof spawn> | null = null;
let level = 0;
let speakingUntil = 0;
let lastPoll = 0;
let nextCaptureRetryAt = 0;
let stopTimer: NodeJS.Timeout | null = null;

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

function readState(): { listening: boolean } {
    try {
        return { listening: !!JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')).listening };
    } catch {
        return { listening: false };
    }
}

function writeState(s: { listening: boolean }): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function startCapture(): string | null {
    if (proc) return null;
    // Failed capture (parec exits immediately, e.g. no audio source): back off
    // instead of respawning on every 250ms level poll — a churning parec made
    // the desktop mic indicator flicker and the panel re-layout with it.
    if (Date.now() < nextCaptureRetryAt) return null;
    try {
        // 8 kHz mono s16le: enough to measure speech, almost no CPU.
        proc = spawn('parec', ['--raw', '--format=s16le', '--rate=8000', '--channels=1'], {
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch (err: any) {
        return String(err?.message ?? err);
    }
    let carry: Buffer = Buffer.alloc(0);
    proc.stdout?.on('data', (buf: Buffer) => {
        const data = carry.length ? Buffer.concat([carry, buf]) : buf;
        const frame = 1600; // 100 ms of s16le @ 8 kHz
        const frames = Math.floor(data.length / frame);
        for (let i = 0; i < frames; i++) {
            const slice = data.subarray(i * frame, (i + 1) * frame);
            let sum = 0;
            for (let j = 0; j < slice.length; j += 2) {
                const v = slice.readInt16LE(j) / 32768;
                sum += v * v;
            }
            const rms = Math.sqrt(sum / (slice.length / 2));
            level = Math.min(1, rms * 6);
            if (level > 0.06) speakingUntil = Date.now() + 400;
        }
        carry = data.subarray(frames * frame);
    });
    proc.on('exit', () => { proc = null; level = 0; nextCaptureRetryAt = Date.now() + 5000; });
    return null;
}

function stopCapture(): void {
    if (proc) {
        proc.kill('SIGTERM');
        proc = null;
    }
    level = 0;
}

export async function handleVoiceRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
): Promise<boolean> {
    if (!pathname.startsWith('/api/voice')) return false;

    if (req.method === 'GET' && pathname === '/api/voice/level') {
        lastPoll = Date.now();
        if (stopTimer) clearTimeout(stopTimer);
        stopTimer = setTimeout(() => stopCapture(), 15000);
        const wake = await getWakeState();
        const armed = wake.available ? wake.armed : readState().listening;
        const err = armed ? startCapture() : null;
        writeJson(res, 200, {
            listening: !!proc,
            level: Number(level.toFixed(3)),
            speaking: Date.now() < speakingUntil,
            armed,
            wakeState: wake.state,
            wakeAvailable: wake.available,
            transcript: wake.transcript,
            ...(err ? { error: err } : {}),
        });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/voice/listen') {
        const body = await readBody(req).catch(() => ({}));
        const wake = await getWakeState(true);
        const current = wake.available ? wake.armed : readState().listening;
        const on = body?.on !== undefined ? !!body.on : !current;
        writeState({ listening: on });
        if (on) startCapture();
        else stopCapture();
        await setCompanionArmed(on);
        writeJson(res, 200, { ok: true, listening: on, armed: on });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/voice/state') {
        const wake = await getWakeState();
        const base = readState();
        writeJson(res, 200, {
            ...base,
            listening: wake.available ? wake.armed : !!proc,
            armed: wake.available ? wake.armed : base.listening,
            wakeState: wake.state,
            wakeAvailable: wake.available,
        });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/voice/wake') {
        const wake = await getWakeState(true);
        writeJson(res, 200, wake);
        return true;
    }

    writeJson(res, 404, { error: 'not found' });
    return true;
}
