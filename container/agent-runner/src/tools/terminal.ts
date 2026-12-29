import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { registry } from '../tool-registry.js';
import { isTaskModeActive, isTaskLoopWorker } from '../mode-state.js';
import { writeCallbackAsync, getRunnerAbortSignal, getRunnerAbortReason, getTaskLoopRemainingMs, setPendingHostCheckMeta } from '../index.js';
import * as inbox from '../inbox.js';

const BASH_LOG_DIR = '/tmp/warden-bash';
let cleanedOldLogs = false;
const activeBashChildren = new Set<any>();

function killOwnedBashChild(child: any): void {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const group = isTaskLoopWorker();
    const signalGroup = (sig: NodeJS.Signals) => {
        try {
            if (group && child.pid) process.kill(-child.pid, sig);
            else child.kill(sig);
        } catch {
            try { child.kill(sig); } catch { /* already gone */ }
        }
    };
    signalGroup('SIGTERM');
    const killTimer = setTimeout(() => {
        try {
            if (child.exitCode === null && child.signalCode === null) signalGroup('SIGKILL');
        } catch { /* gone */ }
    }, 1000);
    if (typeof (killTimer as any).unref === 'function') (killTimer as any).unref();
}

function cleanupOldLogs(): void {
    if (cleanedOldLogs) return;
    cleanedOldLogs = true;
    try {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const name of fs.readdirSync(BASH_LOG_DIR)) {
            const full = path.join(BASH_LOG_DIR, name);
            try {
                if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
            } catch { /* ignore */ }
        }
    } catch { /* directory may not exist yet */ }
}

function describeExit(code: number | null, signal: string | null): string {
    if (signal) return `signal ${signal}`;
    return `exit ${code}`;
}

// Read a bounded head+tail excerpt instead of loading a huge log into memory.
function readBounded(file: string, maxChars: number): string {
    try {
        const st = fs.statSync(file);
        if (st.size <= maxChars) return fs.readFileSync(file, 'utf-8');
        const fd = fs.openSync(file, 'r');
        try {
            const headLen = Math.floor(maxChars * 0.45);
            const tailLen = maxChars - headLen;
            const head = Buffer.alloc(headLen);
            const tail = Buffer.alloc(tailLen);
            const hn = fs.readSync(fd, head, 0, headLen, 0);
            fs.readSync(fd, tail, 0, tailLen, st.size - tailLen);
            return head.toString('utf-8', 0, hn) +
                `\n\n[…truncated ${st.size - maxChars} chars; full log: ${file}…]\n\n` +
                tail.toString('utf-8');
        } finally {
            try { fs.closeSync(fd); } catch { /* closed */ }
        }
    } catch {
        return '';
    }
}

