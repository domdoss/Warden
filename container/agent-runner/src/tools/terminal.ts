import fs from 'fs';
import { registry } from '../tool-registry.js';
import { isTaskModeActive } from '../mode-state.js';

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

        const { spawn } = await import('child_process');
        const outFile = `/tmp/warden-bash-${Date.now()}.log`;
        let fd: number;
        try { fd = fs.openSync(outFile, 'w'); } catch { fd = 1; }
        const jobId = `bash-${Date.now().toString(36)}`;
        const child = spawn('/bin/bash', ['-c', cmd], { cwd: process.cwd(), stdio: ['ignore', fd, fd] });

        // Deliver the result to the seat inbox when it exits, so Warden reports
        // back automatically instead of the turn waiting on the process.
        const report = (code: number | null) => {
            try { if (fd !== 1) fs.closeSync(fd); } catch { /* closed */ }
            let out = '';
            try { out = fs.readFileSync(outFile, 'utf-8'); } catch { /* nothing */ }
            import('../inbox.js').then((inbox) => inbox.push({
                jobId, agent: 'bash', task: cmd.slice(0, 160),
                fullResult: (out || '').trim().slice(-4000) || `(exit ${code})`,
                status: code === 0 ? 'done' : 'errored', urgent: true,
            }));
        };

        if (args.background) {
            child.on('close', report);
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
        const graceMs = sleepMatch
            ? Math.min(300_000, Math.max(5_000, Number(sleepMatch[1]) * 1000 + 5_000))
            : 5000;
        const finished = await new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(false), graceMs);
            child.on('close', () => { clearTimeout(t); resolve(true); });
        });

        if (finished) {
            const code = child.exitCode;
            let out = '';
            try { fs.closeSync(fd); } catch { /* closed */ }
            try { out = fs.readFileSync(outFile, 'utf-8'); } catch { /* nothing */ }
            try { fs.unlinkSync(outFile); } catch { /* cleanup */ }
            return code === 0
                ? (out.trim() || 'Command executed successfully (no output).')
                : `Error (exit ${code}):\n${out.trim()}`;
        }

        child.on('close', report);
        child.unref();
        return `Still running — moved to background (${jobId}). Output: ${outFile}. I'll report when it finishes.`;
    },
    toolset: 'terminal',
    tier: 'public',
});
