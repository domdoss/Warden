/**
 * Shared Warden visual-pipeline state for image + video generation.
 *
 * Warden owns the GPU orchestration: unloading strata before a visual job,
 * reloading it afterwards, holding the chat lock while the text model is away,
 * and the user's "block BC-AI visuals" switch. The BC-AI wrapper is a thin
 * OpenAI relay that calls Warden's image/video pipeline endpoints.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const UPSTREAM_URL = (process.env.BCAI_UPSTREAM_URL || 'http://127.0.0.1:11435').replace(/\/+$/, '');
const UPSTREAM_MODEL = process.env.BCAI_UPSTREAM_MODEL || 'qwen4-35b-a3b-unlocked';
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const CT_BLOCK_FILE = path.join(DATA_DIR, 'ct-block.json');

export const CT_BLOCKED_ERROR = 'BC-AI visuals are blocked — say "unblock BC-AI visuals" to Warden or POST /api/ct/block {"blocked":false}';

let visualsBlocked = (() => {
    try {
        const raw = JSON.parse(fs.readFileSync(CT_BLOCK_FILE, 'utf-8'));
        return raw?.blocked === true;
    } catch { return false; }
})();

export function isVisualsBlocked(): boolean {
    return visualsBlocked;
}

export function setVisualsBlocked(blocked: boolean): void {
    visualsBlocked = blocked;
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(CT_BLOCK_FILE, JSON.stringify({ blocked, updatedAt: new Date().toISOString() }, null, 2));
    } catch { /* best effort */ }
}

let visualPipelineBusy = false;

export function isVisualPipelineBusy(): boolean {
    return visualPipelineBusy;
}

export function setVisualPipelineBusy(busy: boolean): void {
    visualPipelineBusy = busy;
}

export function strataPids(): number[] {
    if (process.platform === 'darwin') return [];
    const pats = ['serve/server.py --engine strata', 'strata --serve --pack', 'strata-vision'];
    const pids = new Set<number>();
    for (const pat of pats) {
        try {
            const r = spawnSync('pgrep', ['-f', pat], { encoding: 'utf8' });
            for (const line of String(r.stdout || '').split('\n')) {
                const n = parseInt(line.trim(), 10);
                if (Number.isFinite(n) && n !== process.pid) pids.add(n);
            }
        } catch { /* none */ }
    }
    return [...pids];
}

export const strataResident = () => strataPids().length > 0;

export async function stopStrata(): Promise<void> {
    if (process.platform === 'darwin') return;
    spawnSync(`${process.env.HOME || '/home/dominic'}/.local/bin/strata`, ['launch', '--stop'], { timeout: 30_000, stdio: 'ignore' });
    for (const pat of ['serve/server.py --engine strata', 'strata --serve --pack', 'strata-vision']) {
        spawnSync('pkill', ['-TERM', '-f', pat], { timeout: 5000 });
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (strataResident()) {
        for (const pat of ['serve/server.py --engine strata', 'strata --serve --pack', 'strata-vision']) {
            spawnSync('pkill', ['-KILL', '-f', pat], { timeout: 5000 });
        }
        await new Promise((r) => setTimeout(r, 1000));
    }
}

export async function reloadStrata(): Promise<void> {
    if (process.platform === 'darwin') return;
    // A tiny shim call triggers the shim's own ensure_strata_model launch path
    // (correct GPU env/config) without duplicating its launch command here.
    try {
        await fetch(`${UPSTREAM_URL}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: UPSTREAM_MODEL, messages: [{ role: 'user', content: 'ok' }], stream: false, options: { num_predict: 1 } }),
            signal: AbortSignal.timeout(180_000),
        });
    } catch { /* warm best-effort */ }
}
