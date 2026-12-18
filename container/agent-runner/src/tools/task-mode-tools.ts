// task_mode — enter/leave task mode (the planning phase of the task loop).
// The seat calls this when the owner asks (in natural language) to enter or
// leave task mode; the host flips task:mode / task:phase. Not owned by any
// sub-agent, so it flows into the orchestrator's own tool pool and competes in
// the RAG ranking like the rest (name + description mention "task mode", so an
// ask that says "task mode" ranks it first).
import { registry } from '../tool-registry.js';
import { writeCallbackAsync } from '../index.js';

async function callHost(tool: string, args: any, timeoutMs = 30000): Promise<any> {
    try {
        return await writeCallbackAsync(tool, args, timeoutMs);
    } catch (err: any) {
        return { ok: false, error: err?.message ?? String(err) };
    }
}

registry.register({
    name: 'task_mode',
    description: '{"what":"task mode — the planning phase of the task loop: the owner talks the task through with you, then Taskmaster plans it and asks before starting execution","when":"the owner says task mode, enter task mode, start task mode, try task mode again, leave task mode","action":"on = enter task mode (discussion phase); off = leave task mode; status = report the task mode state"}',
    schema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['on', 'off', 'status'], description: 'on = enter task mode (discussion phase: work out the task with the owner, then POST /api/task-mode/plan when confirmed); off = leave task mode; status = current task mode state' },
        },
        required: ['action'],
    },
    handler: async (args) => {
        const action = String(args?.action || '').toLowerCase();
        if (action !== 'on' && action !== 'off' && action !== 'status') {
            return `Unknown task_mode action "${action}" — use on, off, or status.`;
        }
        const resp = await callHost('task_mode_set', { action });
        if (resp?.ok) {
            const d = resp.data || {};
            if (action === 'on') {
                return 'Task mode is ON — discussion phase. Work out with the owner what task to create or modify; when the details are settled (owner says go, or you proposed and they confirmed), call POST /api/task-mode/plan (curl -s -X POST http://127.0.0.1:3200/api/task-mode/plan) to run Taskmaster. Do NOT start execution yourself.';
            }
            if (action === 'off') return 'Task mode is OFF — back to normal chat.';
            return `Task mode: ${d.taskMode ? 'ON' : 'OFF'}${d.phase ? ` (phase: ${d.phase})` : ''}.`;
        }
        return `task_mode failed: ${resp?.error || 'unknown error'}`;
    },
    toolset: 'taskmode',
});