registry.register({
    name: 'Bash',
    description: 'Execute a bash command. Use for anything on the machine: disk space (df -h), folder sizes (du -sh), processes (ps), services (systemctl --user), memory, git, python3/node scripts, curl, installing packages, reading system state. One single-line command per call. Long-running commands run in the background automatically — you get a job id back and Warden reports when it finishes.',
    schema: {
        type: 'object',
        properties: {
            command: { type: 'string', description: 'Command to execute' },
            background: { type: 'boolean', description: 'Skip the short wait and background immediately.' },
        },
        required: ['command'],
    },
    handler: async (args, _context) => {
        const cmd = args.command;
        // When task mode is off, block all task-work endpoints (loop, plan
        // handoff, project/chat-plan) but still allow the bare mode toggle so
        // Atlas can activate task mode when the owner asks.
        if (!isTaskModeActive() && /\bapi\/(?:chat\/plan|task-mode\/(?:propose|plan)|plan-mode\/(?:propose|plan))\b/.test(cmd)) {
            return 'Error: task mode is off — task-work endpoints are not available.';
        }
        // While task mode is on, the seat must not create/edit work tasks
        // directly via curl — Taskmaster authors them from the confirmed
        // briefing. Block mutating /api/work-tasks calls.
        if (isTaskModeActive() && /api\/work-tasks\b/.test(cmd)
            && /(?:-X\s*(?:POST|PUT|PATCH|DELETE)|\s(?:-d|--data(?:-raw)?|-F|--form)\b|--json\b)/i.test(cmd)) {
            return 'Error: task mode is on — the seat cannot create, edit, or delete work tasks directly. Taskmaster authors them from the confirmed briefing.';
        }
        if (/\brm\b.*-[a-zA-Z]*[rf].*(\s+\*|\s+\.\/\*|\s+\/\s*$)/.test(cmd)) {
            return 'Error: Cannot rm -rf the entire filesystem root. Delete specific files by name.';
        }
        if (cmd.includes('\n') || cmd.includes('\r')) {
            return 'Error: Multi-line commands and heredocs are not allowed. Use the Write or Edit tool instead.';
        }

        const runnerSignal = getRunnerAbortSignal();
        if (runnerSignal.aborted) {
            return `Error: command aborted — ${getRunnerAbortReason() || 'runner aborted'}`;
        }
        const { spawn } = await import('child_process');
        cleanupOldLogs();
        fs.mkdirSync(BASH_LOG_DIR, { recursive: true, mode: 0o700 });
        const jobId = `bash-${Date.now().toString(36)}-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}`;
        const outFile = path.join(BASH_LOG_DIR, `${jobId}.log`);
        let fd: number;
        try {
            fd = fs.openSync(outFile, 'wx', 0o600);
        } catch (err: any) {
            return `Error: could not create output log: ${err?.message || err}`;
        }
        let fdClosed = false;
        const closeFd = () => {
            if (fdClosed) return;
            fdClosed = true;
            try { fs.closeSync(fd); } catch { /* closed */ }
        };

        const child = spawn('/bin/bash', ['-c', cmd], {
            cwd: process.cwd(),
            stdio: ['ignore', fd, fd],
            detached: isTaskLoopWorker(),
        });
        let closed = false;
        let exitCode: number | null = null;
        let exitSignal: string | null = null;
        let spawnError: Error | null = null;
        let backgrounded = false;
        let reported = false;
        let aborted = false;
        let abortReason = '';
        let wakeWait: (() => void) | null = null;
        activeBashChildren.add(child);
        const onRunnerAbort = () => {
            aborted = true;
            abortReason = getRunnerAbortReason() || 'runner aborted';
            killOwnedBashChild(child);
            if (wakeWait) { const w = wakeWait; wakeWait = null; w(); }
        };
        if (runnerSignal.aborted) onRunnerAbort();
        else runnerSignal.addEventListener('abort', onRunnerAbort, { once: true });
        const detachRunnerAbort = () => {
            activeBashChildren.delete(child);
            runnerSignal.removeEventListener('abort', onRunnerAbort);
        };

        const report = () => {
            if (reported) return;
            reported = true;
            closeFd();
            if (spawnError) {
                inbox.push({
                    jobId, agent: 'bash', task: cmd.slice(0, 160),
                    fullResult: `Could not start command: ${spawnError.message}`,
                    status: 'errored', urgent: true,
                });
                return;
            }
            const body = readBounded(outFile, 3600).trim() || '(no output)';
            const status = describeExit(exitCode, exitSignal);
            const fullResult = `${body}\n[${status}]`;
            inbox.push({
                jobId, agent: 'bash', task: cmd.slice(0, 160),
                fullResult: fullResult.slice(-4000),
                status: exitCode === 0 && !exitSignal ? 'done' : 'errored', urgent: true,
            });
        };

        // Deliver the result to the seat inbox when it exits, so Warden reports
        // back automatically instead of the turn waiting on the process.
        child.once('close', (code, sig) => {
            detachRunnerAbort();
            closed = true;
            exitCode = code;
            exitSignal = sig;
            if (backgrounded) report();
            if (wakeWait) { const w = wakeWait; wakeWait = null; w(); }
        });
        child.once('error', (err) => {
            detachRunnerAbort();
            spawnError = err instanceof Error ? err : new Error(String(err));
            closed = true;
            if (backgrounded) report();
            if (wakeWait) { const w = wakeWait; wakeWait = null; w(); }
        });

        if (args.background) {
            backgrounded = true;
            child.unref();
            return `Running in background (${jobId}). Output: ${outFile}. I'll report when it finishes.`;
        }

        // Short grace so quick commands still return their output in-turn;
        // anything slower is backgrounded and never blocks the chat.
        // EXCEPTION: an explicit `sleep N` wait is how an agent pauses for a job
        // that is already running — backgrounding it after 5s returns "Still
        // running" immediately, so the agent re-calls sleep in a loop and piles
        // up orphan sleeps. Let a leading `sleep N` actually wait for N seconds
        // (capped at 5 min) and then return its output.
        const sleepMatch = cmd.match(/^\s*sleep\s+(\d+(?:\.\d+)?)(?:\s|;|$)/);
        // Task-loop workers run builds/tests; wait up to 15 min in-turn instead
        // of backgrounding at 5 s and making the model sleep/poll for the result.
        let graceMs = isTaskLoopWorker()
            ? 900_000
            : sleepMatch
              ? Math.min(300_000, Math.max(5_000, Number(sleepMatch[1]) * 1000 + 5_000))
              : 5000;
        const remainingMs = getTaskLoopRemainingMs();
        if (remainingMs !== null) {
            if (remainingMs <= 0) {
                killOwnedBashChild(child);
                closeFd();
                try { fs.unlinkSync(outFile); } catch { /* ignore */ }
                detachRunnerAbort();
                return `Error: command aborted — ${getRunnerAbortReason() || 'attempt deadline exceeded'}`;
            }
            graceMs = Math.max(1, Math.min(graceMs, remainingMs));
        }
        const finished = await new Promise<boolean>((resolve) => {
            if (closed) { resolve(true); return; }
            let done = false;
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                wakeWait = null;
                resolve(false);
            }, graceMs);
            if (typeof (timer as any).unref === 'function') (timer as any).unref();
            wakeWait = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(true);
            };
        });

        if (aborted) {
            closeFd();
            return `Error: command aborted — ${abortReason}`;
        }
        if (!finished && !closed) {
            backgrounded = true;
            child.unref();
            return `Still running — moved to background (${jobId}). Output: ${outFile}. I'll report when it finishes.`;
        }

        closeFd();
        if (spawnError) {
            try { fs.unlinkSync(outFile); } catch { /* ignore */ }
            return `Error: failed to start command: ${spawnError.message}`;
        }

        const status = describeExit(exitCode, exitSignal);
        const bounded = readBounded(outFile, 12_000);
        const body = bounded.trim();
        if (exitCode === 0 && !exitSignal) {
            if (!bounded.includes('full log:')) {
                try { fs.unlinkSync(outFile); } catch { /* cleanup */ }
                return body || 'Command executed successfully (no output).';
            }
            return `${body || 'Command executed successfully (no output).'}\n\n[full log: ${outFile}]`;
        }
        return `Error (${status}):\n${body || '(no output)'}\n\n[full log: ${outFile}]`;
    },
    toolset: 'terminal',
    tier: 'public',
});

