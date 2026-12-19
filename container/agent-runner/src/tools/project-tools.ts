// The merged `project` action tool (2026-09-11): the 17 flat project/work-task/
// deliverable/blocker/priority/financial tools collapsed into ONE tool per the
// iris merged-action pattern — `kind` selects the noun (project | task |
// deliverable | blocker | priority | financials), `action` selects the
// operation. Every action calls the SAME host callback with the SAME payload
// the old flat tool used, and returns the SAME result text — only the
// tool-call surface changed, so the host is untouched. Wired 2026-09-22:
// no sub-agent owns it, so it flows into the orchestrator's own tool pool and
// the orchestrator handles projects/work-tasks DIRECTLY (see toolsets.ts).
// Description is a JSON one-liner under 200 chars (stripTier clamps prose);
// the kind/action matrix lives in the unclamped parameter descriptions.
import { registry } from '../tool-registry.js';
import { writeCallbackAsync } from '../index.js';
import { isTaskModeActive } from '../mode-state.js';

async function callHost(tool: string, args: any, timeoutMs = 30000): Promise<any> {
    try {
        return await writeCallbackAsync(tool, args, timeoutMs);
    } catch (err: any) {
        return { ok: false, error: err?.message ?? String(err) };
    }
}

function fmtResult(resp: any, okPrefix: string, failPrefix: string): string {
    if (resp?.ok) {
        const detail = resp.data ? `\n${JSON.stringify(resp.data, null, 2).slice(0, 4000)}` : '';
        return `${okPrefix}${detail}`;
    }
    return `${failPrefix}: ${resp?.error || 'unknown error'}`;
}