registry.register({
    name: 'HostCheck',
    description: '{"what":"run the current task-loop task\'s host-declared check in the project working directory","use_when":"verify your changes for this task","request_id":"optional; reuse the same id on retry to retrieve the same job result instead of relaunching","stage":"optional exact canonical host_check stage id from the task harness (runs that approved check stage only; review/observe stages are evaluated by the host and cannot be run)","rule":"pass a canonical stage id only — never a shell command or test command string; use this instead of retyping the declared test_command in Bash"}',
    schema: {
        type: 'object',
        properties: {
            request_id: { type: 'string', description: 'Optional request id. Reuse the same value on a retry to retrieve the existing job result.' },
            stage: { type: 'string', description: 'Optional host_check stage id to run a single approved check stage. Review/observe stages are not runnable here.' },
        },
    },
    handler: async (args, _context) => {
        if (!isTaskLoopWorker()) return 'Error: HostCheck is only available to task-loop workers.';
        const runnerSignal = getRunnerAbortSignal();
        if (runnerSignal.aborted) {
            return `HostCheck error: ${getRunnerAbortReason() || 'runner aborted'}`;
        }
        try {
            let timeoutMs = 240_000;
            const remainingMs = getTaskLoopRemainingMs();
            if (remainingMs !== null) {
                if (remainingMs <= 0) return 'HostCheck error: attempt deadline exceeded';
                timeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs));
            }
            const res = await writeCallbackAsync('host_check', {
                requestId: typeof args.request_id === 'string' ? args.request_id : '',
                stage: typeof args.stage === 'string' ? args.stage : '',
            }, timeoutMs);
            if (!res) return 'HostCheck failed: no response from host.';
            if (res.ok === false) return `HostCheck error: ${res.error || 'unknown error'}`;
            const passed = res.exitCode === 0 && !res.signal && !res.timedOut;
            setPendingHostCheckMeta({
                passed,
                command: typeof res.command === 'string' ? res.command : '',
                cwd: typeof res.cwd === 'string' ? res.cwd : '',
                stage: typeof args.stage === 'string' ? args.stage : '',
                id: String(res.jobId || res.id || ''),
                exitCode: res.exitCode ?? null,
                timedOut: !!res.timedOut,
                cached: !!res.cached,
            });
            const exit = res.timedOut ? 'timed out' : res.signal ? `signal ${res.signal}` : `exit ${res.exitCode}`;
            const head = `${passed ? 'Host check passed' : 'Host check failed'} (${exit}) [job ${res.jobId || res.id || '?'}${res.cached ? ', cached' : ''}]`;
            return `${head}\n${res.output || '(no output)'}${res.logPath ? `\nFull log: ${res.logPath}` : ''}`;
        } catch (err: any) {
            if (runnerSignal.aborted) return `HostCheck error: ${getRunnerAbortReason() || err?.message || 'runner aborted'}`;
            return `HostCheck error: ${err?.message || err}`;
        }
    },
    toolset: 'terminal',
    tier: 'public',
});