registry.register({
    name: 'project',
    description: '{"what":"projects, work tasks/subtasks (task-loop queue), task loop, deliverables, blockers, financials","how":"kind+action. switch to project: kind=project action=switch project_id=... (sets active project + new-task default; subtasks use parent_id, order via position; checker via test_command; proof checklist via definition_of_done). put project in task loop: kind=loop action=load; start/stop/status. add task: kind=task action=create title=... project_id=... parent_id=... position=... test_command=... definition_of_done=[...]","answer":"result text"}',
    schema: {
        type: 'object',
        properties: {
            kind: { type: 'string', enum: ['project', 'task', 'loop', 'deliverable', 'blocker', 'priority', 'financials'], description: '{"what":"which record type to operate on","vals":"project|task|loop|deliverable|blocker|priority|financials"}' },
            action: { type: 'string', enum: ['create', 'list', 'get', 'update', 'archive', 'complete', 'delete', 'add', 'toggle', 'load', 'start', 'stop', 'status', 'goal', 'switch', 'move', 'breakdown'], description: '{"what":"the operation","per_kind":{"project":"create,list,get,update,archive,complete,delete,switch,breakdown","task":"create,list,update,delete,move","loop":"load,start,stop,status,goal","deliverable":"add,toggle,delete","blocker":"add,delete","priority":"add,delete","financials":"update"}}' },
            project_id: { type: 'string', description: 'id or name of the project (most actions; task create: optional — defaults to the active/switched project; loop load/switch: the project to target)' },
            goal: { type: 'string', description: 'loop load/start/goal: the standing instructions for the task loop (load/switch defaults to the project description when omitted)' },
            id: { type: 'string', description: 'id of the record being managed: task_id for tasks, deliverable_id, blocker_id, priority_id' },
            name: { type: 'string', description: 'project create: project name | deliverable add: deliverable name' },
            title: { type: 'string', description: 'task create/update: task title' },
            description: { type: 'string', description: 'project/task create/update, blocker add: description text (project standing goal when loaded into the loop; for tasks write a self-contained mini-plan: Context / Objective / Files / Interfaces / Actions in TDD order / Done when / Check / Tools)' },
            notes: { type: 'string', description: 'task create/update, financials update: notes' },
            due_date: { type: 'string', description: 'project/task/deliverable create: due date' },
            project_code: { type: 'string', description: 'project create/update: project code' },
            status: { type: 'string', enum: ['On Track', 'At Risk', 'Blocked'], description: 'project update: status' },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'], description: 'task create/update: priority' },
            task_status: { type: 'string', enum: ['todo', 'in_progress', 'done', 'review'], description: 'task update: status (todo=pending/open for the task loop, in_progress, done=completed — done is refused unless the task has a valid definition_of_done and its test_command passes; review=finished, waiting for owner)' },
            parent_id: { type: 'string', description: 'task create/update/move: parent task id — makes this task a subtask that runs before its parent' },
            test_command: { type: 'string', description: 'task create/update: shell checker command that must pass before the task can be completed (eval/test)' },
            definition_of_done: { type: 'array', items: { type: 'string' }, description: 'task create/update (REQUIRED for the task loop to start the task): definition-of-done checklist, one item per criterion formatted as "<criterion> — <proof>" where proof is concrete (test_command, file path, command output, observation) or "n/a: <reason>" when genuinely not applicable. Worker must report DONE_EVIDENCE for every item; missing => task cannot start' },
            position: { type: 'number', description: 'task create/update/move: explicit order in the project queue (or within its parent); lower runs first' },
            tools: { type: 'array', items: { type: 'string' }, description: 'task create/update: minimal tool names this step needs (set by breakdown); the loop exposes only these' },
            severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'], description: 'blocker add: severity' },
            item: { type: 'string', description: 'priority add: the priority item' },
            impact: { type: 'string', enum: ['low', 'medium', 'high'], description: 'priority add: impact' },
            budget: { type: 'number', description: 'financials update: budget' },
            spent: { type: 'number', description: 'financials update: amount spent' },
            revenue: { type: 'number', description: 'financials update: revenue' },
        },
        required: ['kind', 'action'],
    },
    handler: async (args, context) => {
        let kind = String(args.kind || '');
        const action = String(args.action || '');
        // Defensive default: models (Taskmaster especially) sometimes omit
        // kind on task calls. Infer task from the task-only fields/actions.
        if (!kind) {
            const looksTask = action === 'move'
                || (['create', 'update', 'delete'].includes(action) && !args.name
                    && (args.title || args.description || args.definition_of_done
                        || args.task_status || args.parent_id || args.test_command || args.id));
            if (looksTask) kind = 'task';
        }
        // While task mode is on, the seat MUST NOT create/edit work tasks, the
        // goal, or the loop prompt directly — Taskmaster authors them from the
        // confirmed briefing. Reads/status stay allowed.
        if (isTaskModeActive() && ((kind === 'task' && ['create', 'update', 'move', 'delete'].includes(action))
            || (kind === 'loop' && action !== 'status'))) {
            return 'Error: task mode is on — the seat cannot create, edit, or delete work tasks, the goal, or the loop prompt directly. Taskmaster authors them from the confirmed briefing.';
        }

        if (kind === 'project') {
            if (action === 'create') {
                const resp = await callHost('create_project', {
                    name: args.name, description: args.description || '',
                    dueDate: args.due_date, projectCode: args.project_code,
                });
                if (resp?.ok && resp.project) {
                    return `Project "${args.name}" created with id ${resp.project.id}. Now call project kind=deliverable/blocker/priority/financials or kind=task using this project_id.`;
                }
                return `Project creation failed: ${resp?.error || 'unknown error'}`;
            }
            if (action === 'list') {
                const resp = await callHost('list_projects', {});
                return fmtResult(resp, 'Projects:', 'list_projects failed');
            }
            if (action === 'get') {
                const resp = await callHost('get_project', { projectId: args.project_id });
                return fmtResult(resp, 'Project details:', 'get_project failed');
            }
            if (action === 'update') {
                const resp = await callHost('update_project', {
                    projectId: args.project_id, name: args.name, description: args.description,
                    status: args.status, dueDate: args.due_date, projectCode: args.project_code,
                    loopPrompt: args.goal || args.loop_prompt,
                });
                return fmtResult(resp, `Project ${args.project_id} updated.`, `update_project failed`);
            }
            if (action === 'breakdown') {
                const resp = await callHost('breakdown_plan', {
                    projectId: args.project_id, instructions: args.goal,
                });
                return fmtResult(resp, 'Plan broken down into executable steps:', `breakdown_plan failed`);
            }
            if (action === 'archive') {
                const resp = await callHost('archive_project', { projectId: args.project_id });
                return fmtResult(resp, `Project ${args.project_id} archived.`, `archive_project failed`);
            }
            if (action === 'complete') {
                const resp = await callHost('complete_project', { projectId: args.project_id });
                return fmtResult(resp, `Project ${args.project_id} marked complete.`, `complete_project failed`);
            }
            if (action === 'delete') {
                const resp = await callHost('delete_project', { projectId: args.project_id });
                return fmtResult(resp, `Project ${args.project_id} deleted.`, `delete_project failed`);
            }
            if (action === 'switch') {
                const target = args.project_id || args.name;
                const resp = await callHost('task_loop_load', { projectId: target, goal: args.goal });
                return fmtResult(resp, `Switched to project ${target}: new tasks land here and the task loop targets it (disarmed — START runs it).`, `project switch failed`);
            }
            return `Unknown project action "${action}" — use create, list, get, update, archive, complete, delete, switch, or breakdown.`;
        }

        if (kind === 'task') {
            if (action === 'create') {
                const resp = await callHost('create_work_task', {
                    title: args.title, description: args.description || '', notes: args.notes || '',
                    priority: args.priority || 'medium',
                    createdBy: context.groupFolder, dueDate: args.due_date || undefined,
                    projectId: args.project_id || undefined,
                    parentId: args.parent_id || undefined,
                    testCommand: args.test_command || undefined,
                    definitionOfDone: args.definition_of_done,
                    position: typeof args.position === 'number' ? args.position : undefined,
                    tools: Array.isArray(args.tools) ? args.tools.map(String) : undefined,
                });
                return fmtResult(resp, `Work task "${args.title}" created.`, `create_work_task failed`);
            }
            if (action === 'list') {
                const resp = await callHost('list_work_tasks', {});
                return fmtResult(resp, 'Work tasks:', 'list_work_tasks failed');
            }
            if (action === 'update') {
                const resp = await callHost('update_work_task', {
                    taskId: args.id, title: args.title, description: args.description, notes: args.notes,
                    status: args.task_status, priority: args.priority,
                    dueDate: args.due_date, projectId: args.project_id,
                    parentId: args.parent_id,
                    testCommand: args.test_command,
                    definitionOfDone: args.definition_of_done,
                    position: typeof args.position === 'number' ? args.position : undefined,
                    tools: Array.isArray(args.tools) ? args.tools.map(String) : undefined,
                });
                return fmtResult(resp, `Work task ${args.id} updated.`, `update_work_task failed`);
            }
            if (action === 'move') {
                const resp = await callHost('update_work_task', {
                    taskId: args.id,
                    position: typeof args.position === 'number' ? args.position : undefined,
                    parentId: args.parent_id,
                });
                return fmtResult(resp, `Work task ${args.id} moved.`, `update_work_task failed`);
            }
            if (action === 'delete') {
                const resp = await callHost('delete_work_task', { taskId: args.id });
                return fmtResult(resp, `Work task ${args.id} deleted.`, `delete_work_task failed`);
            }
            return `Unknown task action "${action}" — use create, list, update, move, or delete.`;
        }

        if (kind === 'loop') {
            if (action === 'load') {
                const resp = await callHost('task_loop_load', { projectId: args.project_id, goal: args.goal });
                return fmtResult(resp, 'Project loaded into the task loop (disarmed — START will run it):', 'task_loop_load failed');
            }
            if (action === 'start') {
                const resp = await callHost('task_loop_start', { projectId: args.project_id, goal: args.goal });
                return fmtResult(resp, 'Task loop started:', 'task_loop_start failed');
            }
            if (action === 'stop') {
                const resp = await callHost('task_loop_stop', {});
                return fmtResult(resp, 'Task loop stopped:', 'task_loop_stop failed');
            }
            if (action === 'status') {
                const resp = await callHost('task_loop_status', {});
                return fmtResult(resp, 'Task loop status:', 'task_loop_status failed');
            }
            if (action === 'goal') {
                const resp = await callHost('task_loop_goal', { goal: args.goal });
                return fmtResult(resp, 'Task loop goal updated:', 'task_loop_goal failed');
            }
            return `Unknown loop action "${action}" — use load, start, stop, status, or goal.`;
        }

        if (kind === 'deliverable') {
            if (action === 'add') {
                const resp = await callHost('add_deliverable', { projectId: args.project_id, name: args.name, dueDate: args.due_date });
                return fmtResult(resp, `Deliverable "${args.name}" added.`, `add_deliverable failed`);
            }
            if (action === 'toggle') {
                const resp = await callHost('toggle_deliverable', { deliverableId: args.id });
                return fmtResult(resp, `Deliverable ${args.id} toggled.`, `toggle_deliverable failed`);
            }
            if (action === 'delete') {
                const resp = await callHost('delete_deliverable', { deliverableId: args.id });
                return fmtResult(resp, `Deliverable ${args.id} deleted.`, `delete_deliverable failed`);
            }
            return `Unknown deliverable action "${action}" — use add, toggle, or delete.`;
        }

        if (kind === 'blocker') {
            if (action === 'add') {
                const resp = await callHost('add_blocker', { projectId: args.project_id, description: args.description, severity: args.severity });
                return fmtResult(resp, 'Blocker added.', `add_blocker failed`);
            }
            if (action === 'delete') {
                const resp = await callHost('delete_blocker', { blockerId: args.id });
                return fmtResult(resp, `Blocker ${args.id} deleted.`, `delete_blocker failed`);
            }
            return `Unknown blocker action "${action}" — use add or delete.`;
        }

        if (kind === 'priority') {
            if (action === 'add') {
                const resp = await callHost('add_priority', { projectId: args.project_id, item: args.item, impact: args.impact });
                return fmtResult(resp, 'Priority added.', `add_priority failed`);
            }
            if (action === 'delete') {
                const resp = await callHost('delete_priority', { priorityId: args.id });
                return fmtResult(resp, `Priority ${args.id} deleted.`, `delete_priority failed`);
            }
            return `Unknown priority action "${action}" — use add or delete.`;
        }

        if (kind === 'financials') {
            if (action === 'update') {
                const resp = await callHost('update_financials', {
                    projectId: args.project_id, budget: args.budget, spent: args.spent,
                    revenue: args.revenue, notes: args.notes,
                });
                return fmtResult(resp, 'Financials updated.', `update_financials failed`);
            }
            return `Unknown financials action "${action}" — use update.`;
        }

        return `Unknown kind "${kind}" — use project, task, loop, deliverable, blocker, priority, or financials.`;
    },
    toolset: 'projects',
    tier: 'public',
});